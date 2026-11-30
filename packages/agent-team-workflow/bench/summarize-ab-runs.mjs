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
 */

import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { computeReliabilityMetrics } from '../lib/telemetry.js'

const TOKEN_KEYS = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']

/**
 * Recursively collect `state.json` paths under `root`.
 * Skips `.git`, `node_modules` and `worktrees` so a workspace root stays cheap.
 * @param {string} root
 * @returns {Promise<string[]>}
 */
export async function collectStateFiles(root) {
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
      } else if (entry.isFile() && entry.name === 'state.json') {
        out.push(join(dir, entry.name))
      }
    }
  }
  await walk(resolve(root))
  return out.sort()
}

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
  return {
    runId: typeof state?.runId === 'string' ? state.runId : null,
    phase: typeof state?.phase === 'string' ? state.phase : null,
    finalized: typeof state?.finalizedAt === 'string' && state.finalizedAt.length > 0,
    totalItems: reliability.totalItems,
    approvedItems: reliability.approvedItems,
    totalTokens: sumTokens(usage?.totals) ?? numberOrNull(usage?.totalTokens),
    cacheHitRatio: cacheRatioOf(usage?.totals),
    wallMs,
    firstPassApproveRate: numberOrNull(reliability.firstPassApproveRate),
    stallNudges: reliability.stallNudges,
    reworkRounds: reliability.reworkRounds,
    verifyCacheHitRate: verifyEvents > 0 ? reliability.verifyCacheHits / verifyEvents : null,
  }
}

/**
 * Read every state file under `root`. Unreadable or invalid JSON files are
 * reported and skipped, never guessed.
 * @returns {Promise<{ runs: object[], skipped: { file: string, error: string }[] }>}
 */
export async function readRuns(root) {
  const files = await collectStateFiles(root)
  const runs = []
  const skipped = []
  for (const file of files) {
    try {
      const state = JSON.parse(await readFile(file, 'utf8'))
      runs.push({ file, ...runMetrics(state) })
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
  { key: 'cacheHitRatio', label: 'KV-cache hit ratio', higherIsBetter: true, format: 'percent' },
  { key: 'wallMs', label: 'Wall-clock duration', higherIsBetter: false, format: 'duration' },
  { key: 'firstPassApproveRate', label: 'First-pass approve rate', higherIsBetter: true, format: 'percent' },
  { key: 'stallNudges', label: 'Stall nudges', higherIsBetter: false, format: 'number' },
  { key: 'reworkRounds', label: 'Rework rounds', higherIsBetter: false, format: 'number' },
  { key: 'verifyCacheHitRate', label: 'Verify-cache hit rate', higherIsBetter: true, format: 'percent' },
]

/** @returns the summary object for one side (before/after). */
export function summarizeRuns(runs) {
  const summary = { runCount: runs.length, finalized: runs.filter((run) => run.finalized).length, metrics: {} }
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
  lines.push(`- **${report.before.label}**: ${report.before.runCount} run(s), ${report.before.finalized} finalized, ${report.before.skipped} unreadable file(s)`)
  lines.push(`- **${report.after.label}**: ${report.after.runCount} run(s), ${report.after.finalized} finalized, ${report.after.skipped} unreadable file(s)`)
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
  lines.push('- `Total tokens` sums uncached input, output, cache-read and cache-write tokens from `state.usage.totals`.')
  lines.push('- `KV-cache hit ratio` is `cacheReadTokens / (cacheReadTokens + uncachedInputTokens + cacheWriteTokens)`.')
  lines.push('- `First-pass approve rate` counts approved items with no change-requesting review round.')
  lines.push('- `Verify-cache hit rate` is `verify/cache-hit` events over those plus host verify runs; runs that never verify show `n/a`.')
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
    console.error('warning: one side has no state.json files; metrics will show n/a')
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
