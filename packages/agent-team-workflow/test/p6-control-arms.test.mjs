/**
 * P8 control arms (docs/evidence/live-p6 README §8): solo (s) capture from a
 * synthetic DSH session cache, fast-path (p) checks, and the hidden judge
 * wired into capture for team and solo runs. No host paths: the session cache,
 * fixture and evidence directories are all temporary.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { buildChecks, buildFastPathChecks, buildSoloChecks, captureRun, parseCaptureArgs } from '../bin/p6-capture.mjs'
import { buildSoloRecord, readSoloSessions } from '../bin/p6-solo-source.mjs'
import { compareRuns, readRuns, renderMarkdown, soloMetrics } from '../bench/summarize-ab-runs.mjs'

const execFileAsync = promisify(execFile)
const EVIDENCE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'evidence', 'live-p6')
const SUMMARIZER = fileURLToPath(new URL('../bench/summarize-ab-runs.mjs', import.meta.url))
const NOW = '2026-12-05T12:00:00.000Z'
const MODEL = 'mistral/deepseek-v4-1-flash-1017'

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' })
  return stdout.trim()
}

async function withTemp(fn) {
  const root = await mkdtemp(join(tmpdir(), 'atw-p6-control-'))
  try {
    return await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function exists(path) {
  return stat(path).then(
    () => true,
    (error) => {
      if (error?.code === 'ENOENT') return false
      throw error
    },
  )
}

async function initRepo(dir, { files = null } = {}) {
  await mkdir(dir, { recursive: true })
  if (files !== null) await cp(files, dir, { recursive: true })
  else await writeFile(join(dir, 'README.md'), '# repo\n')
  await git(dir, ['init', '-q', '-b', 'main'])
  await git(dir, ['config', 'user.email', 'p6-control@example.test'])
  await git(dir, ['config', 'user.name', 'P6 Control Test'])
  await git(dir, ['config', 'commit.gpgsign', 'false'])
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-q', '-m', 'start'])
}

/** Evidence dir with every arm input plus the real judge and fixture baseline. */
async function createEvidence(root, { judge = true } = {}) {
  const evidence = join(root, 'evidence')
  await mkdir(join(evidence, 'overlays'), { recursive: true })
  for (const name of ['arm-c-aggressive.yml', 'arm-p-fastpath.yml', 'arm-s-solo.yml']) {
    await writeFile(join(evidence, 'overlays', name), `# ${name}\n`)
  }
  await writeFile(join(evidence, 'task.txt'), 'team task\n')
  await writeFile(join(evidence, 'task-solo.txt'), 'solo task\n')
  if (judge) {
    await cp(join(EVIDENCE, 'judge'), join(evidence, 'judge'), { recursive: true })
    await cp(join(EVIDENCE, 'fixture', 'files'), join(evidence, 'fixture', 'files'), { recursive: true })
  }
  return evidence
}

/** Apply a complete, in-scope solution to a fixture working tree. */
async function solve(dir) {
  const normalize = join(dir, 'src', 'normalize.js')
  const source = await readFile(normalize, 'utf8')
  await writeFile(normalize, source.replace('return sum / values.length', 'return values.length === 0 ? 0 : sum / values.length'))
  await writeFile(
    join(dir, 'src', 'summarize.js'),
    'export function summarizeCounts(keys) {\n  const out = {}\n  for (const key of keys) out[key] = (out[key] ?? 0) + 1\n  return out\n}\n',
  )
  await writeFile(
    join(dir, 'test', 'summarize.test.mjs'),
    "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { summarizeCounts } from '../src/summarize.js'\n" +
      "test('counts', () => assert.deepEqual(summarizeCounts(['a', 'b', 'a']), { a: 2, b: 1 }))\n",
  )
  await appendFile(join(dir, 'test', 'normalize.test.mjs'), "\ntest('empty', () => assert.equal(average([]), 0))\n")
  await appendFile(join(dir, 'README.md'), '\n## API\n\n- average\n- normalizeCounts\n- summarizeCounts\n')
}

/** One projection-cache file shaped like DSH's `session_projcache/sessions/*.json`. */
async function writeSession(dshHome, id, { cwd, createdAt, mtime, totals, effort = 'high', subagent = null }) {
  const dir = join(dshHome, 'storages', 'session_projcache', 'sessions')
  await mkdir(dir, { recursive: true })
  const record = {
    version: 7,
    record: {
      identity: { formatVersion: 4, createdAt: Date.parse(createdAt), cwd, isSeeded: false, inheritedEventCount: 0 },
      rows: {
        tokenUsage: { ver: 2, seq: 1, val: { totals, last: null } },
        modelSelection: { ver: 3, seq: 1, val: { lastUsed: { provider: 'magpie', model: MODEL, reasoningEffort: effort } } },
        subagent: { ver: 1, seq: 1, val: subagent === null ? {} : { identity: { mode: 'continuable', label: subagent } } },
      },
    },
  }
  const path = join(dir, `${id}.json`)
  await writeFile(path, JSON.stringify(record))
  const at = new Date(mtime)
  await utimes(path, at, at)
}

const TOTALS_A = { uncachedInputTokens: 1000, outputTokens: 200, cacheReadTokens: 3000, cacheWriteTokens: 0 }
const TOTALS_B = { uncachedInputTokens: 500, outputTokens: 100, cacheReadTokens: 400, cacheWriteTokens: 0 }

/** Board state of a finalized fast-path run: one owner, no reviews, host approvals. */
function fastPathState({ branch = null } = {}) {
  const item = (id, blockedBy = []) => ({
    id,
    owner: 'worker',
    status: 'approved',
    blockedBy,
    reviewers: [],
    reviews: [],
    needsReview: false,
    approvedAt: '2026-12-05T10:10:00.000Z',
    approvedBy: 'host:fast-path',
  })
  return {
    runId: 'run-p',
    teamId: 'team-p',
    phase: 'finalized',
    createdAt: '2026-12-05T10:00:00.000Z',
    finalizedAt: '2026-12-05T10:20:00.000Z',
    settings: { fastPath: true, leadQuiescence: true, gitVerifyCommands: ['node --test test/*.test.mjs'] },
    git: branch === null ? undefined : { branch },
    items: [item('fix-normalize'), item('add-summarize'), item('docs-api', ['fix-normalize', 'add-summarize'])],
    events: [],
    usage: {
      members: { lead: { uncachedInputTokens: 10, outputTokens: 1 }, worker: { uncachedInputTokens: 20, outputTokens: 2 } },
      coverage: { complete: true, expected: ['lead', 'worker'] },
      routing: {
        lead: { provider: 'magpie', model: MODEL, resolvedEffort: 'low', calls: 2 },
        worker: { provider: 'magpie', model: MODEL, resolvedEffort: 'low', calls: 3 },
      },
    },
  }
}

async function writeState(fixture, state) {
  const dir = join(fixture, '.agentteam', 'teams', state.teamId)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`)
}

test('parseCaptureArgs accepts the control arms and --dsh-home', () => {
  const solo = parseCaptureArgs(['--arm', 's', '--label', 's-2', '--fixture', 'fx', '--dsh-home', 'home'], {
    cwd: '/work',
    repoRoot: '/repo',
  })
  assert.equal(solo.overlay, 'overlays/arm-s-solo.yml')
  assert.equal(solo.seq, '2')
  assert.equal(solo.dshHome, '/work/home')
  const fast = parseCaptureArgs(['--arm', 'p', '--label', 'p-1b', '--fixture', 'fx'], { cwd: '/work', repoRoot: '/repo' })
  assert.equal(fast.overlay, 'overlays/arm-p-fastpath.yml')
  assert.throws(() => parseCaptureArgs(['--arm', 's', '--label', 'p-1', '--fixture', 'fx'], { repoRoot: '/repo' }), /prefix/)
  assert.throws(() => parseCaptureArgs(['--arm', 'x', '--label', 'x-1', '--fixture', 'fx'], { repoRoot: '/repo' }), /a, b, c, d, e, f, p or s/)
})

test('fast-path checks pass on a fast-path board and fail on a reviewed one', () => {
  assert.deepEqual(
    buildChecks(fastPathState(), 'p').map((entry) => [entry.name, entry.ok]),
    [
      ['fastPath/singleOwner', true],
      ['fastPath/noPeerReview', true],
      ['fastPath/hostApproved', true],
      ['usageCoverageComplete', true],
      ['info/leadQuiescence', null],
    ],
  )
  const reviewed = fastPathState()
  reviewed.items[0].owner = 'worker-b'
  reviewed.items[1].reviews = [{ reviewer: 'reviewer', status: 'submitted' }]
  reviewed.items[2].approvedBy = 'reviewer'
  assert.deepEqual(
    buildFastPathChecks(reviewed).slice(0, 3).map((entry) => entry.ok),
    [false, false, false],
  )
  assert.deepEqual(
    buildFastPathChecks({}).slice(0, 3).map((entry) => entry.observed),
    [null, null, null],
  )
})

test('solo sessions are matched by fixture path, summed and timed from the cache', async () => {
  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    await mkdir(fixture)
    const dshHome = join(root, 'dsh')
    await writeSession(dshHome, 'session-top', {
      cwd: fixture,
      createdAt: '2026-12-05T10:00:00.000Z',
      mtime: '2026-12-05T10:05:00.000Z',
      totals: TOTALS_A,
    })
    await writeSession(dshHome, 'sub-1', {
      cwd: fixture,
      createdAt: '2026-12-05T10:01:00.000Z',
      mtime: '2026-12-05T10:04:00.000Z',
      totals: TOTALS_B,
      effort: 'low',
      subagent: 'helper',
    })
    await writeSession(dshHome, 'other', {
      cwd: join(root, 'elsewhere'),
      createdAt: '2026-12-05T09:00:00.000Z',
      mtime: '2026-12-05T11:00:00.000Z',
      totals: TOTALS_A,
    })
    const sessions = await readSoloSessions({ dshHome, fixture })
    assert.deepEqual(sessions.map((session) => [session.id, session.subagent]), [
      ['session-top', false],
      ['sub-1', true],
    ])
    const { record, warnings } = buildSoloRecord(sessions, { fixture })
    assert.deepEqual(warnings, [])
    assert.deepEqual(record.usage.totals, {
      uncachedInputTokens: 1500,
      outputTokens: 300,
      cacheReadTokens: 3400,
      cacheWriteTokens: 0,
    })
    assert.equal(record.usage.complete, true)
    assert.equal(record.startedAt, '2026-12-05T10:00:00.000Z')
    assert.equal(record.endedAt, '2026-12-05T10:05:00.000Z')
    assert.equal(record.wallMs, 5 * 60_000)
    assert.equal(record.wallClockSource, 'projcache-mtime')
    assert.deepEqual(record.model, { provider: 'magpie', model: MODEL, reasoningEffort: 'high' })
    assert.deepEqual(
      buildSoloChecks(record).map((entry) => [entry.name, entry.ok, entry.observed]),
      [
        ['solo/singleTopLevelSession', true, true],
        ['solo/noTeamBoard', true, true],
        ['usageCoverageComplete', true, true],
        ['info/reasoningEffort', null, 'high'],
        ['info/subagentSessions', null, 1],
      ],
    )
    assert.throws(() => buildSoloRecord([], { fixture }), /no DSH session recorded/)
    await assert.rejects(readSoloSessions({ dshHome: join(root, 'none'), fixture }), /no DSH session cache/)
  })
})

test('a solo capture archives solo.json, the solo task and a passing judge', async () => {
  await withTemp(async (root) => {
    const repo = join(root, 'repo')
    await initRepo(repo)
    const fixture = join(root, 'fixture')
    await initRepo(fixture, { files: join(EVIDENCE, 'fixture', 'files') })
    await solve(fixture)
    const dshHome = join(root, 'dsh')
    await writeSession(dshHome, 'session-top', {
      cwd: fixture,
      createdAt: '2026-12-05T10:00:00.000Z',
      mtime: '2026-12-05T10:03:00.000Z',
      totals: TOTALS_A,
    })
    const evidence = await createEvidence(root)
    const options = parseCaptureArgs(
      ['--arm', 's', '--label', 's-1', '--fixture', fixture, '--evidence', evidence, '--dsh-home', dshHome],
      { cwd: root, repoRoot: repo },
    )
    const result = await captureRun(options, { now: () => NOW })
    assert.equal(result.dryRun, false)
    assert.equal(result.judge.passed, true, JSON.stringify(result.judge.acceptance.failed))
    for (const file of ['solo.json', 'judge.json']) assert.ok(await exists(join(evidence, 's', '1', file)), file)
    for (const file of ['solo.json', 'overlay.yml', 'task.txt', 'judge.json', 'meta.json']) {
      assert.ok(await exists(join(evidence, 'runs', 's-1', file)), file)
    }
    assert.equal(await readFile(join(evidence, 'runs', 's-1', 'task.txt'), 'utf8'), 'solo task\n')
    const solo = JSON.parse(await readFile(join(evidence, 's', '1', 'solo.json'), 'utf8'))
    assert.equal(solo.usage.totals.cacheReadTokens, 3000)
    const meta = JSON.parse(await readFile(join(evidence, 'runs', 's-1', 'meta.json'), 'utf8'))
    assert.equal(meta.arm, 's')
    assert.equal(meta.overlay, 'overlays/arm-s-solo.yml')
    assert.equal(meta.startedAt, '2026-12-05T10:00:00.000Z')
    assert.equal(meta.endedAt, '2026-12-05T10:03:00.000Z')
    assert.equal(meta.phase, null)
    assert.equal(meta.runId, null)
    assert.equal(meta.provider, 'magpie')
    assert.equal(meta.model, MODEL)
    assert.equal(meta.itemCount, null)
    assert.equal(meta.usageCoverageComplete, true)
    assert.equal(meta.reasoningEffort, 'high')
    assert.equal(meta.judgePassed, true)
    await assert.rejects(captureRun(options, { now: () => NOW }), /refusing to overwrite/)
  })
})

test('arms s and p refuse to archive without the hidden judge', async () => {
  await withTemp(async (root) => {
    const repo = join(root, 'repo')
    await initRepo(repo)
    const fixture = join(root, 'fixture')
    await initRepo(fixture)
    const dshHome = join(root, 'dsh')
    await writeSession(dshHome, 'session-top', {
      cwd: fixture,
      createdAt: '2026-12-05T10:00:00.000Z',
      mtime: '2026-12-05T10:03:00.000Z',
      totals: TOTALS_A,
    })
    const evidence = await createEvidence(root, { judge: false })
    const solo = parseCaptureArgs(
      ['--arm', 's', '--label', 's-1', '--fixture', fixture, '--evidence', evidence, '--dsh-home', dshHome],
      { cwd: root, repoRoot: repo },
    )
    await assert.rejects(captureRun(solo, { now: () => NOW }), /arm s needs the hidden judge/)
    await writeState(fixture, fastPathState())
    const fast = parseCaptureArgs(['--arm', 'p', '--label', 'p-1', '--fixture', fixture, '--evidence', evidence], {
      cwd: root,
      repoRoot: repo,
    })
    await assert.rejects(captureRun(fast, { now: () => NOW }), /arm p needs the hidden judge/)
    assert.equal(await exists(join(evidence, 'runs')), false)
  })
})

test('a team capture judges the run branch and writes judge.json beside both state copies', async () => {
  await withTemp(async (root) => {
    const repo = join(root, 'repo')
    await initRepo(repo)
    const fixture = join(root, 'fixture')
    await initRepo(fixture, { files: join(EVIDENCE, 'fixture', 'files') })
    await git(fixture, ['checkout', '-q', '-b', 'agentteam/run-p'])
    await solve(fixture)
    await git(fixture, ['add', '-A'])
    await git(fixture, ['commit', '-q', '-m', 'run'])
    await git(fixture, ['checkout', '-q', 'main'])
    await writeState(fixture, fastPathState({ branch: 'agentteam/run-p' }))
    const evidence = await createEvidence(root)
    const options = parseCaptureArgs(['--arm', 'p', '--label', 'p-1', '--fixture', fixture, '--evidence', evidence], {
      cwd: root,
      repoRoot: repo,
    })
    const result = await captureRun(options, { now: () => NOW })
    assert.equal(result.judge.passed, true, JSON.stringify(result.judge.acceptance.failed))
    assert.deepEqual(result.judge.source, { kind: 'ref', ref: 'agentteam/run-p' })
    assert.ok(await exists(join(evidence, 'p', '1', '.agentteam', 'teams', 'team-p', 'judge.json')))
    assert.ok(await exists(join(evidence, 'runs', 'p-1', 'judge.json')))
    const meta = JSON.parse(await readFile(join(evidence, 'runs', 'p-1', 'meta.json'), 'utf8'))
    assert.equal(meta.judgePassed, true)
    assert.equal(meta.reasoningEffort, 'low')
    assert.ok(meta.checks.slice(0, 4).every((entry) => entry.ok === true))

    // A run whose branch and gate commit are gone is archived unjudged, with a warning.
    const gone = fastPathState({ branch: 'agentteam/gone' })
    gone.runId = 'run-c'
    await writeState(fixture, { ...gone, teamId: 'team-p' })
    const team = parseCaptureArgs(['--arm', 'c', '--label', 'c-1', '--fixture', fixture, '--evidence', evidence], {
      cwd: root,
      repoRoot: repo,
    })
    const unjudged = await captureRun(team, { now: () => NOW })
    assert.equal(unjudged.judge, null)
    assert.ok(unjudged.warnings.some((warning) => /not judged/.test(warning)))
    assert.equal(JSON.parse(await readFile(join(evidence, 'runs', 'c-1', 'meta.json'), 'utf8')).judgePassed, null)
  })
})

test('the summarizer reads solo.json with its judge and leaves team-only metrics n/a', async () => {
  const solo = {
    kind: 'solo',
    startedAt: '2026-12-05T10:00:00.000Z',
    endedAt: '2026-12-05T10:05:00.000Z',
    usage: { totals: { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 300, cacheWriteTokens: 50 }, complete: true, sessionCount: 1 },
  }
  const metrics = soloMetrics(solo)
  assert.equal(metrics.totalTokens, 500)
  assert.equal(metrics.wallMs, 300_000)
  assert.equal(metrics.leadTokens, null)
  assert.equal(metrics.firstPassApproveRate, null)
  assert.equal(soloMetrics({ ...solo, usage: { ...solo.usage, complete: false } }).totalTokens, null)

  await withTemp(async (root) => {
    const sDir = join(root, 's')
    await mkdir(join(sDir, '1'), { recursive: true })
    await mkdir(join(sDir, '2'), { recursive: true })
    await writeFile(join(sDir, '1', 'solo.json'), JSON.stringify(solo))
    await writeFile(
      join(sDir, '1', 'judge.json'),
      JSON.stringify({ passed: false, acceptance: { total: 8, failed: ['a', 'b'] } }),
    )
    await writeFile(join(sDir, '2', 'solo.json'), JSON.stringify(solo))
    const { runs, skipped } = await readRuns(sDir)
    assert.deepEqual(skipped, [])
    assert.equal(runs.length, 2)
    assert.equal(runs[0].hiddenAcceptance, 0.75)
    assert.equal(runs[0].judgePassed, false)
    assert.equal(runs[1].judged, false)
    assert.equal(runs[1].hiddenAcceptance, null)

    const report = compareRuns({
      before: { runs, skipped: [] },
      after: { runs, skipped: [] },
      beforeLabel: 'S',
      afterLabel: 'S again',
    })
    assert.equal(report.before.judged, 1)
    assert.equal(report.before.judgePassed, 0)
    const row = report.rows.find((entry) => entry.key === 'hiddenAcceptance')
    assert.ok(row)
    const markdown = renderMarkdown(report)
    assert.match(markdown, /hidden judge passed 0\/1/)
    assert.match(markdown, /Hidden acceptance cases passed/)
  })
})

test('all-zero solo session totals are treated as incomplete coverage (ADR-026)', async () => {
  const zeroTotals = { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    await mkdir(fixture)
    const dshHome = join(root, 'dsh')
    await writeSession(dshHome, 'session-zero', {
      cwd: fixture,
      createdAt: '2026-12-05T10:00:00.000Z',
      mtime: '2026-12-05T10:01:00.000Z',
      totals: zeroTotals,
    })
    const sessions = await readSoloSessions({ dshHome, fixture })
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].totals, null)
    const built = buildSoloRecord(sessions, { fixture })
    assert.equal(built.record.usage.complete, false)
    assert.equal(built.record.usage.totals, null)
    assert.ok(built.warnings.some((warning) => /session-zero/.test(warning)))
    const metrics = soloMetrics(built.record)
    assert.equal(metrics.usageComplete, false)
    assert.deepEqual(metrics.usageMissing, ['session-zero'])
    assert.equal(metrics.totalTokens, null)
    assert.equal(metrics.cacheHitRatio, null)

    // Even when buildSoloRecord is called directly with an all-zero totals object, complete stays false.
    const direct = buildSoloRecord(
      [
        {
          id: 'direct-zero',
          createdAt: '2026-12-05T10:00:00.000Z',
          updatedAt: '2026-12-05T10:01:00.000Z',
          subagent: false,
          label: null,
          totals: zeroTotals,
          lastUsed: null,
        },
      ],
      { fixture },
    )
    assert.equal(direct.record.usage.complete, false)
    assert.equal(direct.record.usage.totals, null)
    assert.ok(direct.warnings.some((warning) => /zero tokens/.test(warning)))
    assert.deepEqual(soloMetrics(direct.record).usageMissing, ['direct-zero'])
  })
})

test('soloMetrics populates usageMissing and crashed hidden acceptance scores 0 in the median', async () => {
  const incompleteWithSessions = soloMetrics({
    kind: 'solo',
    startedAt: '2026-12-05T10:00:00.000Z',
    endedAt: '2026-12-05T10:05:00.000Z',
    usage: { totals: TOTALS_A, complete: false, sessionCount: 2 },
    sessions: [
      { id: 'session-top', totals: TOTALS_A },
      { id: 'sub-missing', totals: null },
    ],
  })
  assert.deepEqual(incompleteWithSessions.usageMissing, ['sub-missing'])
  assert.equal(incompleteWithSessions.totalTokens, null)

  const incompleteEmptySessions = soloMetrics({
    kind: 'solo',
    startedAt: '2026-12-05T10:00:00.000Z',
    endedAt: '2026-12-05T10:05:00.000Z',
    usage: { totals: null, complete: false, sessionCount: 0 },
    sessions: [],
  })
  assert.deepEqual(incompleteEmptySessions.usageMissing, ['solo'])

  await withTemp(async (root) => {
    const beforeDir = join(root, 'before')
    const afterDir = join(root, 'after')
    await mkdir(join(beforeDir, '1'), { recursive: true })
    await mkdir(join(beforeDir, '2'), { recursive: true })
    await mkdir(afterDir, { recursive: true })
    const solo = {
      kind: 'solo',
      startedAt: '2026-12-05T10:00:00.000Z',
      endedAt: '2026-12-05T10:05:00.000Z',
      usage: { totals: TOTALS_A, complete: true, sessionCount: 1 },
      sessions: [{ id: 's1', totals: TOTALS_A }],
    }
    const incompleteSolo = {
      ...solo,
      usage: { totals: null, complete: false, sessionCount: 1 },
      sessions: [{ id: 's2', totals: null }],
    }
    await writeFile(join(beforeDir, '1', 'solo.json'), JSON.stringify(solo))
    // Crashed/timed-out acceptance run: passed === false and total === 0 must score 0, not null.
    await writeFile(
      join(beforeDir, '1', 'judge.json'),
      JSON.stringify({ passed: false, acceptance: { total: 0, failed: [], exitCode: 124 } }),
    )
    await writeFile(join(beforeDir, '2', 'solo.json'), JSON.stringify(incompleteSolo))
    await writeFile(
      join(beforeDir, '2', 'judge.json'),
      JSON.stringify({ passed: true, acceptance: { total: 8, failed: [] } }),
    )

    const { runs } = await readRuns(beforeDir)
    assert.equal(runs[0].hiddenAcceptance, 0)
    assert.equal(runs[1].hiddenAcceptance, 1)

    const report = compareRuns({ before: { runs, skipped: [] }, after: { runs: [], skipped: [] } })
    const hiddenRow = report.rows.find((entry) => entry.key === 'hiddenAcceptance')
    assert.equal(hiddenRow.before.count, 2)
    assert.equal(hiddenRow.before.median, 0.5)
    assert.equal(hiddenRow.before.min, 0)
    assert.equal(hiddenRow.before.max, 1)

    // CLI stderr should name the missing session and mention solo.json on empty sides.
    const { stderr } = await execFileAsync(process.execPath, [SUMMARIZER, '--before', beforeDir, '--after', afterDir])
    assert.match(stderr, /token capture misses s2;/)
    assert.doesNotMatch(stderr, /token capture misses ;/)
    assert.match(stderr, /no state\.json or solo\.json files/)
  })
})
