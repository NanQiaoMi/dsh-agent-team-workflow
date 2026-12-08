import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import {
  parseArgs as parseRunArgs,
  normalizeArmId,
  isTeamArm,
  overlayPathForArm,
  parseOverlayYaml,
  validateArmOverlays,
  dshArgsForArm,
  prepareWorkdir,
  extractPatch,
  parseSoloUsageFromEvents,
  summarizeTeamState,
} from '../run-eval.mjs'

import {
  parseArgs as parseSumArgs,
  parseJudgeReport,
  computeStats,
  renderArmRow,
  armDisplayLabel,
  buildSummaryMarkdown,
} from '../summarize.mjs'

const execFileAsync = promisify(execFile)

async function git(args, cwd) {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

test('prepareWorkdir extracts baseCommit tree without leaking post-base commits, tags, or remotes', async () => {
  const tmp = await makeTempDir('swebench-leak-test-')
  try {
    const srcRepo = path.join(tmp, 'src')
    const mirrorDir = path.join(tmp, 'mirror.git')
    const taskWorkdir = path.join(tmp, 'workdir')

    await fs.mkdir(srcRepo, { recursive: true })
    await git(['init', '-q', '-b', 'main'], srcRepo)
    await git(['config', 'user.name', 'Test'], srcRepo)
    await git(['config', 'user.email', 'test@local'], srcRepo)
    await git(['config', 'commit.gpgsign', 'false'], srcRepo)

    // Include a .gitignore and a tracked file matching it to verify force-add preserves tracked files
    await fs.writeFile(path.join(srcRepo, '.gitignore'), '*.ignored\n', 'utf8')
    await fs.writeFile(path.join(srcRepo, 'kept.ignored'), 'tracked-despite-gitignore\n', 'utf8')
    await fs.mkdir(path.join(srcRepo, 'pkg'), { recursive: true })
    await fs.writeFile(path.join(srcRepo, 'pkg', 'core.py'), 'def bug():\n    return 1\n', 'utf8')
    await git(['add', '-A', '-f'], srcRepo)
    await git(['commit', '-q', '-m', 'base commit'], srcRepo)
    const baseCommit = await git(['rev-parse', 'HEAD'], srcRepo)

    // Create a post-baseCommit "gold" fix, a tag, and another branch
    await fs.writeFile(path.join(srcRepo, 'pkg', 'core.py'), 'def bug():\n    return 42  # GOLD FIX\n', 'utf8')
    await git(['add', 'pkg/core.py'], srcRepo)
    await git(['commit', '-q', '-m', 'gold fix commit'], srcRepo)
    const goldCommit = await git(['rev-parse', 'HEAD'], srcRepo)
    await git(['tag', 'v1.0-gold'], srcRepo)
    await git(['branch', 'gold-fix-branch'], srcRepo)

    // Create bare mirror like ensureMirror()
    await git(['clone', '--mirror', srcRepo, mirrorDir], tmp)

    // Materialize task workdir
    const baseRef = await prepareWorkdir(mirrorDir, taskWorkdir, baseCommit)

    assert.equal(baseRef, await git(['rev-parse', 'HEAD'], taskWorkdir))
    assert.equal(await git(['rev-list', '--count', '--all'], taskWorkdir), '1')
    assert.equal(await git(['remote'], taskWorkdir), '')
    assert.equal(await git(['tag'], taskWorkdir), '')
    assert.equal(await git(['branch', '--format=%(refname:short)'], taskWorkdir), 'main')

    // Content must match baseCommit, NOT goldCommit
    const coreText = await fs.readFile(path.join(taskWorkdir, 'pkg', 'core.py'), 'utf8')
    assert.match(coreText, /return 1/)
    assert.doesNotMatch(coreText, /GOLD FIX/)
    assert.equal(
      await fs.readFile(path.join(taskWorkdir, 'kept.ignored'), 'utf8'),
      'tracked-despite-gitignore\n',
    )

    // Gold commit object must be completely unreachable in taskWorkdir
    await assert.rejects(
      () => git(['cat-file', '-e', goldCommit], taskWorkdir),
      'goldCommit must not exist in taskWorkdir object database',
    )
    await assert.rejects(
      () => git(['rev-parse', '--verify', 'v1.0-gold'], taskWorkdir),
      'gold tag must not exist in taskWorkdir',
    )
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('extractPatch excludes .venv, build/cache artifacts, binaries, and oversized untracked files in workdir and branch diffs', async () => {
  const tmp = await makeTempDir('swebench-patch-test-')
  try {
    const srcRepo = path.join(tmp, 'src')
    const mirrorDir = path.join(tmp, 'mirror.git')
    const taskWorkdir = path.join(tmp, 'workdir')

    await fs.mkdir(path.join(srcRepo, 'pkg'), { recursive: true })
    await git(['init', '-q', '-b', 'main'], srcRepo)
    await git(['config', 'user.name', 'Test'], srcRepo)
    await git(['config', 'user.email', 'test@local'], srcRepo)
    await git(['config', 'commit.gpgsign', 'false'], srcRepo)
    await fs.writeFile(path.join(srcRepo, 'pkg', 'mod.py'), 'x = 1\n', 'utf8')
    await git(['add', '-A'], srcRepo)
    await git(['commit', '-q', '-m', 'init'], srcRepo)
    const baseCommit = await git(['rev-parse', 'HEAD'], srcRepo)

    await git(['clone', '--mirror', srcRepo, mirrorDir], tmp)
    const baseRef = await prepareWorkdir(mirrorDir, taskWorkdir, baseCommit)

    // Legitimate edits + new test
    await fs.writeFile(path.join(taskWorkdir, 'pkg', 'mod.py'), 'x = 2\n', 'utf8')
    await fs.mkdir(path.join(taskWorkdir, 'tests'), { recursive: true })
    await fs.writeFile(path.join(taskWorkdir, 'tests', 'test_mod.py'), 'assert True\n', 'utf8')

    // Excluded environment/build/cache artifacts
    const artifactFiles = [
      '.venv/lib/python3.12/site-packages/foo.py',
      'venv/bin/activate',
      'env/lib/site.py',
      'pkg/__pycache__/mod.cpython-312.pyc',
      'stray.pyc',
      '.pytest_cache/v/cache/lastfailed',
      '.mypy_cache/3.12/mod.meta.json',
      '.tox/py312/log.txt',
      'demo.egg-info/PKG-INFO',
      'sub/nested.egg-info/SOURCES.txt',
      'build/lib/mod.py',
      'dist/demo-0.1.tar.gz',
      'node_modules/left-pad/index.js',
      '.agentteam/teams/t1/state.json',
    ]
    for (const rel of artifactFiles) {
      const full = path.join(taskWorkdir, rel)
      await fs.mkdir(path.dirname(full), { recursive: true })
      await fs.writeFile(full, 'artifact content\n', 'utf8')
    }

    // Binary untracked file and oversized untracked file
    await fs.writeFile(path.join(taskWorkdir, 'binary_dump.dat'), Buffer.from([0x89, 0x50, 0x00, 0x47]))
    await fs.writeFile(path.join(taskWorkdir, 'oversized.txt'), 'a'.repeat(2048), 'utf8')

    // 1) Workdir-diff path
    const workdirRes = await extractPatch(taskWorkdir, baseRef, null, { maxUntrackedFileBytes: 1024 })
    assert.equal(workdirRes.source, 'workdir')
    assert.match(workdirRes.patch, /pkg\/mod\.py/)
    assert.match(workdirRes.patch, /tests\/test_mod\.py/)
    for (const forbidden of [
      '.venv',
      'venv/',
      'env/',
      '__pycache__',
      '.pyc',
      '.pytest_cache',
      '.mypy_cache',
      '.tox',
      '.egg-info',
      'build/',
      'dist/',
      'node_modules',
      '.agentteam',
      'binary_dump.dat',
      'oversized.txt',
    ]) {
      assert.doesNotMatch(
        workdirRes.patch,
        new RegExp(forbidden.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
        `workdir patch must not include ${forbidden}`,
      )
    }

    // 2) Branch-diff path (even if artifacts were committed onto runBranch)
    await git(['checkout', '-q', '-b', 'agentteam/run-1'], taskWorkdir)
    await git(['add', '-A', '-f'], taskWorkdir)
    await git(['commit', '-q', '-m', 'agent work with accidental artifacts'], taskWorkdir)

    const branchRes = await extractPatch(taskWorkdir, baseRef, { git: { branch: 'agentteam/run-1' } })
    assert.equal(branchRes.source, 'branch:agentteam/run-1')
    assert.match(branchRes.patch, /pkg\/mod\.py/)
    assert.match(branchRes.patch, /tests\/test_mod\.py/)
    for (const forbidden of [
      '.venv',
      'venv/',
      'env/',
      '__pycache__',
      '.pyc',
      '.pytest_cache',
      '.mypy_cache',
      '.tox',
      '.egg-info',
      'build/',
      'dist/',
      'node_modules',
      '.agentteam',
    ]) {
      assert.doesNotMatch(
        branchRes.patch,
        new RegExp(forbidden.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
        `branch patch must not include ${forbidden}`,
      )
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('parseSoloUsageFromEvents handles timeout, errors, clean final stopReason, and avoids double counting', () => {
  // 1) Clean stream with per-step usage + DSH final event
  const cleanSteps = [
    JSON.stringify({ type: 'step', usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 20 } }),
    JSON.stringify({ type: 'step', usage: { input_tokens: 150, output_tokens: 60, cache_creation_input_tokens: 30 } }),
    JSON.stringify({ type: 'final', reason: 'completed' }),
  ].join('\n')
  const r1 = parseSoloUsageFromEvents(cleanSteps)
  assert.equal(r1.usageCoverageComplete, true)
  assert.equal(r1.totalTokens, 400)
  assert.equal(r1.modelCalls, 2)
  assert.equal(r1.stopReason, 'completed')

  // 2) Both per-step usage AND cumulative terminal result usage -> MUST NOT double count
  const withCumulativeResult = [
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 100, output_tokens: 50 } } }),
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 200, output_tokens: 75 } } }),
    JSON.stringify({
      type: 'result',
      stop_reason: 'end_turn',
      num_turns: 2,
      usage: { input_tokens: 300, output_tokens: 125, cache_read_input_tokens: 50, cache_creation_input_tokens: 25 },
    }),
  ].join('\n')
  const r2 = parseSoloUsageFromEvents(withCumulativeResult)
  assert.equal(r2.usageCoverageComplete, true)
  assert.equal(r2.totalTokens, 500)
  assert.equal(r2.modelCalls, 2)
  assert.equal(r2.stopReason, 'end_turn')

  // 3) Timed out -> usageCoverageComplete must be false & totalTokens null (ADR-026)
  const r3 = parseSoloUsageFromEvents(cleanSteps, { timedOut: true, exitCode: null })
  assert.equal(r3.usageCoverageComplete, false)
  assert.equal(r3.totalTokens, null)
  assert.deepEqual(r3.usageTotals, {
    uncachedInputTokens: 250,
    outputTokens: 100,
    cacheReadTokens: 20,
    cacheWriteTokens: 30,
  })

  // 4) Stream ended without final/result event -> incomplete
  const noFinal = JSON.stringify({ type: 'step', usage: { input_tokens: 100, output_tokens: 50 } })
  const r4 = parseSoloUsageFromEvents(noFinal)
  assert.equal(r4.usageCoverageComplete, false)
  assert.equal(r4.totalTokens, null)

  // 5) Stream ended with error event or error final reason -> incomplete
  const withError = [
    JSON.stringify({ type: 'step', usage: { input_tokens: 100, output_tokens: 50 } }),
    JSON.stringify({ type: 'error', message: 'rate limit' }),
    JSON.stringify({ type: 'final', reason: 'error' }),
  ].join('\n')
  const r5 = parseSoloUsageFromEvents(withError)
  assert.equal(r5.usageCoverageComplete, false)
  assert.equal(r5.totalTokens, null)
  assert.equal(r5.stopReason, 'error')

  // 6) Truncated/corrupt NDJSON line -> incomplete
  const truncated = cleanSteps + '\n{"type":"step","usage":'
  const r6 = parseSoloUsageFromEvents(truncated)
  assert.equal(r6.usageCoverageComplete, false)
  assert.equal(r6.totalTokens, null)
})

test('summarizeTeamState extracts member/stall-nudge, active-stall-warning, and reworkRounds from item reviews', () => {
  const state = {
    phase: 'finalized',
    usage: {
      coverage: { complete: true },
      totals: { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 2000, cacheWriteTokens: 100 },
      routing: {
        lead: { calls: 3 },
        worker: { calls: 7 },
      },
    },
    items: [
      {
        id: 'T1',
        reviews: [
          { status: 'submitted', verdict: 'request_changes' },
          { status: 'superseded', verdict: null },
          { status: 'submitted', verdict: 'approve_with_nits' },
        ],
      },
      {
        id: 'T2',
        reviews: [
          { status: 'submitted', verdict: 'block' },
          { status: 'submitted', verdict: 'request_changes' },
          { status: 'submitted', verdict: 'approve' },
          { status: 'pending', verdict: null },
        ],
      },
    ],
    events: [
      { type: 'item/reported' },
      { type: 'member/stall-nudge' },
      { type: 'member/active-stall-warning' },
      { type: 'member/stall-nudge' },
      { type: 'watchdog/nudge' }, // nonexistent legacy name must NOT be counted
    ],
  }

  const summary = summarizeTeamState(state)
  assert.equal(summary.phase, 'finalized')
  assert.equal(summary.usageCoverageComplete, true)
  assert.equal(summary.totalTokens, 3600)
  assert.equal(summary.partialTotalTokens, null)
  assert.equal(summary.itemCount, 2)
  assert.equal(summary.reworkRounds, 3)
  assert.equal(summary.stallNudges, 3)
  assert.equal(summary.modelCalls, 10)
  assert.equal(summary.verifyCommandsSource, null)
  assert.deepEqual(summary.resolvedVerifyCommands, [])
  assert.equal(summary.lazySpawnEvents, 0)
  assert.equal(summary.mergeConflicts, 0)
  assert.equal(summary.autoApprovedItems, 0)
})

test('summarizeTeamState records partialTotalTokens on incomplete coverage and extracts v2.9 diagnostics', () => {
  const nullSummary = summarizeTeamState(null)
  assert.deepEqual(nullSummary, {
    phase: null,
    usageCoverageComplete: false,
    totalTokens: null,
    partialTotalTokens: null,
    usageTotals: null,
    itemCount: null,
    reworkRounds: null,
    stallNudges: null,
    modelCalls: null,
    verifyCommandsSource: null,
    resolvedVerifyCommands: [],
    lazySpawnEvents: 0,
    mergeConflicts: 0,
    autoApprovedItems: 0,
  })

  const interrupted = {
    phase: 'executing',
    settings: {
      verifyCommandsSource: 'auto-discovered',
      gitVerifyCommands: ['pytest -q'],
    },
    usage: {
      coverage: { complete: false },
      totals: { uncachedInputTokens: 1200, outputTokens: 300, cacheReadTokens: 4000, cacheWriteTokens: 500 },
    },
    items: [
      { id: 'T1', approvedBy: 'host:auto-low-risk', reviews: [] },
      { id: 'T2', approvedBy: 'host:fast-path', reviews: [] },
      { id: 'T3', approvedBy: 'review', reviews: [] },
    ],
    events: [
      { type: 'member/lazy-spawn-retry' },
      { type: 'member/lazy-spawn-timeout' },
      { type: 'git/worktree-merge-conflict' },
      { type: 'git/worktree-merge-conflict' },
      { type: 'member/active-stall-warning' },
    ],
  }
  const s = summarizeTeamState(interrupted)
  assert.equal(s.usageCoverageComplete, false)
  assert.equal(s.totalTokens, null)
  assert.equal(s.partialTotalTokens, 6000)
  assert.equal(s.verifyCommandsSource, 'auto-discovered')
  assert.deepEqual(s.resolvedVerifyCommands, ['pytest -q'])
  assert.equal(s.lazySpawnEvents, 2)
  assert.equal(s.mergeConflicts, 2)
  assert.equal(s.autoApprovedItems, 2)
  assert.equal(s.stallNudges, 1)

  const zeroTotals = summarizeTeamState({
    phase: 'planned',
    usage: { coverage: { complete: false }, totals: { uncachedInputTokens: 0, outputTokens: 0 } },
  })
  assert.equal(zeroTotals.totalTokens, null)
  assert.equal(zeroTotals.partialTotalTokens, null)

  const nonFiniteTotals = summarizeTeamState({
    phase: 'planned',
    usage: { coverage: { complete: false }, totals: { uncachedInputTokens: Number.NaN, outputTokens: 50 } },
  })
  assert.equal(nonFiniteTotals.partialTotalTokens, null)
})

test('normalizeArmId and isTeamArm handle s, c, c2 aliases, and p consistently', () => {
  assert.equal(normalizeArmId('s'), 's')
  assert.equal(normalizeArmId('c'), 'c')
  assert.equal(normalizeArmId('c2'), 'c2')
  assert.equal(normalizeArmId(' C+ '), 'c2')
  assert.equal(normalizeArmId('c-plus'), 'c2')
  assert.equal(normalizeArmId('p'), 'p')

  assert.equal(isTeamArm('s'), false)
  assert.equal(isTeamArm('c'), true)
  assert.equal(isTeamArm('c2'), true)
  assert.equal(isTeamArm('p'), true)

  assert.match(overlayPathForArm('c2'), /overlays\/arm-c-plus\.yml$/)
  assert.match(overlayPathForArm('c+'), /overlays\/arm-c-plus\.yml$/)
  const c2Args = dshArgsForArm('c2')
  assert.equal(c2Args[c2Args.indexOf('--profile') + 1], 'headless-team')
  assert.match(c2Args[c2Args.indexOf('--patch') + 1], /overlays\/arm-c-plus\.yml$/)
})

test('Arm S uses overlays/arm-s-solo.yml with config parity, v2.9 overlays pass validation, and Arm P fails early when neither gitVerifyCommands nor autoDiscoverVerifyCommands is enabled', async () => {
  const sArgs = dshArgsForArm('s')
  const patchIdx = sArgs.indexOf('--patch')
  assert.notEqual(patchIdx, -1)
  assert.match(sArgs[patchIdx + 1], /overlays\/arm-s-solo\.yml$/)

  const overlays = await validateArmOverlays(['s', 'c', 'c2', 'p'])
  assert.equal(overlays.s.provider, overlays.c.provider)
  assert.equal(overlays.s.model, overlays.c.model)
  assert.equal(overlays.c2.provider, overlays.c.provider)
  assert.equal(overlays.c2.model, overlays.c.model)
  assert.equal(overlays.p.provider, overlays.c.provider)
  assert.equal(overlays.p.model, overlays.c.model)
  assert.ok(overlays.s.provider)
  assert.ok(overlays.s.model)

  assert.equal(overlays.c.autoDiscoverVerifyCommands, false)
  assert.equal(overlays.c.persistLiveUsage, true)
  assert.equal(overlays.c.activeStallTimeoutSeconds, 0)
  assert.equal(overlays.c.lazySpawnTimeoutSeconds, 0)

  assert.equal(overlays.c2.fastPath, false)
  assert.equal(overlays.c2.autoDiscoverVerifyCommands, true)
  assert.equal(overlays.c2.persistLiveUsage, true)
  assert.equal(overlays.c2.activeStallTimeoutSeconds, 420)
  assert.equal(overlays.c2.lazySpawnTimeoutSeconds, 60)

  assert.equal(overlays.p.fastPath, true)
  assert.equal(overlays.p.hostVerifyOnReport, true)
  assert.deepEqual(overlays.p.gitVerifyCommands, [])
  assert.equal(overlays.p.autoDiscoverVerifyCommands, true)
  assert.equal(overlays.p.persistLiveUsage, true)
  assert.equal(overlays.p.activeStallTimeoutSeconds, 420)
  assert.equal(overlays.p.lazySpawnTimeoutSeconds, 60)

  // Custom Arm P overlay with fastPath: true, gitVerifyCommands: [], and autoDiscoverVerifyCommands: false -> must fail early
  const tmp = await makeTempDir('swebench-overlay-test-')
  try {
    const badArmP = path.join(tmp, 'bad-arm-p.yml')
    await fs.writeFile(badArmP, `
- id: agent-default-model
  config:
    provider: magpie
    model: mistral/deepseek-v4-1-flash-1017
- id: agent-team-workflow
  config:
    hostVerifyOnReport: true
    fastPath: true
    gitVerifyCommands: []
    autoDiscoverVerifyCommands: false
`, 'utf8')
    await assert.rejects(
      () => validateArmOverlays(['p'], { overlayPaths: { p: badArmP } }),
      /gitVerifyCommands|autoDiscoverVerifyCommands/,
    )
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }

  // Valid custom Arm P overlay with multiline gitVerifyCommands passes validation
  const parsedCustom = parseOverlayYaml(`
- id: agent-default-model
  config:
    provider: magpie
    model: mistral/deepseek-v4-1-flash-1017
- id: agent-team-workflow
  config:
    hostVerifyOnReport: true
    fastPath: true
    autoDiscoverVerifyCommands: false
    persistLiveUsage: true
    activeStallTimeoutSeconds: 420
    lazySpawnTimeoutSeconds: 60
    gitVerifyCommands:
      - pytest -q
`)
  assert.equal(parsedCustom.fastPath, true)
  assert.equal(parsedCustom.autoDiscoverVerifyCommands, false)
  assert.equal(parsedCustom.persistLiveUsage, true)
  assert.equal(parsedCustom.activeStallTimeoutSeconds, 420)
  assert.equal(parsedCustom.lazySpawnTimeoutSeconds, 60)
  assert.deepEqual(parsedCustom.gitVerifyCommands, ['pytest -q'])
})

test('run-eval parseArgs validates --timeout-min and rejects unknown or incomplete flags', () => {
  assert.throws(() => parseRunArgs(['--timeout-min', 'abc']), /Invalid --timeout-min/)
  assert.throws(() => parseRunArgs(['--timeout-min', '0']), /Invalid --timeout-min/)
  assert.throws(() => parseRunArgs(['--timeout-min', '-3']), /Invalid --timeout-min/)
  assert.throws(() => parseRunArgs(['--timeout-min']), /Missing value/)
  assert.throws(() => parseRunArgs(['--bogus-flag']), /Unknown argument/)

  const ok = parseRunArgs(['--arms', 's,c,c+,p', '--timeout-min', '15', '--tier', '2', '--limit', '3'])
  assert.deepEqual(ok.arms, ['s', 'c', 'c2', 'p'])
  assert.equal(ok.timeoutMin, 15)
  assert.equal(ok.tier, 2)
  assert.equal(ok.limit, 3)

  const plusAlias = parseRunArgs(['--arms', 'c-plus'])
  assert.deepEqual(plusAlias.arms, ['c2'])
})

test('summarize.mjs handles partial judge reports without silently dividing by total n and validates CLI args', () => {
  const runs = [
    { instance_id: 'a', arm: 'c', tier: 1, patchEmpty: false, timedOut: false, phase: 'finalized', durationSec: 100, usageCoverageComplete: true, totalTokens: 10000 },
    { instance_id: 'b', arm: 'c', tier: 1, patchEmpty: false, timedOut: false, phase: 'finalized', durationSec: 200, usageCoverageComplete: true, totalTokens: 20000 },
    { instance_id: 'c', arm: 'c', tier: 1, patchEmpty: false, timedOut: false, phase: 'finalized', durationSec: 300, usageCoverageComplete: true, totalTokens: 30000 },
    { instance_id: 'd', arm: 'c', tier: 1, patchEmpty: true, timedOut: true, phase: 'executing', durationSec: 400, usageCoverageComplete: false, totalTokens: null },
  ]

  // Partial judge: only 'a' (resolved) and 'b' (unresolved) graded; 'c' errored; 'd' not submitted
  const partialJudge = parseJudgeReport({
    resolved_ids: ['a'],
    unresolved_ids: ['b'],
    error_ids: ['c'],
    completed_instances: 2,
    total_submitted: 3,
  })
  const partialStats = computeStats(runs, partialJudge)
  assert.equal(partialStats.n, 4)
  assert.equal(partialStats.gradedCount, 2)
  assert.equal(partialStats.resolvedCount, 1)
  assert.equal(partialStats.judgePartial, true)
  assert.equal(partialStats.costPerResolved, null)

  const partialRow = renderArmRow('Arm C (总计)', partialStats)
  assert.match(partialRow, /1\/2 \(50\.0%\) \[partial: 2\/4 graded\]/)
  assert.match(partialRow, /20,000 \(10,000–30,000\) \[3\/4\]/)

  // Full judge on 2 complete runs -> exact denominator & costPerResolved
  const fullRuns = runs.slice(0, 2)
  const fullJudge = parseJudgeReport({
    resolved_ids: ['a'],
    unresolved_ids: ['b'],
    error_ids: [],
  })
  const fullStats = computeStats(fullRuns, fullJudge)
  assert.equal(fullStats.judgePartial, false)
  assert.equal(fullStats.gradedCount, 2)
  assert.equal(fullStats.resolvedCount, 1)
  assert.equal(fullStats.costPerResolved, 30000)
  const fullRow = renderArmRow('Arm C (总计)', fullStats)
  assert.match(fullRow, /\| 1\/2 \(50\.0%\) \|/)
  assert.match(fullRow, /\| 30,000 \|/)

  // Zero graded runs -> no NaN%
  const zeroJudge = parseJudgeReport({ resolved_ids: [], unresolved_ids: [], error_ids: ['a', 'b'] })
  const zeroStats = computeStats(fullRuns, zeroJudge)
  assert.equal(zeroStats.gradedCount, 0)
  assert.equal(zeroStats.judgePartial, true)
  const zeroRow = renderArmRow('Arm C (总计)', zeroStats)
  assert.match(zeroRow, /0\/0 \[partial: 0\/2 graded\]/)
  assert.doesNotMatch(zeroRow, /NaN/)

  // CLI arg validation (dead --subset removed, unknown & missing values rejected)
  assert.throws(() => parseSumArgs(['--subset', 'foo.json']), /Unknown argument/)
  assert.throws(() => parseSumArgs(['--unknown']), /Unknown argument/)
  assert.throws(() => parseSumArgs(['--judge-s']), /Missing value/)
  assert.throws(() => parseSumArgs(['--judge-c', '--out', 'x.md']), /Missing value/)
  assert.throws(() => parseSumArgs(['--judge-c2']), /Missing value/)
  assert.throws(() => parseSumArgs(['--judge-c-plus']), /Missing value/)

  const parsedC2 = parseSumArgs(['--judge-c2', 'j-c2.json'])
  assert.equal(parsedC2.judges.c2, path.resolve('j-c2.json'))
  const parsedCPlus = parseSumArgs(['--judge-c-plus', 'j-cplus.json'])
  assert.equal(parsedCPlus.judges.c2, path.resolve('j-cplus.json'))
})

test('summarize.mjs renders Arm C+ (c2) rows as team arm and loads --judge-c2 / --judge-c-plus', async () => {
  assert.equal(armDisplayLabel('s'), 'Arm S')
  assert.equal(armDisplayLabel('c'), 'Arm C')
  assert.equal(armDisplayLabel('c2'), 'Arm C+')
  assert.equal(armDisplayLabel('p'), 'Arm P')

  const tmp = await makeTempDir('swebench-summarize-c2-')
  try {
    const runDir = path.join(tmp, 'runs', 'c2', 'inst-1')
    await fs.mkdir(runDir, { recursive: true })
    await fs.writeFile(
      path.join(runDir, 'meta.json'),
      JSON.stringify({
        instance_id: 'inst-1',
        arm: 'c2',
        tier: 1,
        patchEmpty: false,
        timedOut: false,
        phase: 'finalized',
        durationSec: 123.4,
        usageCoverageComplete: true,
        totalTokens: 50000,
      }),
      'utf8',
    )
    const judgePath = path.join(tmp, 'judge-c2.json')
    await fs.writeFile(
      judgePath,
      JSON.stringify({ resolved_ids: ['inst-1'], unresolved_ids: [], error_ids: [] }),
      'utf8',
    )

    const sumArgs = parseSumArgs(['--results-dir', tmp, '--judge-c-plus', judgePath])
    const md = await buildSummaryMarkdown(sumArgs)
    assert.match(md, /\| Arm C\+ \(总计\) \| 1 \| 1\/1 \(100\.0%\) \| 1\/1 \(100\.0%\) \| 1\/1 \(100\.0%\) \| 0\/1 \(0\.0%\) \| 123\.4s \(123\.4s–123\.4s\) \| 50,000 \(50,000–50,000\) \[1\/1\] \| 50,000 \|/)
    assert.match(md, /\| Arm C\+ · Tier 1 \| 1 \| 1\/1 \(100\.0%\) \|/)
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})
