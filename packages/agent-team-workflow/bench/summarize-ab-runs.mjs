#!/usr/bin/env node
/**
 * Live DSH A/B run summarizer (ADR-008, v2.6 PR-9B).
 *
 * Reads real `.agentteam/teams/<team>/state.json` files produced by DSH runs
 * from a "before" directory and an "after" directory, and prints the median /
 * min–max comparison promised by ADR-008: total tokens, KV-cache hit ratio,
 * wall-clock duration, first-pass approve rate, stall nudges and verify-cache
 * hit rate.
 *
 * It never invents numbers: every value comes from a state file on disk, and a
 * metric a run does not record is reported as `n/a` rather than zero.
 *
 * Usage:
 *   node bench/summarize-ab-runs.mjs --before <dir> --after <dir>
 *   node bench/summarize-ab-runs.mjs --before <dir> --after <dir> --json
 *   node bench/summarize-ab-runs.mjs --before <dir> --after <dir> --out docs/evidence/live-v26/ab-summary.md
 *
 * A directory may be the workspace root (the script searches recursively for
 * `state.json`), a `.agentteam/teams` directory, or one team directory.
 *
 * Solo control runs (arm s, docs/evidence/live-p6 README §8) have no board:
 * their `solo.json` (from bin/p6-capture.mjs) is read alongside, and only the
 * metrics a single session records are filled; the team-only ones stay `n/a`.
 * A `judge.json` beside a `state.json` or `solo.json` adds the hidden
 * acceptance result (bin/p6-judge.mjs).
 */

import { readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { collectStateFiles } from '../lib/run-history.js'
import { computeReliabilityMetrics, usageCoverage } from '../lib/telemetry.js'

const TOKEN_KEYS = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']

// Shared with bin/import-history.mjs (ADR-037) and bin/p6-capture.mjs (ADR-039).
export { collectStateFiles, usageCoverage }

function numberOrNull(value) {
  return Number.isFinite(value) ? value : null
}

function sumTokens(totals) {
  if (!totals || typeof totals !== 'object') return null
  let seen = false
  let sum = 0
  for (const key of TOKEN_KEYS) {
    if (Number.isFinite(totals[key])) {
      seen = true
      sum += totals[key]
    }
  }
  return seen ? sum : null
}

function cacheRatioOf(totals) {
  if (!totals || typeof totals !== 'object') return null
  if (Number.isFinite(totals.cacheHitRatio)) return totals.cacheHitRatio
  const reads = Number.isFinite(totals.cacheReadTokens) ? totals.cacheReadTokens : 0
  const input = Number.isFinite(totals.uncachedInputTokens) ? totals.uncachedInputTokens : 0
  const writes = Number.isFinite(totals.cacheWriteTokens) ? totals.cacheWriteTokens : 0
  const denominator = reads + input + writes
  return denominator > 0 ? reads / denominator : null
}

function itemIdOf(detail) {
  const head = String(detail ?? '').split(/[\s:]/, 1)[0]
  return head.length > 0 ? head : null
}

/**
 * Rebuild where each item spent its time from the event log: "implement"
 * runs from worktree provisioning (or run start) and from each change request
 * to the next report/response; "review" runs from each report/response to the
 * next submitted verdict. Sums are worker-time across items, not wall-clock.
 * @returns `{ implementMs, reviewMs, items }` or nulls when events are missing.
 */
export function phaseTimings(state) {
  const items = Array.isArray(state?.items) ? state.items : []
  const events = (Array.isArray(state?.events) ? state.events : [])
    .map((event) => ({ ...event, t: Date.parse(event?.at ?? '') }))
    .filter((event) => Number.isFinite(event.t))
    .sort((a, b) => a.t - b.t)
  const createdAt = Date.parse(state?.createdAt ?? '')
  if (items.length === 0 || events.length === 0) return { implementMs: null, reviewMs: null, items: {} }
  const perItem = {}
  let implementMs = 0
  let reviewMs = 0
  let measured = 0
  for (const item of items) {
    const id = item?.id
    if (typeof id !== 'string') continue
    const own = events.filter((event) => itemIdOf(event.detail) === id)
    const provisioned = own.find((event) => event.type === 'git/worktree')
    const unblocked = !Array.isArray(item.blockedBy) || item.blockedBy.length === 0
    let mark = provisioned?.t ?? (unblocked && Number.isFinite(createdAt) ? createdAt : null)
    if (mark === null) continue
    let phase = 'implement'
    const timing = { implementMs: 0, reviewMs: 0, reviewRounds: 0 }
    for (const event of own) {
      if (event.t < mark) continue
      if ((event.type === 'item/reported' || event.type === 'item/responded') && phase === 'implement') {
        timing.implementMs += event.t - mark
        phase = 'review'
        mark = event.t
      } else if (event.type === 'review/submitted' && phase === 'review') {
        timing.reviewMs += event.t - mark
        timing.reviewRounds += 1
        mark = event.t
        phase = /\bapprove(_with_nits)?\s*$/.test(String(event.detail ?? '')) ? 'done' : 'implement'
      }
    }
    if (phase !== 'done') continue
    perItem[id] = timing
    implementMs += timing.implementMs
    reviewMs += timing.reviewMs
    measured += 1
  }
  if (measured === 0) return { implementMs: null, reviewMs: null, items: perItem }
  return { implementMs, reviewMs, items: perItem }
}

/** Sum of `calls` per member in the thinking-router snapshot, or null. */
function routingCalls(routing, member = null) {
  if (!routing || typeof routing !== 'object') return null
  if (member !== null) return Number.isFinite(routing[member]?.calls) ? routing[member].calls : null
  let seen = false
  let total = 0
  for (const entry of Object.values(routing)) {
    if (Number.isFinite(entry?.calls)) {
      seen = true
      total += entry.calls
    }
  }
  return seen ? total : null
}

/**
 * Extract the ADR-008 comparison metrics from one persisted run state.
 * Every metric is `null` when the state does not carry enough information.
 * @param {object|null} state
 * @returns {object}
 */
export function runMetrics(state) {
  const reliability = computeReliabilityMetrics(state)
  const usage = state?.usage && typeof state.usage === 'object' ? state.usage : null
  const createdAt = Date.parse(state?.createdAt ?? '')
  const endedAt = Date.parse(state?.finalizedAt ?? state?.updatedAt ?? '')
  const wallMs = Number.isFinite(createdAt) && Number.isFinite(endedAt) && endedAt >= createdAt
    ? endedAt - createdAt
    : null
  const verifyEvents = reliability.verifyRuns + reliability.verifyCacheHits
  const coverage = usageCoverage(state)
  // A capture that misses members under-reports tokens; never compare it.
  const tokensTrusted = coverage === null || coverage.complete
  const timings = phaseTimings(state)
  const finalizedMs = Date.parse(state?.finalizedAt ?? '')
  const leadAfterFinalize = Number.isFinite(finalizedMs)
    ? (Array.isArray(state?.events) ? state.events : []).filter((event) => event?.actor === 'lead' && Date.parse(event.at ?? '') > finalizedMs).length
    : null
  return {
    runId: typeof state?.runId === 'string' ? state.runId : null,
    phase: typeof state?.phase === 'string' ? state.phase : null,
    finalized: typeof state?.finalizedAt === 'string' && state.finalizedAt.length > 0,
    totalItems: reliability.totalItems,
    approvedItems: reliability.approvedItems,
    usageComplete: coverage === null ? null : coverage.complete,
    usageMissing: coverage?.missing ?? [],
    totalTokens: tokensTrusted ? (sumTokens(usage?.totals) ?? numberOrNull(usage?.totalTokens)) : null,
    cacheHitRatio: tokensTrusted ? cacheRatioOf(usage?.totals) : null,
    // The Lead is live at capture time, so its own row stays comparable.
    leadTokens: sumTokens(usage?.members?.lead),
    wallMs,
    leadCalls: routingCalls(usage?.routing, 'lead'),
    modelCalls: routingCalls(usage?.routing),
    implementMs: timings.implementMs,
    reviewMs: timings.reviewMs,
    leadEventsAfterFinalize: leadAfterFinalize,
    firstPassApproveRate: numberOrNull(reliability.firstPassApproveRate),
    stallNudges: reliability.stallNudges,
    reworkRounds: reliability.reworkRounds,
    verifyCacheHitRate: verifyEvents > 0 ? reliability.verifyCacheHits / verifyEvents : null,
  }
}

/**
 * Metrics for one solo run record. A single session has no board, items,
 * reviews or router snapshot, so only tokens, cache ratio and wall-clock are
 * recorded; every team-only metric is null (`n/a`), never zero.
 * @param {object|null} solo - `solo.json` written by bin/p6-capture.mjs.
 * @returns {object} the same keys as `runMetrics`.
 */
export function soloMetrics(solo) {
  const totals = solo?.usage?.totals ?? null
  const trusted = solo?.usage?.complete !== false
  const started = Date.parse(solo?.startedAt ?? '')
  const ended = Date.parse(solo?.endedAt ?? '')
  const missingSessions = (Array.isArray(solo?.sessions) ? solo.sessions : [])
    .filter((session) => session?.totals == null || sumTokens(session.totals) === 0)
    .map((session) => session?.id)
    .filter((id) => typeof id === 'string' && id.length > 0)
  const usageMissing =
    missingSessions.length > 0
      ? missingSessions
      : solo?.usage?.complete === false
        ? ['solo']
        : []
  return {
    runId: null,
    phase: 'solo',
    finalized: Number.isFinite(ended),
    totalItems: null,
    approvedItems: null,
    usageComplete: typeof solo?.usage?.complete === 'boolean' ? solo.usage.complete : null,
    usageMissing,
    totalTokens: trusted ? sumTokens(totals) : null,
    cacheHitRatio: trusted ? cacheRatioOf(totals) : null,
    leadTokens: null,
    wallMs: Number.isFinite(started) && Number.isFinite(ended) && ended >= started ? ended - started : null,
    leadCalls: null,
    modelCalls: null,
    implementMs: null,
    reviewMs: null,
    leadEventsAfterFinalize: null,
    firstPassApproveRate: null,
    stallNudges: null,
    reworkRounds: null,
    verifyCacheHitRate: null,
  }
}

/** Every `solo.json` under `root`, sorted; same skips as `collectStateFiles`. */
export async function collectSoloFiles(root) {
  const out = []
  async function walk(dir) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'worktrees') continue
        await walk(join(dir, entry.name))
      } else if (entry.isFile() && entry.name === 'solo.json') {
        out.push(join(dir, entry.name))
      }
    }
  }
  await walk(resolve(root))
  return out.sort()
}

/**
 * The hidden judge result stored beside one run file.
 * @returns `{ judged, judgePassed, hiddenAcceptance }`; unjudged runs carry nulls.
 */
async function judgeOf(file) {
  let judge
  try {
    judge = JSON.parse(await readFile(join(dirname(file), 'judge.json'), 'utf8'))
  } catch {
    return { judged: false, judgePassed: null, hiddenAcceptance: null }
  }
  const total = Number.isFinite(judge?.acceptance?.total) ? judge.acceptance.total : 0
  const failed = Array.isArray(judge?.acceptance?.failed) ? judge.acceptance.failed.length : null
  const hiddenAcceptance =
    total > 0 && failed !== null
      ? (total - failed) / total
      : judge?.passed === false && judge?.acceptance?.total === 0
        ? 0
        : null
  return {
    judged: true,
    judgePassed: judge?.passed === true,
    hiddenAcceptance,
  }
}

/**
 * Read every state file and solo record under `root`. Unreadable or invalid
 * JSON files are reported and skipped, never guessed.
 * @returns {Promise<{ runs: object[], skipped: { file: string, error: string }[] }>}
 */
export async function readRuns(root) {
  const runs = []
  const skipped = []
  const sources = [
    ...(await collectStateFiles(root)).map((file) => ({ file, metrics: runMetrics })),
    ...(await collectSoloFiles(root)).map((file) => ({ file, metrics: soloMetrics })),
  ]
  for (const { file, metrics } of sources) {
    try {
      const record = JSON.parse(await readFile(file, 'utf8'))
      runs.push({ file, ...metrics(record), ...(await judgeOf(file)) })
    } catch (err) {
      skipped.push({ file, error: err?.message ?? String(err) })
    }
  }
  return { runs, skipped }
}

/**
 * @returns `{ count, median, min, max }` over the finite values, or nulls.
 */
export function summarizeValues(values) {
  const finite = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (finite.length === 0) return { count: 0, median: null, min: null, max: null }
  const mid = Math.floor(finite.length / 2)
  const median = finite.length % 2 === 1 ? finite[mid] : (finite[mid - 1] + finite[mid]) / 2
  return { count: finite.length, median, min: finite[0], max: finite[finite.length - 1] }
}

/**
 * Metric descriptors used by both the table and the JSON output.
 * `higherIsBetter` drives the direction of the delta, not its sign.
 */
export const METRICS = [
  { key: 'totalTokens', label: 'Total tokens', higherIsBetter: false, format: 'int' },
  { key: 'leadTokens', label: 'Lead tokens', higherIsBetter: false, format: 'int' },
  { key: 'cacheHitRatio', label: 'KV-cache hit ratio', higherIsBetter: true, format: 'percent' },
  { key: 'wallMs', label: 'Wall-clock duration', higherIsBetter: false, format: 'duration' },
  { key: 'implementMs', label: 'Σ implement time', higherIsBetter: false, format: 'duration' },
  { key: 'reviewMs', label: 'Σ review time', higherIsBetter: false, format: 'duration' },
  { key: 'leadCalls', label: 'Lead model calls', higherIsBetter: false, format: 'number' },
  { key: 'modelCalls', label: 'All model calls', higherIsBetter: false, format: 'number' },
  { key: 'leadEventsAfterFinalize', label: 'Lead actions after finalize', higherIsBetter: false, format: 'number' },
  { key: 'firstPassApproveRate', label: 'First-pass approve rate', higherIsBetter: true, format: 'percent' },
  { key: 'stallNudges', label: 'Stall nudges', higherIsBetter: false, format: 'number' },
  { key: 'reworkRounds', label: 'Rework rounds', higherIsBetter: false, format: 'number' },
  { key: 'verifyCacheHitRate', label: 'Verify-cache hit rate', higherIsBetter: true, format: 'percent' },
  { key: 'hiddenAcceptance', label: 'Hidden acceptance cases passed', higherIsBetter: true, format: 'percent' },
]

/** @returns the summary object for one side (before/after). */
export function summarizeRuns(runs) {
  const summary = {
    runCount: runs.length,
    finalized: runs.filter((run) => run.finalized).length,
    usageIncomplete: runs.filter((run) => run.usageComplete === false).length,
    judged: runs.filter((run) => run.judged === true).length,
    judgePassed: runs.filter((run) => run.judgePassed === true).length,
    metrics: {},
  }
  for (const metric of METRICS) {
    summary.metrics[metric.key] = summarizeValues(runs.map((run) => run[metric.key]))
  }
  return summary
}

function deltaOf(before, after, higherIsBetter) {
  if (!Number.isFinite(before) || !Number.isFinite(after) || before === 0) return null
  const change = ((after - before) / Math.abs(before)) * 100
  const improved = higherIsBetter ? change > 0 : change < 0
  return { percent: change, improved: Math.abs(change) < 0.005 ? null : improved }
}

function formatValue(value, format) {
  if (!Number.isFinite(value)) return 'n/a'
  if (format === 'percent') return `${(value * 100).toFixed(1)}%`
  if (format === 'duration') return `${(value / 1000).toFixed(1)}s`
  if (format === 'int') return Math.round(value).toLocaleString('en-US')
  return String(Math.round(value * 100) / 100)
}

function formatRange(summary, format) {
  if (summary.count === 0) return 'n/a'
  return `${formatValue(summary.min, format)} – ${formatValue(summary.max, format)}`
}

/**
 * Build the structured comparison report consumed by `--json` and the markdown.
 */
export function compareRuns({ before, after, beforeLabel = 'before', afterLabel = 'after' }) {
  const report = {
    generatedAt: new Date().toISOString(),
    before: { label: beforeLabel, ...summarizeRuns(before.runs), skipped: before.skipped.length },
    after: { label: afterLabel, ...summarizeRuns(after.runs), skipped: after.skipped.length },
    rows: [],
  }
  for (const metric of METRICS) {
    const b = report.before.metrics[metric.key]
    const a = report.after.metrics[metric.key]
    report.rows.push({
      key: metric.key,
      label: metric.label,
      format: metric.format,
      higherIsBetter: metric.higherIsBetter,
      before: b,
      after: a,
      delta: deltaOf(b.median, a.median, metric.higherIsBetter),
    })
  }
  return report
}

/** Render the ADR-008 comparison table as Markdown. */
export function renderMarkdown(report) {
  const lines = []
  lines.push('# DSH live A/B summary (ADR-008)')
  lines.push('')
  lines.push(`Generated: ${report.generatedAt}`)
  lines.push('')
  for (const side of [report.before, report.after]) {
    const partial = side.usageIncomplete > 0 ? `, **${side.usageIncomplete} with incomplete token capture (token rows exclude them)**` : ''
    const judged = side.judged > 0 ? `, hidden judge passed ${side.judgePassed}/${side.judged}` : ''
    lines.push(`- **${side.label}**: ${side.runCount} run(s), ${side.finalized} finalized, ${side.skipped} unreadable file(s)${partial}${judged}`)
  }
  lines.push('')
  lines.push('| Metric | Before median | After median | Before min–max | After min–max | Δ median |')
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: |')
  for (const row of report.rows) {
    const delta = row.delta === null
      ? 'n/a'
      : `${row.delta.percent > 0 ? '+' : ''}${row.delta.percent.toFixed(1)}%${row.delta.improved === null ? '' : row.delta.improved ? ' ✓' : ' ✗'}`
    lines.push(`| ${row.label} | ${formatValue(row.before.median, row.format)} | ${formatValue(row.after.median, row.format)} | ${formatRange(row.before, row.format)} | ${formatRange(row.after, row.format)} | ${delta} |`)
  }
  lines.push('')
  lines.push('Notes:')
  lines.push('')
  lines.push('- Medians and ranges come only from the state files on disk; a metric the runs do not record shows `n/a`, never `0`.')
  lines.push('- `Total tokens` sums uncached input, output, cache-read and cache-write tokens from `state.usage.totals`, only for runs whose capture covers the Lead and every item owner/reviewer; partial captures show `n/a`.')
  lines.push('- `Σ implement time` / `Σ review time` are rebuilt from the event log per item and summed across items (worker-time, not wall-clock).')
  lines.push('- `Lead model calls` / `All model calls` come from the thinking-router snapshot (`state.usage.routing[*].calls`).')
  lines.push('- `KV-cache hit ratio` is `cacheReadTokens / (cacheReadTokens + uncachedInputTokens + cacheWriteTokens)`.')
  lines.push('- `First-pass approve rate` counts approved items with no change-requesting review round.')
  lines.push('- `Verify-cache hit rate` is `verify/cache-hit` events over those plus host verify runs; runs that never verify show `n/a`.')
  lines.push('- `Hidden acceptance cases passed` and the judge pass count come from `judge.json` (bin/p6-judge.mjs): the same hidden cases graded after the run on a copy of its result; unjudged runs show `n/a`.')
  lines.push('- Solo runs (`solo.json`) record only tokens, cache ratio and wall-clock; team-only rows show `n/a` for them. Their wall-clock runs from session creation to the last session-cache write, while a team run\'s runs from board creation to finalize (README §8).')
  lines.push('- This file is generated from real DSH runs only. Structural bench numbers (`runtime-baseline.md`) are a separate evidence class (ADR-008).')
  lines.push('')
  return lines.join('\n')
}

function argValue(argv, flag) {
  const index = argv.indexOf(flag)
  return index === -1 ? null : (argv[index + 1] ?? null)
}

async function main(argv) {
  const beforeDir = argValue(argv, '--before')
  const afterDir = argValue(argv, '--after')
  if (beforeDir === null || afterDir === null) {
    console.error('usage: node bench/summarize-ab-runs.mjs --before <dir> --after <dir> [--json] [--out <file>] [--before-label <name>] [--after-label <name>]')
    process.exitCode = 2
    return
  }
  const before = await readRuns(beforeDir)
  const after = await readRuns(afterDir)
  const report = compareRuns({
    before,
    after,
    beforeLabel: argValue(argv, '--before-label') ?? beforeDir,
    afterLabel: argValue(argv, '--after-label') ?? afterDir,
  })
  for (const side of ['before', 'after']) {
    for (const skipped of side === 'before' ? before.skipped : after.skipped) {
      console.error(`warning: skipped ${skipped.file}: ${skipped.error}`)
    }
  }
  if (before.runs.length === 0 || after.runs.length === 0) {
    console.error('warning: one side has no state.json or solo.json files; metrics will show n/a')
  }
  for (const run of [...before.runs, ...after.runs]) {
    if (run.usageComplete === false) {
      console.error(`warning: ${run.file}: token capture misses ${run.usageMissing.join(', ')}; its token metrics are excluded`)
    }
  }
  const outFile = argValue(argv, '--out')
  const markdown = renderMarkdown(report)
  if (outFile !== null) {
    await writeFile(resolve(outFile), markdown, 'utf8')
    console.log(`wrote ${outFile}`)
  }
  if (argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(markdown)
  }
}

const invokedDirectly = process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (invokedDirectly) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err?.stack ?? String(err))
    process.exitCode = 1
  })
}
