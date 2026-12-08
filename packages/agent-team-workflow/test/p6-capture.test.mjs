/**
 * P6 capture CLI: argument validation, overwrite refusal, finalized/failed
 * archiving, the documented directory layout, meta derivation, switch-effect
 * checks, dry runs and usage-coverage warnings.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { buildChecks, buildMeta, captureRun, parseCaptureArgs } from '../bin/p6-capture.mjs'

const execFileAsync = promisify(execFile)
const NOW = '2026-12-04T12:00:00.000Z'
const VERIFY = 'node --test test/*.test.mjs'
const META_KEYS = [
  'label',
  'arm',
  'overlay',
  'commit',
  'date',
  'startedAt',
  'endedAt',
  'phase',
  'runId',
  'dshVersion',
  'node',
  'os',
  'provider',
  'model',
  'thinking',
  'fixtureHead',
  'itemCount',
  'reviewDepth',
  'worktreeMode',
  'verifyCommands',
  'usageCoverageComplete',
  'notes',
  'checks',
  'reasoningEffort',
  'judgePassed',
]

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' })
  return stdout.trim()
}

async function initRepo(dir) {
  await mkdir(dir, { recursive: true })
  await git(dir, ['init', '-q', '-b', 'main'])
  await git(dir, ['config', 'user.email', 'p6-capture@example.test'])
  await git(dir, ['config', 'user.name', 'P6 Capture Test'])
  await git(dir, ['config', 'commit.gpgsign', 'false'])
  await writeFile(join(dir, 'README.md'), '# fixture\n')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-q', '-m', 'initial commit'])
  return git(dir, ['rev-parse', 'HEAD'])
}

async function withTemp(fn) {
  const root = await mkdtemp(join(tmpdir(), 'atw-p6-capture-'))
  try {
    return await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

async function createEvidence(root) {
  const evidence = join(root, 'evidence')
  await mkdir(join(evidence, 'overlays'), { recursive: true })
  await writeFile(join(evidence, 'overlays', 'arm-a-baseline.yml'), '# arm a\nleadQuiescence: false\n')
  await writeFile(join(evidence, 'overlays', 'arm-b-default.yml'), '# arm b\nleadQuiescence: true\n')
  await writeFile(join(evidence, 'overlays', 'arm-c-aggressive.yml'), '# arm c\nleadQuiescence: true\n')
  await writeFile(join(evidence, 'task.txt'), 'task text\n')
  return evidence
}

function review(reviewer, submittedAt, evidenceChecked) {
  return {
    round: 1,
    reportSeq: 1,
    reviewer,
    status: 'submitted',
    verdict: 'approve',
    requestedAt: '2026-12-04T10:00:00.000Z',
    submittedAt,
    evidenceChecked,
  }
}

/**
 * Synthetic state modelled on a real P6 run. The c arm turns on all three
 * checked switches; a and b leave them off.
 */
function syntheticState({
  arm = 'c',
  phase = 'finalized',
  auto = arm === 'c',
  fixReviewer = arm === 'c' ? 'reviewer-2' : 'reviewer',
  addReviewer = 'reviewer',
  early = arm === 'c',
  coverageComplete = true,
  runId = 'run-p6-c',
  teamId = 'team-c',
} = {}) {
  const aggressive = arm === 'c'
  const items = [
    {
      id: 'fix-normalize',
      owner: 'worker-a',
      status: 'approved',
      blockedBy: [],
      reviewers: [fixReviewer],
      reviews: [review(fixReviewer, '2026-12-04T10:10:00.000Z', aggressive ? ['hostVerified:abc1234'] : ['read src/normalize.js'])],
      createdAt: '2026-12-04T09:59:00.000Z',
      reportedAt: '2026-12-04T10:10:00.000Z',
      approvedAt: '2026-12-04T10:10:00.000Z',
      approvedBy: fixReviewer,
    },
    {
      id: 'add-summarize',
      owner: 'worker-b',
      status: 'approved',
      blockedBy: [],
      reviewers: [addReviewer],
      reviews: [review(addReviewer, '2026-12-04T10:11:00.000Z', aggressive ? ['hostVerified:abc1234'] : ['read src/summarize.js'])],
      createdAt: '2026-12-04T09:59:00.000Z',
      reportedAt: '2026-12-04T10:11:00.000Z',
      approvedAt: '2026-12-04T10:11:00.000Z',
      approvedBy: addReviewer,
    },
    {
      id: 'docs-api',
      owner: 'worker-a',
      status: 'approved',
      blockedBy: ['fix-normalize', 'add-summarize'],
      reviewers: ['reviewer'],
      reviews: auto ? [] : [review('reviewer', '2026-12-04T10:15:00.000Z', ['read README.md'])],
      report: auto
        ? { autoApproved: { at: '2026-12-04T10:15:00.000Z', reasons: ['item-trivial'], sha: 'abc1234' } }
        : { files: ['README.md'], hostVerified: { ok: true, sha: 'abc1234', commands: [] } },
      git: early
        ? { worktreeCreatedAt: '2026-12-04T10:05:00.000Z', earlyStartFrom: ['fix-normalize', 'add-summarize'] }
        : { worktreeCreatedAt: '2026-12-04T10:20:00.000Z' },
      createdAt: '2026-12-04T09:59:00.000Z',
      reportedAt: '2026-12-04T10:15:00.000Z',
      approvedAt: '2026-12-04T10:15:00.000Z',
      approvedBy: auto ? 'host:low-risk' : 'reviewer',
    },
  ]
  const members = {
    lead: { uncachedInputTokens: 100, outputTokens: 10 },
    'worker-a': { uncachedInputTokens: 200, outputTokens: 20 },
    'worker-b': { uncachedInputTokens: 200, outputTokens: 20 },
    [fixReviewer]: { uncachedInputTokens: 300, outputTokens: 30 },
    [addReviewer]: { uncachedInputTokens: 400, outputTokens: 40 },
  }
  const expected = [...new Set(['lead', 'worker-a', 'worker-b', fixReviewer, addReviewer])]
  if (!coverageComplete) delete members[fixReviewer]
  return {
    runId,
    teamId,
    phase,
    createdAt: '2026-12-04T09:59:00.000Z',
    finalizedAt: phase === 'finalized' ? '2026-12-04T10:30:00.000Z' : null,
    settings: {
      defaultReviewDepth: 'standard',
      worktreeIsolation: 'parallel',
      gitVerifyCommands: [VERIFY],
      leadQuiescence: arm !== 'a',
      reviewReuseHostVerify: arm !== 'a',
      earlyDownstreamStart: aggressive,
      autoApproveLowRisk: aggressive,
      reviewerFanout: aggressive ? 2 : 1,
    },
    items,
    events: auto
      ? [
          {
            at: '2026-12-04T10:15:00.000Z',
            type: 'item/auto-approved',
            actor: 'host',
            detail: 'docs-api: low-risk (item-trivial), host verify abc1234',
          },
        ]
      : [],
    usage: {
      members,
      coverage: { complete: coverageComplete, expected },
      routing: {
        lead: { provider: 'magpie', model: 'mistral/deepseek-v4-1-flash-1017', calls: 1 },
        'worker-a': { provider: 'magpie', model: 'mistral/deepseek-v4-1-flash-1017', calls: 1 },
      },
    },
  }
}

async function writeState(fixture, state, { teamId = state.teamId ?? 'team-c', report = false, mtime = null } = {}) {
  const teamDir = join(fixture, '.agentteam', 'teams', teamId)
  await mkdir(teamDir, { recursive: true })
  const path = join(teamDir, 'state.json')
  await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  if (report) await writeFile(join(teamDir, 'report.md'), '# report\n', 'utf8')
  if (mtime !== null) await utimes(path, mtime, mtime)
  return path
}

test('parseCaptureArgs validates the arm, label prefix, required inputs and defaults', () => {
  const options = parseCaptureArgs(
    [
      '--arm', 'b',
      '--label', 'b-3b',
      '--fixture', 'fixture',
      '--evidence', 'evidence',
      '--dsh-version', '0.2.1',
      '--model', 'mistral/deepseek-v4-1-flash-1017',
      '--thinking', 'auto (bias low)',
      '--notes', 'cold start',
      '--dry-run',
    ],
    { cwd: '/work', repoRoot: '/repo' },
  )
  assert.equal(options.arm, 'b')
  assert.equal(options.label, 'b-3b')
  assert.equal(options.seq, '3b')
  assert.equal(options.overlay, 'overlays/arm-b-default.yml')
  assert.equal(options.fixture, '/work/fixture')
  assert.equal(options.evidence, '/work/evidence')
  assert.equal(options.dshVersion, '0.2.1')
  assert.equal(options.dryRun, true)

  const defaults = parseCaptureArgs(['--arm', 'a', '--label', 'a-1', '--fixture', 'f'], { cwd: '/work', repoRoot: '/repo' })
  assert.equal(defaults.evidence, '/repo/docs/evidence/live-p6')
  assert.equal(defaults.failed, null)

  assert.throws(() => parseCaptureArgs(['--label', 'b-1', '--fixture', 'f'], { repoRoot: '/repo' }), /--arm is required/)
  assert.throws(() => parseCaptureArgs(['--arm', 'g', '--label', 'g-1', '--fixture', 'f'], { repoRoot: '/repo' }), /--arm must be one of/)
  const leaveOneOut = parseCaptureArgs(['--arm', 'f', '--label', 'f-2', '--fixture', 'f'], { repoRoot: '/repo' })
  assert.equal(leaveOneOut.overlay, 'overlays/arm-f-no-fanout.yml')
  assert.throws(() => parseCaptureArgs(['--arm', 'c', '--label', 'b-1', '--fixture', 'f'], { repoRoot: '/repo' }), /prefix/)
  assert.throws(() => parseCaptureArgs(['--arm', 'b', '--label', 'b-x', '--fixture', 'f'], { repoRoot: '/repo' }), /--label must match/)
  assert.throws(() => parseCaptureArgs(['--arm', 'b', '--label', 'b-1'], { repoRoot: '/repo' }), /--fixture is required/)
  assert.throws(() => parseCaptureArgs(['--arm', 'b', '--label', 'b-1', '--fixture', 'f', '--failed'], { repoRoot: '/repo' }), /--failed needs a value/)
  assert.throws(() => parseCaptureArgs(['--arm', 'b', '--label', 'b-1', '--fixture', 'f', '--nope'], { repoRoot: '/repo' }), /unknown option/)
  assert.throws(() => parseCaptureArgs(['--arm', 'b', '--label', 'b-1', '--fixture', 'f', 'stray'], { repoRoot: '/repo' }), /unexpected argument/)
})

test('buildMeta follows the README template and keeps unknown values null', () => {
  const options = {
    label: 'c-1',
    arm: 'c',
    overlay: 'overlays/arm-c-aggressive.yml',
    dshVersion: null,
    model: null,
    thinking: null,
    notes: null,
  }
  const meta = buildMeta({
    options,
    state: syntheticState({ arm: 'c' }),
    commit: 'abc123',
    fixtureHead: null,
    checks: [{ name: 'x', expected: true, observed: true, ok: true }],
    now: NOW,
  })
  assert.deepEqual(Object.keys(meta), META_KEYS)
  assert.equal(meta.label, 'c-1')
  assert.equal(meta.overlay, 'overlays/arm-c-aggressive.yml')
  assert.equal(meta.commit, 'abc123')
  assert.equal(meta.date, NOW)
  assert.equal(meta.startedAt, '2026-12-04T09:59:00.000Z')
  assert.equal(meta.endedAt, '2026-12-04T10:30:00.000Z')
  assert.equal(meta.phase, 'finalized')
  assert.equal(meta.runId, 'run-p6-c')
  assert.equal(meta.dshVersion, null)
  assert.equal(meta.node, process.version)
  assert.equal(meta.os, process.platform)
  assert.equal(meta.provider, 'magpie')
  assert.equal(meta.model, 'mistral/deepseek-v4-1-flash-1017')
  assert.equal(meta.thinking, null)
  assert.equal(meta.fixtureHead, null)
  assert.equal(meta.itemCount, 3)
  assert.equal(meta.reviewDepth, 'standard')
  assert.equal(meta.worktreeMode, 'parallel')
  assert.deepEqual(meta.verifyCommands, [VERIFY])
  assert.equal(meta.usageCoverageComplete, true)
  assert.equal(meta.notes, null)
  assert.deepEqual(meta.checks, [{ name: 'x', expected: true, observed: true, ok: true }])
  assert.equal(meta.reasoningEffort, null, 'no resolvedEffort recorded in the routing snapshot')
  assert.equal(meta.judgePassed, null, 'not judged')

  const unknown = buildMeta({ options: { ...options, label: 'a-1', arm: 'a' }, state: { phase: 'executing' }, now: NOW })
  assert.equal(unknown.startedAt, null)
  assert.equal(unknown.endedAt, null)
  assert.equal(unknown.runId, null)
  assert.equal(unknown.provider, null)
  assert.equal(unknown.itemCount, null)
  assert.equal(unknown.reviewDepth, null)
  assert.equal(unknown.worktreeMode, null)
  assert.equal(unknown.verifyCommands, null)
  assert.equal(unknown.usageCoverageComplete, null)
})

test('arm c shows the three aggressive signals; arm a shows none of them', () => {
  const c = Object.fromEntries(buildChecks(syntheticState({ arm: 'c' }), 'c').map((check) => [check.name, check]))
  assert.equal(c['autoApproveLowRisk/docs-api'].expected, true)
  assert.equal(c['autoApproveLowRisk/docs-api'].observed, true)
  assert.equal(c['autoApproveLowRisk/docs-api'].ok, true)
  assert.equal(c['reviewerFanout/fix-normalize'].observed, 'reviewer-2')
  assert.equal(c['reviewerFanout/fix-normalize'].ok, true)
  assert.equal(c['reviewerFanout/add-summarize'].observed, 'reviewer')
  assert.equal(c['reviewerFanout/add-summarize'].ok, true)
  assert.equal(c['earlyDownstreamStart/docs-api'].observed, true)
  assert.equal(c['earlyDownstreamStart/docs-api'].ok, true)
  assert.equal(c['usageCoverageComplete'].observed, true)
  assert.equal(c['usageCoverageComplete'].ok, true)
  assert.equal(c['info/leadQuiescence'].observed, true)
  assert.equal(c['info/leadQuiescence'].ok, null)
  assert.equal(c['info/reviewReuseHostVerify'].observed, true)
  assert.equal(c['info/reviewReuseHostVerify'].ok, null)

  const a = Object.fromEntries(buildChecks(syntheticState({ arm: 'a' }), 'a').map((check) => [check.name, check]))
  assert.equal(a['autoApproveLowRisk/docs-api'].expected, false)
  assert.equal(a['autoApproveLowRisk/docs-api'].observed, false)
  assert.equal(a['autoApproveLowRisk/docs-api'].ok, true)
  assert.equal(a['reviewerFanout/fix-normalize'].observed, 'reviewer')
  assert.equal(a['reviewerFanout/fix-normalize'].ok, true)
  assert.equal(a['reviewerFanout/add-summarize'].observed, 'reviewer')
  assert.equal(a['reviewerFanout/add-summarize'].ok, true)
  assert.equal(a['earlyDownstreamStart/docs-api'].observed, false)
  assert.equal(a['earlyDownstreamStart/docs-api'].ok, true)
  assert.equal(a['usageCoverageComplete'].observed, true)
  assert.equal(a['info/leadQuiescence'].observed, false)
  assert.equal(a['info/reviewReuseHostVerify'].observed, false)

  const missing = Object.fromEntries(buildChecks({ items: [], settings: {} }, 'c').map((check) => [check.name, check]))
  assert.equal(missing['autoApproveLowRisk/docs-api'].observed, null)
  assert.equal(missing['autoApproveLowRisk/docs-api'].ok, null)
  assert.equal(missing['earlyDownstreamStart/docs-api'].observed, null)
  assert.equal(missing['earlyDownstreamStart/docs-api'].ok, null)
  assert.equal(missing['usageCoverageComplete'].observed, null)
  assert.equal(missing['usageCoverageComplete'].ok, null)

  // "Before both were approved" means before the later approval completed:
  // starting between the two approvals still counts, starting after both does not.
  const between = syntheticState({ arm: 'c' })
  between.items[2].git = { worktreeCreatedAt: '2026-12-04T10:10:30.000Z' }
  const betweenEarly = buildChecks(between, 'c').find((check) => check.name === 'earlyDownstreamStart/docs-api')
  assert.equal(betweenEarly.observed, true)
  const afterBoth = syntheticState({ arm: 'c' })
  afterBoth.items[2].git = { worktreeCreatedAt: '2026-12-04T10:11:30.000Z' }
  const afterEarly = buildChecks(afterBoth, 'c').find((check) => check.name === 'earlyDownstreamStart/docs-api')
  assert.equal(afterEarly.observed, false)
})

test('leave-one-out arms d/e/f expect arm C with exactly one switch off', () => {
  const checksFor = (arm, overrides) =>
    Object.fromEntries(buildChecks(syntheticState({ arm: 'c', ...overrides }), arm).map((check) => [check.name, check]))
  const d = checksFor('d', { early: false })
  assert.deepEqual(
    [d['earlyDownstreamStart/docs-api'].expected, d['autoApproveLowRisk/docs-api'].expected, d['reviewerFanout/fix-normalize'].expected],
    [false, true, 'reviewer-2'],
  )
  assert.equal(d['earlyDownstreamStart/docs-api'].ok, true)
  const e = checksFor('e', { auto: false })
  assert.deepEqual(
    [e['earlyDownstreamStart/docs-api'].expected, e['autoApproveLowRisk/docs-api'].expected, e['reviewerFanout/fix-normalize'].expected],
    [true, false, 'reviewer-2'],
  )
  assert.equal(e['autoApproveLowRisk/docs-api'].ok, true)
  const f = checksFor('f', { fixReviewer: 'reviewer' })
  assert.deepEqual(
    [f['earlyDownstreamStart/docs-api'].expected, f['autoApproveLowRisk/docs-api'].expected, f['reviewerFanout/fix-normalize'].expected],
    [true, true, 'reviewer'],
  )
  assert.equal(f['reviewerFanout/fix-normalize'].ok, true)
  const fWrong = checksFor('f', {})
  assert.equal(fWrong['reviewerFanout/fix-normalize'].ok, false, 'a fanned-out reviewer in arm f is flagged')
})

test('capture writes the documented layout and derives meta from state and git', async () => {
  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    const repo = join(root, 'repo')
    const repoHead = await initRepo(repo)
    await initRepo(fixture)
    const evidence = await createEvidence(root)
    const sourceState = syntheticState({ arm: 'c' })
    const sourcePath = await writeState(fixture, sourceState, { report: true })
    const options = parseCaptureArgs(
      [
        '--arm', 'c',
        '--label', 'c-1',
        '--fixture', fixture,
        '--evidence', evidence,
        '--dsh-version', '0.2.1',
        '--notes', 'first c run',
      ],
      { cwd: root, repoRoot: repo },
    )
    const result = await captureRun(options, { now: () => NOW })
    assert.equal(result.dryRun, false)
    const source = await readFile(sourcePath)
    assert.deepEqual(await readFile(join(evidence, 'c', '1', '.agentteam', 'teams', 'team-c', 'state.json')), source)
    assert.deepEqual(await readFile(join(evidence, 'runs', 'c-1', 'state.json')), source)
    assert.equal(await readFile(join(evidence, 'runs', 'c-1', 'overlay.yml'), 'utf8'), '# arm c\nleadQuiescence: true\n')
    assert.equal(await readFile(join(evidence, 'runs', 'c-1', 'task.txt'), 'utf8'), 'task text\n')
    assert.equal(await readFile(join(evidence, 'runs', 'c-1', 'report.md'), 'utf8'), '# report\n')
    assert.equal(await exists(join(evidence, 'runs', 'c-1', 'FAILED.md')), false)

    const meta = JSON.parse(await readFile(join(evidence, 'runs', 'c-1', 'meta.json'), 'utf8'))
    assert.deepEqual(Object.keys(meta), META_KEYS)
    assert.equal(meta.label, 'c-1')
    assert.equal(meta.arm, 'c')
    assert.equal(meta.overlay, 'overlays/arm-c-aggressive.yml')
    assert.equal(meta.commit, repoHead)
    assert.equal(meta.date, NOW)
    assert.equal(meta.startedAt, '2026-12-04T09:59:00.000Z')
    assert.equal(meta.endedAt, '2026-12-04T10:30:00.000Z')
    assert.equal(meta.phase, 'finalized')
    assert.equal(meta.runId, 'run-p6-c')
    assert.equal(meta.dshVersion, '0.2.1')
    assert.equal(meta.node, process.version)
    assert.equal(meta.os, process.platform)
    assert.equal(meta.provider, 'magpie')
    assert.equal(meta.model, 'mistral/deepseek-v4-1-flash-1017')
    assert.equal(meta.thinking, null)
    assert.equal(meta.fixtureHead, null, 'the synthetic fixture does not descend from the documented start commit')
    assert.equal(meta.itemCount, 3)
    assert.equal(meta.reviewDepth, 'standard')
    assert.equal(meta.worktreeMode, 'parallel')
    assert.deepEqual(meta.verifyCommands, [VERIFY])
    assert.equal(meta.usageCoverageComplete, true)
    assert.equal(meta.notes, 'first c run')
    assert.ok(result.warnings.some((warning) => /fixture HEAD/.test(warning)))
    assert.deepEqual(meta.checks.map((check) => check.ok), [true, true, true, true, true, null, null])
    assert.deepEqual(meta.checks.map((check) => check.name), [
      'autoApproveLowRisk/docs-api',
      'reviewerFanout/fix-normalize',
      'reviewerFanout/add-summarize',
      'earlyDownstreamStart/docs-api',
      'usageCoverageComplete',
      'info/leadQuiescence',
      'info/reviewReuseHostVerify',
    ])
  })
})

test('an existing label is refused under either output location', async () => {
  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    const repo = join(root, 'repo')
    await initRepo(repo)
    await initRepo(fixture)
    const evidence = await createEvidence(root)
    await writeState(fixture, syntheticState({ arm: 'c' }))
    const first = parseCaptureArgs(['--arm', 'c', '--label', 'c-1', '--fixture', fixture, '--evidence', evidence], {
      cwd: root,
      repoRoot: repo,
    })
    await captureRun(first, { now: () => NOW })
    await assert.rejects(
      captureRun(first, { now: () => NOW }),
      /refusing to overwrite: .*c\/1 already exists/,
    )

    await mkdir(join(evidence, 'runs', 'c-2'), { recursive: true })
    const second = parseCaptureArgs(['--arm', 'c', '--label', 'c-2', '--fixture', fixture, '--evidence', evidence], {
      cwd: root,
      repoRoot: repo,
    })
    await assert.rejects(captureRun(second, { now: () => NOW }), /refusing to overwrite: .*runs\/c-2 already exists/)
  })
})

test('a non-finalized run is refused unless --failed archives it with FAILED.md', async () => {
  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    const repo = join(root, 'repo')
    await initRepo(repo)
    await initRepo(fixture)
    const evidence = await createEvidence(root)
    await writeState(fixture, syntheticState({ arm: 'b', phase: 'executing' }))
    const base = ['--arm', 'b', '--label', 'b-1', '--fixture', fixture, '--evidence', evidence]
    await assert.rejects(
      captureRun(parseCaptureArgs(base, { cwd: root, repoRoot: repo }), { now: () => NOW }),
      /not "finalized".*--failed/s,
    )
    assert.equal(await exists(join(evidence, 'b', '1')), false)
    assert.equal(await exists(join(evidence, 'runs', 'b-1')), false)

    const failed = await captureRun(
      parseCaptureArgs([...base, '--failed', 'host exited during review'], { cwd: root, repoRoot: repo }),
      { now: () => NOW },
    )
    assert.equal(failed.meta.phase, 'executing')
    assert.equal(failed.meta.endedAt, null)
    const message = await readFile(join(evidence, 'runs', 'b-1', 'FAILED.md'), 'utf8')
    assert.match(message, /# FAILED run: b-1/)
    assert.match(message, /host exited during review/)
    assert.match(message, /phase: executing/)
    assert.equal(await exists(join(evidence, 'runs', 'b-1', 'state.json')), true)
    assert.equal(await exists(join(evidence, 'b', '1', '.agentteam', 'teams', 'team-c', 'state.json')), true)
  })
})

test('--dry-run reads and reports but writes nothing', async () => {
  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    const repo = join(root, 'repo')
    await initRepo(repo)
    await initRepo(fixture)
    const evidence = await createEvidence(root)
    await writeState(fixture, syntheticState({ arm: 'a' }))
    const options = parseCaptureArgs(
      ['--arm', 'a', '--label', 'a-1', '--fixture', fixture, '--evidence', evidence, '--dry-run'],
      { cwd: root, repoRoot: repo },
    )
    const result = await captureRun(options, { now: () => NOW })
    assert.equal(result.dryRun, true)
    assert.equal(result.meta.runId, 'run-p6-c')
    assert.ok(result.files.length >= 5)
    assert.equal(await exists(join(evidence, 'a')), false)
    assert.equal(await exists(join(evidence, 'runs')), false)
  })
})

test('the newest state.json under the fixture is chosen by mtime', async () => {
  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    const repo = join(root, 'repo')
    await initRepo(repo)
    await initRepo(fixture)
    const evidence = await createEvidence(root)
    await writeState(fixture, syntheticState({ arm: 'a', runId: 'run-old', teamId: 'team-old' }), {
      teamId: 'team-old',
      mtime: new Date('2026-12-01T00:00:00.000Z'),
    })
    await writeState(fixture, syntheticState({ arm: 'a', runId: 'run-new', teamId: 'team-new' }), {
      teamId: 'team-new',
      mtime: new Date('2026-12-02T00:00:00.000Z'),
    })
    const options = parseCaptureArgs(['--arm', 'a', '--label', 'a-1', '--fixture', fixture, '--evidence', evidence], {
      cwd: root,
      repoRoot: repo,
    })
    const result = await captureRun(options, { now: () => NOW })
    assert.equal(result.teamId, 'team-new')
    assert.equal(result.meta.runId, 'run-new')
    assert.equal(await exists(join(evidence, 'a', '1', '.agentteam', 'teams', 'team-new', 'state.json')), true)
    assert.equal(await exists(join(evidence, 'a', '1', '.agentteam', 'teams', 'team-old', 'state.json')), false)
  })
})

test('incomplete usage coverage is archived but flagged', async () => {
  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    const repo = join(root, 'repo')
    await initRepo(repo)
    await initRepo(fixture)
    const evidence = await createEvidence(root)
    const state = syntheticState({ arm: 'b', coverageComplete: false })
    await writeState(fixture, state)
    const options = parseCaptureArgs(['--arm', 'b', '--label', 'b-1', '--fixture', fixture, '--evidence', evidence], {
      cwd: root,
      repoRoot: repo,
    })
    const result = await captureRun(options, { now: () => NOW })
    assert.equal(result.meta.usageCoverageComplete, false)
    const coverage = result.checks.find((check) => check.name === 'usageCoverageComplete')
    assert.equal(coverage.observed, false)
    assert.equal(coverage.ok, false)
    const meta = JSON.parse(await readFile(join(evidence, 'runs', 'b-1', 'meta.json'), 'utf8'))
    assert.equal(meta.usageCoverageComplete, false)
    assert.equal(meta.checks.find((check) => check.name === 'usageCoverageComplete').ok, false)
  })
})

test('a missing fixture and a missing archive input are clear errors', async () => {
  await withTemp(async (root) => {
    const repo = join(root, 'repo')
    await initRepo(repo)
    const evidence = await createEvidence(root)
    const missingFixture = parseCaptureArgs(
      ['--arm', 'b', '--label', 'b-1', '--fixture', join(root, 'no-such-fixture'), '--evidence', evidence],
      { cwd: root, repoRoot: repo },
    )
    await assert.rejects(captureRun(missingFixture, { now: () => NOW }), /fixture not found/)

    const fixture = join(root, 'fixture')
    await initRepo(fixture)
    await writeState(fixture, syntheticState({ arm: 'b' }))
    await rm(join(evidence, 'task.txt'))
    const missingTask = parseCaptureArgs(['--arm', 'b', '--label', 'b-2', '--fixture', fixture, '--evidence', evidence], {
      cwd: root,
      repoRoot: repo,
    })
    await assert.rejects(captureRun(missingTask, { now: () => NOW }), /missing archive input: .*task\.txt/)
  })
})
