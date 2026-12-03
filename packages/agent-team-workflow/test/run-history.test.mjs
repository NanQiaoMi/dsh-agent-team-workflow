/**
 * Cross-run history (docs/44 B3, ADR-037): summary lines, cap and rotation,
 * the recorder, the read-only route and the P6 import CLI.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { importHistory, parseImportArgs } from '../bin/import-history.mjs'
import { collectStateFiles as benchCollect } from '../bench/summarize-ab-runs.mjs'
import { resolveSettings } from '../lib/config.js'
import { HISTORY_PATH, handleHistoryRequest, registerHistoryRoute } from '../lib/history-route.js'
import {
  HISTORY_FILE,
  HISTORY_ROTATED_FILE,
  MAX_HISTORY_LINES,
  appendRunHistory,
  collectStateFiles,
  createRunHistoryRecorder,
  readRunHistory,
  summarizeRun,
} from '../lib/run-history.js'

/** A finished run: two approved items, one rework round, measured usage. */
function finishedRun(runId = 'run-1', over = {}) {
  return {
    runId,
    teamId: 'team-a',
    phase: 'finalized',
    createdAt: '2026-12-01T10:00:00.000Z',
    finalizedAt: '2026-12-01T10:30:00.000Z',
    objective: '  Fix   the\nnormalizer ' + 'x'.repeat(300),
    preset: 'fast-path',
    workflow: { name: 'dbv', template: { stages: [] } },
    items: [
      {
        id: 'a',
        owner: 'w1',
        status: 'approved',
        blockedBy: [],
        createdAt: '2026-12-01T10:01:00.000Z',
        reviews: [
          { status: 'submitted', verdict: 'request_changes' },
          { status: 'submitted', verdict: 'approve' },
        ],
      },
      { id: 'b', owner: 'w2', status: 'approved', blockedBy: [], createdAt: '2026-12-01T10:01:00.000Z', reviews: [{ status: 'submitted', verdict: 'approve' }] },
    ],
    events: [{ type: 'member/stall-nudge', at: '2026-12-01T10:05:00.000Z' }],
    usage: {
      members: { lead: { uncachedInputTokens: 1000, outputTokens: 500 }, w1: { uncachedInputTokens: 2000, outputTokens: 500 } },
      totals: { uncachedInputTokens: 3000, outputTokens: 1000, cacheReadTokens: 1000, cacheWriteTokens: 0 },
      coverage: { complete: false, expected: ['lead', 'w1', 'w2'] },
    },
    ...over,
  }
}

async function withDir(fn) {
  const root = await mkdtemp(join(tmpdir(), 'atw-hist-'))
  try {
    return await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('a run is reduced to one bounded summary line with no items, events or prompts', () => {
  const line = summarizeRun(finishedRun(), { routing: { lead: { role: 'lead', calls: 4 }, w1: { calls: 6 } } })
  assert.equal(line.v, 1)
  assert.equal(line.runId, 'run-1')
  assert.equal(line.source, 'live')
  assert.equal(line.outcome, 'finalized')
  assert.equal(line.wallMs, 30 * 60_000)
  assert.equal(line.objective.length, 120)
  assert.ok(line.objective.startsWith('Fix the normalizer'), 'whitespace is collapsed')
  assert.equal(line.workflow, 'dbv')
  assert.equal(line.preset, 'fast-path')
  assert.deepEqual(line.items, { total: 2, approved: 2 })
  assert.equal(line.reworkRounds, 1)
  assert.equal(line.firstPassApproveRate, 0.5)
  assert.equal(line.stallNudges, 1)
  assert.deepEqual(line.modelCalls, { lead: 4, total: 10 })
  assert.equal(line.tokens.total, 4000, 'per-member usage, as the efficiency view counts it')
  assert.equal(line.tokens.complete, false, 'the coverage gap is kept so the board can flag it')
  assert.equal(line.tokens.cacheHitRatio, 0.25)
  assert.deepEqual(Object.keys(line.phases), ['plan', 'wait', 'implement', 'review', 'rework', 'finalize'])
  for (const forbidden of ['events', 'usage', 'settings', 'acceptanceCriteria']) assert.equal(line[forbidden], undefined, forbidden)
  assert.equal(Array.isArray(line.items), false, 'items are counted, never copied')
  assert.ok(JSON.stringify(line).length < 1500)

  const aborted = summarizeRun(finishedRun('run-2', { phase: 'aborted', finalizedAt: undefined }), { endedAt: '2026-12-01T10:10:00.000Z' })
  assert.equal(aborted.outcome, 'aborted')
  assert.equal(aborted.wallMs, 10 * 60_000)
  assert.equal(summarizeRun({ runId: 'x' }), null, 'no start time')
  assert.equal(summarizeRun(null), null)
  assert.equal(summarizeRun(finishedRun(), { source: 'import', label: 'arm-a' }).label, 'arm-a')
})

test('appending skips duplicates, rotates at the cap and reads both files oldest first', async () => {
  await withDir(async (root) => {
    const first = await appendRunHistory(root, [summarizeRun(finishedRun('run-1'))])
    assert.equal(first.appended, 1)
    const again = await appendRunHistory(root, [summarizeRun(finishedRun('run-1'))])
    assert.deepEqual([again.appended, again.duplicates], [0, 1], 'the same run is never recorded twice')
    const imported = await appendRunHistory(root, [summarizeRun(finishedRun('run-1'), { source: 'import', label: 'arm-a' })])
    assert.equal(imported.appended, 1, 'an import of the same run id under a label is a separate line')

    const many = Array.from({ length: MAX_HISTORY_LINES + 5 }, (_, index) => summarizeRun(finishedRun(`bulk-${index}`)))
    const bulk = await appendRunHistory(root, many)
    assert.equal(bulk.appended, many.length)
    assert.equal(bulk.rotated, true)
    const live = (await readFile(join(root, HISTORY_FILE), 'utf8')).trim().split('\n')
    const rotated = (await readFile(join(root, HISTORY_ROTATED_FILE), 'utf8')).trim().split('\n')
    assert.equal(rotated.length, MAX_HISTORY_LINES)
    assert.equal(live.length, many.length + 2 - MAX_HISTORY_LINES)

    // A malformed line is skipped, never shown.
    await writeFile(join(root, HISTORY_FILE), `${live.join('\n')}\n{not json\n${JSON.stringify({ v: 9, runId: 'x' })}\n`)
    const history = await readRunHistory(root)
    assert.equal(history.skipped, 2)
    assert.equal(history.total, many.length + 2)
    assert.equal(history.entries.length, MAX_HISTORY_LINES)
    assert.equal(history.entries.at(-1).runId, `bulk-${many.length - 1}`, 'newest last')
    assert.equal((await readRunHistory(root, { limit: 3 })).entries.length, 3)

    // Rotating again keeps one rotation only: the two files never exceed twice the cap.
    await appendRunHistory(root, Array.from({ length: MAX_HISTORY_LINES }, (_, index) => summarizeRun(finishedRun(`more-${index}`))))
    assert.ok((await readRunHistory(root, { limit: 10_000 })).total <= MAX_HISTORY_LINES * 2)
  })
  assert.deepEqual(await readRunHistory(null), { entries: [], skipped: 0, total: 0, stamp: 'none' })
  assert.equal((await readRunHistory(join(tmpdir(), 'atw-no-such-hist'))).total, 0)
})

test('the recorder writes once per ended run and respects runHistory and writeArtifacts', async () => {
  await withDir(async (root) => {
    const store = { artifactRoot: () => root, teamIdOf: () => 'team-a' }
    const settings = resolveSettings({})
    assert.equal(settings.runHistory, true, 'history is on by default')
    const recorder = createRunHistoryRecorder({ store, settings, routing: () => ({ lead: { role: 'lead', calls: 2 } }), ledger: () => [] })
    assert.equal(recorder.record({}, { ...finishedRun(), phase: 'executing', finalizedAt: undefined }), false, 'a running run is not recorded')
    assert.equal(recorder.record({}, finishedRun()), true)
    assert.equal(recorder.record({}, finishedRun()), false, 'later commits on a finalized run do nothing')
    assert.equal(recorder.record({}, finishedRun('run-old', { phase: 'aborted', finalizedAt: undefined })), true)
    await recorder.flush()
    const { entries } = await readRunHistory(root)
    assert.deepEqual(entries.map((entry) => [entry.runId, entry.outcome, entry.modelCalls.lead]), [['run-1', 'finalized', 2], ['run-old', 'aborted', 2]])

    // A fresh process (new recorder) re-seeing the run does not duplicate it.
    const restarted = createRunHistoryRecorder({ store, settings })
    restarted.record({}, finishedRun())
    await restarted.flush()
    assert.equal((await readRunHistory(root)).total, 2)

    for (const off of [{ runHistory: false }, { writeArtifacts: false }]) {
      const quiet = createRunHistoryRecorder({ store, settings: resolveSettings(off) })
      assert.equal(quiet.record({}, finishedRun('run-off')), false, JSON.stringify(off))
    }
    const broken = createRunHistoryRecorder({ store: { artifactRoot: () => { throw new Error('no cwd') }, teamIdOf: () => 't' }, settings, logger: { warn: () => {} } })
    assert.equal(broken.record({}, finishedRun('run-x')), false, 'a store failure never throws into the commit')
  })
})

function routeDeps(root, { live = true, member = true, settings = resolveSettings({}) } = {}) {
  const agent = { id: 'lead-session' }
  return {
    ctx: { agents: { get: (id) => (live && id === 'lead-session' ? agent : undefined) } },
    roster: { tryMembership: () => (member ? { root: { id: 'other' }, role: 'teammate' } : null) },
    store: { artifactRoot: () => root },
    settings,
  }
}

const get = (query, headers = {}) => new Request(`http://app.invalid${HISTORY_PATH}${query}`, { headers })

test('the history route is read-only, session-checked, and answers 304 when unchanged', async () => {
  await withDir(async (root) => {
    await appendRunHistory(root, [summarizeRun(finishedRun('run-1')), summarizeRun(finishedRun('run-2'))])
    const deps = routeDeps(root)
    const registered = []
    registerHistoryRoute({ connection: { fetch: { register: (entry) => registered.push(entry) } }, ...deps })
    assert.equal(registered[0].path, HISTORY_PATH)
    assert.deepEqual(registered[0].methods, ['GET'])

    const ok = await handleHistoryRequest({ request: get('?session=lead-session'), ...deps })
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get('cache-control'), 'no-store')
    const body = await ok.json()
    assert.equal(body.ok, true)
    assert.equal(body.enabled, true)
    assert.equal(body.cap, MAX_HISTORY_LINES)
    assert.deepEqual(body.entries.map((entry) => entry.runId), ['run-1', 'run-2'], 'any Team member may read, not only the Lead')

    const etag = ok.headers.get('etag')
    assert.equal((await handleHistoryRequest({ request: get('?session=lead-session', { 'if-none-match': etag }), ...deps })).status, 304)
    await appendRunHistory(root, [summarizeRun(finishedRun('run-3'))])
    assert.equal((await handleHistoryRequest({ request: get('?session=lead-session', { 'if-none-match': etag }), ...deps })).status, 200, 'a new line changes the ETag')

    const off = await handleHistoryRequest({ request: get('?session=lead-session'), ...routeDeps(root, { settings: resolveSettings({ runHistory: false }) }) })
    const offBody = await off.json()
    assert.equal(offBody.enabled, false)
    assert.equal(offBody.entries.length, 3, 'existing lines stay readable when recording is off')

    const post = await handleHistoryRequest({ request: new Request(`http://app.invalid${HISTORY_PATH}?session=lead-session`, { method: 'POST', body: '{}' }), ...deps })
    assert.equal(post.status, 405)
    assert.equal((await handleHistoryRequest({ request: get('?session=../etc'), ...deps })).status, 400)
    assert.equal((await handleHistoryRequest({ request: get(''), ...deps })).status, 400)
    assert.equal((await handleHistoryRequest({ request: get('?session=lead-session'), ...routeDeps(root, { live: false }) })).status, 404)
    assert.equal((await handleHistoryRequest({ request: get('?session=lead-session'), ...routeDeps(root, { member: false }) })).status, 400)
  })
})

test('import-history turns measured state files into labelled lines and is safe to re-run', async () => {
  await withDir(async (root) => {
    const arm = join(root, 'p6', 'arm-b', '.agentteam', 'teams')
    await mkdir(join(arm, 't1'), { recursive: true })
    await mkdir(join(arm, 't2'), { recursive: true })
    await mkdir(join(arm, 'bad'), { recursive: true })
    await writeFile(join(arm, 't1', 'state.json'), JSON.stringify(finishedRun('p6-1', { createdAt: '2026-12-02T10:00:00.000Z', finalizedAt: '2026-12-02T10:05:00.000Z' })))
    await writeFile(join(arm, 't2', 'state.json'), JSON.stringify(finishedRun('p6-0')))
    await writeFile(join(arm, 'bad', 'state.json'), '{ nope')
    assert.equal(benchCollect, collectStateFiles, 'the A/B summarizer and the importer share one walker')

    const into = join(root, 'workspace', '.agentteam')
    const options = parseImportArgs(['--label', 'arm-b', join(root, 'p6', 'arm-b'), '--into', into], root)
    assert.equal(options.into, into)
    const dry = await importHistory({ ...options, dryRun: true })
    assert.deepEqual([dry.found, dry.records.length, dry.skipped.length, dry.result], [3, 2, 1, null])
    assert.equal((await readRunHistory(into)).total, 0, 'a dry run writes nothing')

    const done = await importHistory(options)
    assert.equal(done.result.appended, 2)
    const { entries } = await readRunHistory(into)
    assert.deepEqual(entries.map((entry) => [entry.runId, entry.source, entry.label]), [['p6-0', 'import', 'arm-b'], ['p6-1', 'import', 'arm-b']], 'oldest first')
    const rerun = await importHistory(options)
    assert.deepEqual([rerun.result.appended, rerun.result.duplicates], [0, 2])

    assert.throws(() => parseImportArgs([join(root, 'p6')], root), /--label/)
    assert.throws(() => parseImportArgs(['--label', 'a b', root], root), /--label/)
    assert.throws(() => parseImportArgs(['--label', 'arm-a'], root), /at least one directory/)
    assert.throws(() => parseImportArgs(['--label', 'arm-a', '--bogus', root], root), /unknown option/)
    assert.equal(parseImportArgs(['--label', 'arm-a', 'x'], root).into, join(root, '.agentteam'))
  })
})

test('a run archived by replace:true reaches the recorder through store.onRunEnded', async () => {
  const { createStore } = await import('../lib/store.js')
  const ctx = { workingDirectory: { get: () => tmpdir(), defaultDirectory: tmpdir() } }
  const store = createStore({ ctx, roster: { tryMembership: () => null }, settings: resolveSettings({}) })
  const seen = []
  const off = store.onRunEnded((agent, state) => seen.push(state.runId))
  store.onRunEnded(() => {
    throw new Error('listener errors are swallowed')
  })
  store.notifyRunEnded({}, { runId: 'r-1' })
  off()
  store.notifyRunEnded({}, { runId: 'r-2' })
  assert.deepEqual(seen, ['r-1'])
})
