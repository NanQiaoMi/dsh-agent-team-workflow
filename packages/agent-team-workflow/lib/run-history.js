/**
 * Cross-run history (docs/44 B3, ADR-037).
 *
 * When a run ends (finalized, or aborted by `team_flow_plan { replace: true }`)
 * one summary line is appended to `<artifactRoot>/history.jsonl`. Only the
 * summary is kept — never items, events, transcripts or prompts — and the file
 * is capped: once it holds `MAX_HISTORY_LINES` lines it is rotated to
 * `history.1.jsonl` (replacing the previous rotation), so the two files never
 * exceed twice the cap. Lines from `bin/import-history.mjs` (P6 measured runs)
 * use the same shape with `source: 'import'` and a label.
 *
 * Summaries are pure and total; file operations never throw into a run (the
 * recorder swallows and logs), and a malformed line is skipped on read.
 */

import { appendFile, mkdir, readdir, readFile, rename, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { buildEfficiency } from './dashboard/efficiency.js'
import { cacheHitRatioOf, computeReliabilityMetrics } from './telemetry.js'

/** History file below the artifact root, and its single rotation. */
export const HISTORY_FILE = 'history.jsonl'
export const HISTORY_ROTATED_FILE = 'history.1.jsonl'
/** Lines kept in the live file before it rotates. */
export const MAX_HISTORY_LINES = 200
/** A summary line larger than this is refused (it would not be a summary). */
export const MAX_HISTORY_LINE_BYTES = 4096
/** Schema version written into every line. */
export const HISTORY_VERSION = 1

const OUTCOMES = new Set(['finalized', 'aborted', 'unfinished'])
const PHASE_KEYS = ['plan', 'wait', 'implement', 'review', 'rework', 'finalize']
const locks = new Map()

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const clip = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '')
const count = (value) => (Number.isFinite(value) && value >= 0 ? Math.round(value) : 0)
const ratio = (value) => (Number.isFinite(value) && value >= 0 && value <= 1 ? Math.round(value * 10000) / 10000 : null)
const iso = (value) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : null)

/** Serialize work on one history file inside this process. */
function withFileLock(key, task) {
  const previous = locks.get(key) ?? Promise.resolve()
  const run = previous.then(task, task)
  const settled = run.then(() => undefined, () => undefined)
  locks.set(key, settled)
  settled.then(() => {
    if (locks.get(key) === settled) locks.delete(key)
  })
  return run
}

/** @returns the run's outcome from its phase. */
function outcomeOf(state) {
  if (state.phase === 'finalized' || (typeof state.finalizedAt === 'string' && state.finalizedAt.length > 0)) return 'finalized'
  if (state.phase === 'aborted') return 'aborted'
  return 'unfinished'
}

/**
 * Reduce one run to its history line.
 * @param state - the blackboard run.
 * @param options - `{ source: 'live' | 'import', label, endedAt, routing, ledger }`;
 *   `endedAt` (ISO) closes a run that has no `finalizedAt` (an abort);
 *   `routing` / `ledger` are the live routing snapshot and token ledger.
 * @returns the summary record, or null when the run has no id or start time.
 */
export function summarizeRun(state, options = {}) {
  if (!isRecord(state) || typeof state.runId !== 'string' || state.runId.length === 0) return null
  const startedAt = iso(state.createdAt)
  if (startedAt === null) return null
  const outcome = outcomeOf(state)
  const endedAt = iso(state.finalizedAt) ?? iso(options.endedAt) ?? iso(state.updatedAt) ?? startedAt
  const efficiency = buildEfficiency(state, { now: endedAt, routing: options.routing, ledger: options.ledger, enabled: true })
  const reliability = computeReliabilityMetrics(state)
  const phases = Object.fromEntries(PHASE_KEYS.map((key) => [key, count(efficiency?.phases?.[key])]))
  const tokensTotal = count(efficiency?.tokens?.total)
  const coverage = isRecord(state.usage?.coverage) ? state.usage.coverage : null
  const totals = isRecord(state.usage?.totals) ? state.usage.totals : null
  const verifyEvents = reliability.verifyRuns + reliability.verifyCacheHits
  const source = options.source === 'import' ? 'import' : 'live'
  return {
    v: HISTORY_VERSION,
    runId: clip(state.runId, 120),
    teamId: clip(state.teamId, 80) || null,
    source,
    label: clip(options.label, 40) || null,
    outcome,
    startedAt,
    endedAt,
    objective: clip(state.objective, 120),
    workflow: clip(state.workflow?.name, 40) || null,
    preset: clip(state.preset, 40) || null,
    wallMs: count(efficiency?.wallMs),
    phases,
    bottleneck: efficiency?.bottleneck?.phase ?? null,
    criticalPathMs: count(efficiency?.criticalPath?.ms),
    items: { total: reliability.totalItems, approved: reliability.approvedItems },
    reworkRounds: reliability.reworkRounds,
    firstPassApproveRate: ratio(reliability.firstPassApproveRate),
    stallNudges: reliability.stallNudges,
    verifyCacheHitRate: verifyEvents > 0 ? ratio(reliability.verifyCacheHits / verifyEvents) : null,
    tokens: {
      total: tokensTotal > 0 ? tokensTotal : null,
      // A capture that missed members under-reports; the board marks it (ADR-026).
      complete: typeof coverage?.complete === 'boolean' ? coverage.complete : null,
      cacheHitRatio: totals === null ? null : ratio(cacheHitRatioOf(totals)),
    },
    modelCalls: { lead: count(efficiency?.modelCalls?.lead), total: count(efficiency?.modelCalls?.total) },
  }
}

/**
 * Check one parsed line read back from disk; anything that is not a summary
 * this module wrote is dropped rather than shown.
 * @returns the entry, or null.
 */
export function readHistoryEntry(value) {
  if (!isRecord(value) || value.v !== HISTORY_VERSION) return null
  if (typeof value.runId !== 'string' || value.runId.length === 0 || iso(value.startedAt) === null) return null
  if (!OUTCOMES.has(value.outcome) || (value.source !== 'live' && value.source !== 'import')) return null
  return value
}

/** @returns the identity used to skip duplicate lines. */
const entryKey = (entry) => `${entry.source}\u0001${entry.label ?? ''}\u0001${entry.runId}`

async function readLines(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  return text.split('\n').filter((line) => line.trim().length > 0)
}

function parseLines(lines) {
  const entries = []
  let skipped = 0
  for (const line of lines) {
    let entry = null
    try {
      entry = readHistoryEntry(JSON.parse(line))
    } catch {
      entry = null
    }
    if (entry === null) skipped += 1
    else entries.push(entry)
  }
  return { entries, skipped }
}

/**
 * Append summary lines, skipping any already recorded, rotating at the cap.
 * @param artifactRoot - the `.agentteam` directory (must exist or be creatable by the caller).
 * @param records - summaries from `summarizeRun`.
 * @returns `{ appended, duplicates, rotated, path }`.
 */
export async function appendRunHistory(artifactRoot, records) {
  if (typeof artifactRoot !== 'string' || artifactRoot.length === 0) throw new Error('appendRunHistory needs the artifact directory')
  const path = join(artifactRoot, HISTORY_FILE)
  const list = (Array.isArray(records) ? records : [records]).filter((record) => readHistoryEntry(record) !== null)
  return withFileLock(path, async () => {
    const rotatedPath = join(artifactRoot, HISTORY_ROTATED_FILE)
    if (list.length > 0) await mkdir(artifactRoot, { recursive: true })
    let current = await readLines(path)
    const seen = new Set([...parseLines(await readLines(rotatedPath)).entries, ...parseLines(current).entries].map(entryKey))
    let appended = 0
    let duplicates = 0
    let rotated = false
    for (const record of list) {
      const key = entryKey(record)
      if (seen.has(key)) {
        duplicates += 1
        continue
      }
      const line = JSON.stringify(record)
      if (Buffer.byteLength(line, 'utf8') > MAX_HISTORY_LINE_BYTES) throw new Error(`history line for ${record.runId} is larger than ${MAX_HISTORY_LINE_BYTES} bytes`)
      if (current.length >= MAX_HISTORY_LINES) {
        await rename(path, rotatedPath)
        current = []
        rotated = true
      }
      await appendFile(path, `${line}\n`, 'utf8')
      current.push(line)
      seen.add(key)
      appended += 1
    }
    return { appended, duplicates, rotated, path }
  })
}

/**
 * Read the history, oldest first, newest `limit` entries.
 * @returns `{ entries, skipped, total, stamp }`; `stamp` changes whenever either file does.
 */
export async function readRunHistory(artifactRoot, { limit = MAX_HISTORY_LINES } = {}) {
  if (typeof artifactRoot !== 'string' || artifactRoot.length === 0) return { entries: [], skipped: 0, total: 0, stamp: 'none' }
  const paths = [join(artifactRoot, HISTORY_ROTATED_FILE), join(artifactRoot, HISTORY_FILE)]
  const stamps = []
  const lines = []
  for (const path of paths) {
    const info = await stat(path).catch(() => null)
    stamps.push(info === null ? '-' : `${info.size}:${info.mtimeMs}`)
    if (info !== null) lines.push(...(await readLines(path)))
  }
  const { entries, skipped } = parseLines(lines)
  const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_HISTORY_LINES * 2) : MAX_HISTORY_LINES
  return { entries: entries.slice(-cap), skipped, total: entries.length, stamp: stamps.join('|') }
}

/**
 * Build the plugin-side recorder. `record(agent, state)` is safe to call on
 * every committed state: it acts once per run that has ended.
 * @param options - `{ store, settings, routing?, ledger?, logger?, now? }`;
 *   `routing(teamId)` / `ledger(teamId, runId)` read the live telemetry.
 * @returns `{ record, flush }`; `flush()` awaits pending writes (tests).
 */
export function createRunHistoryRecorder({ store, settings, routing = null, ledger = null, logger = null, now = () => new Date().toISOString() }) {
  const recorded = new Set()
  const pending = new Set()
  function record(agent, state) {
    if (settings?.runHistory !== true || settings?.writeArtifacts === false) return false
    if (!isRecord(state) || (state.phase !== 'finalized' && state.phase !== 'aborted')) return false
    const key = `${state.teamId ?? ''}\u0001${state.runId}`
    if (recorded.has(key)) return false
    let summary = null
    let root = null
    try {
      const teamId = typeof state.teamId === 'string' ? state.teamId : store.teamIdOf(agent)
      summary = summarizeRun(state, {
        source: 'live',
        endedAt: now(),
        routing: routing?.(teamId) ?? null,
        ledger: ledger?.(teamId, state.runId) ?? null,
      })
      root = store.artifactRoot(agent)
    } catch (error) {
      logger?.warn?.(`agent-team-workflow: run history skipped: ${error?.message ?? error}`)
      return false
    }
    if (summary === null) return false
    recorded.add(key)
    const write = appendRunHistory(root, [summary])
      .catch((error) => logger?.warn?.(`agent-team-workflow: run history write failed: ${error?.message ?? error}`))
      .finally(() => pending.delete(write))
    pending.add(write)
    return true
  }
  return { record, flush: () => Promise.all([...pending]) }
}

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
