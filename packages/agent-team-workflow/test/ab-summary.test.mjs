import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  METRICS,
  collectStateFiles,
  compareRuns,
  readRuns,
  renderMarkdown,
  runMetrics,
  summarizeRuns,
  summarizeValues,
} from '../bench/summarize-ab-runs.mjs'

const execFileAsync = promisify(execFile)
const SCRIPT = fileURLToPath(new URL('../bench/summarize-ab-runs.mjs', import.meta.url))
const tmpRoots = []

after(async () => {
  for (const dir of tmpRoots) await rm(dir, { recursive: true, force: true })
})

async function tempRoot() {
  const dir = await mkdtemp(join(tmpdir(), 'ab-summary-'))
  tmpRoots.push(dir)
  return dir
}

function makeState({
  runId = 'run-1',
  createdAt = '2026-01-01T00:00:00.000Z',
  finalizedAt = '2026-01-01T00:10:00.000Z',
  totals = { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 300, cacheWriteTokens: 50 },
  items = [{ id: 'i1', status: 'approved', reviews: [{ status: 'submitted', verdict: 'approve' }] }],
  events = [],
} = {}) {
  return { runId, createdAt, finalizedAt, updatedAt: finalizedAt, phase: 'finalized', usage: { totals }, items, events }
}

async function writeRun(root, team, state) {
  const dir = join(root, '.agentteam', 'teams', team)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'state.json'), JSON.stringify(state), 'utf8')
  return join(dir, 'state.json')
}

test('runMetrics derives ADR-008 metrics from one state', () => {
  const metrics = runMetrics(makeState({
    events: [
      { type: 'member/stall-nudge' },
      { type: 'verify/cache-hit' },
      { type: 'git/host-verified', detail: 'passed in 12ms' },
    ],
  }))
  assert.equal(metrics.totalTokens, 500)
  assert.ok(Math.abs(metrics.cacheHitRatio - 300 / 450) < 1e-9)
  assert.equal(metrics.wallMs, 600_000)
  assert.equal(metrics.firstPassApproveRate, 1)
  assert.equal(metrics.stallNudges, 1)
  assert.equal(metrics.verifyCacheHitRate, 0.5)
  assert.equal(metrics.finalized, true)
})

test('runMetrics reports n/a instead of zero when a run has no usage or timestamps', () => {
  const metrics = runMetrics({ runId: 'r', items: [], events: [] })
  assert.equal(metrics.totalTokens, null)
  assert.equal(metrics.cacheHitRatio, null)
  assert.equal(metrics.wallMs, null)
  assert.equal(metrics.firstPassApproveRate, null)
  assert.equal(metrics.verifyCacheHitRate, null)
})

test('summarizeValues returns median/min/max and ignores missing values', () => {
  assert.deepEqual(summarizeValues([6, 2, 4]), { count: 3, median: 4, min: 2, max: 6 })
  assert.deepEqual(summarizeValues([5, 1, 3, 2]), { count: 4, median: 2.5, min: 1, max: 5 })
  assert.deepEqual(summarizeValues([null, undefined, Number.NaN]), { count: 0, median: null, min: null, max: null })
})

test('collectStateFiles finds nested team states but skips worktrees and node_modules', async () => {
  const root = await tempRoot()
  const wanted = await writeRun(root, 'team-a', makeState())
  await writeRun(join(root, 'nested'), 'team-b', makeState({ runId: 'run-2' }))
  const ignored = join(root, '.agentteam', 'worktrees', 'team-a', 'state.json')
  await mkdir(join(root, '.agentteam', 'worktrees', 'team-a'), { recursive: true })
  await writeFile(ignored, '{}', 'utf8')
  const ignoredModules = join(root, 'node_modules', 'x', 'state.json')
  await mkdir(join(root, 'node_modules', 'x'), { recursive: true })
  await writeFile(ignoredModules, '{}', 'utf8')

  const files = await collectStateFiles(root)
  assert.ok(files.includes(wanted))
  assert.equal(files.filter((file) => file.endsWith('state.json')).length, 2)
  assert.ok(!files.includes(ignored))
  assert.ok(!files.includes(ignoredModules))
})

test('readRuns skips invalid JSON and keeps reading the rest', async () => {
  const root = await tempRoot()
  await writeRun(root, 'good', makeState())
  const bad = join(root, '.agentteam', 'teams', 'bad', 'state.json')
  await mkdir(join(root, '.agentteam', 'teams', 'bad'), { recursive: true })
  await writeFile(bad, '{not json', 'utf8')

  const result = await readRuns(root)
  assert.equal(result.runs.length, 1)
  assert.equal(result.skipped.length, 1)
  assert.match(result.skipped[0].error, /JSON/)
})

test('compareRuns marks improvements by metric direction', () => {
  const before = { runs: [runMetrics(makeState({
    totals: { uncachedInputTokens: 700, outputTokens: 200, cacheReadTokens: 100, cacheWriteTokens: 0 },
    events: [{ type: 'member/stall-nudge' }],
  }))], skipped: [] }
  const after = { runs: [runMetrics(makeState({
    totals: { uncachedInputTokens: 200, outputTokens: 50, cacheReadTokens: 700, cacheWriteTokens: 0 },
    events: [],
  }))], skipped: [] }
  const report = compareRuns({ before, after })
  const tokens = report.rows.find((row) => row.key === 'totalTokens')
  const cache = report.rows.find((row) => row.key === 'cacheHitRatio')
  const nudges = report.rows.find((row) => row.key === 'stallNudges')
  assert.equal(tokens.delta.improved, true)
  assert.equal(cache.delta.improved, true)
  assert.equal(nudges.delta.improved, true)
  assert.equal(report.rows.length, METRICS.length)
})

test('summarizeRuns keeps null metrics as n/a and renderMarkdown says so', () => {
  const summary = summarizeRuns([runMetrics({ runId: 'r', items: [], events: [] })])
  assert.equal(summary.metrics.totalTokens.count, 0)
  const report = compareRuns({
    before: { runs: [runMetrics({ runId: 'a', items: [], events: [] })], skipped: [] },
    after: { runs: [runMetrics({ runId: 'b', items: [], events: [] })], skipped: [] },
  })
  const markdown = renderMarkdown(report)
  assert.match(markdown, /KV-cache hit ratio/)
  assert.match(markdown, /\| Total tokens \| n\/a \| n\/a \|/)
  assert.match(markdown, /never `0`/)
  assert.equal(summary.metrics.firstPassApproveRate.median, null)
})

test('CLI writes a markdown summary and --json emits the structured report', async () => {
  const root = await tempRoot()
  const beforeDir = join(root, 'before')
  const afterDir = join(root, 'after')
  await writeRun(beforeDir, 'team-a', makeState())
  await writeRun(afterDir, 'team-a', makeState({ totals: { uncachedInputTokens: 50, outputTokens: 50, cacheReadTokens: 400, cacheWriteTokens: 0 } }))

  const plain = await execFileAsync(process.execPath, [SCRIPT, '--before', beforeDir, '--after', afterDir])
  assert.match(plain.stdout, /# DSH live A\/B summary/)

  const json = await execFileAsync(process.execPath, [SCRIPT, '--before', beforeDir, '--after', afterDir, '--json'])
  const report = JSON.parse(json.stdout)
  assert.equal(report.before.runCount, 1)
  assert.equal(report.after.runCount, 1)
  assert.equal(report.rows.find((row) => row.key === 'totalTokens').before.median, 500)

  const out = join(root, 'summary.md')
  await execFileAsync(process.execPath, [SCRIPT, '--before', beforeDir, '--after', afterDir, '--out', out])
  assert.match(await readFile(out, 'utf8'), /DSH live A\/B summary/)
})
