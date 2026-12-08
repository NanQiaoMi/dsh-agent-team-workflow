import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import {
  parseArgs as parseRunArgs,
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
  assert.equal(summary.itemCount, 2)
  assert.equal(summary.reworkRounds, 3)
  assert.equal(summary.stallNudges, 3)
  assert.equal(summary.modelCalls, 10)
})

test('Arm S uses overlays/arm-s-solo.yml with config parity and Arm P fails early when gitVerifyCommands is empty', async () => {
  const sArgs = dshArgsForArm('s')
  const patchIdx = sArgs.indexOf('--patch')
  assert.notEqual(patchIdx, -1)
  assert.match(sArgs[patchIdx + 1], /overlays\/arm-s-solo\.yml$/)

  const scOverlays = await validateArmOverlays(['s', 'c'])
  assert.equal(scOverlays.s.provider, scOverlays.c.provider)
  assert.equal(scOverlays.s.model, scOverlays.c.model)
  assert.ok(scOverlays.s.provider)
  assert.ok(scOverlays.s.model)

  // Default arm-p-fastpath.yml has fastPath: true with gitVerifyCommands: [] -> must fail early
  await assert.rejects(
    () => validateArmOverlays(['p']),
    /gitVerifyCommands/,
  )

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
    gitVerifyCommands:
      - pytest -q
`)
  assert.equal(parsedCustom.fastPath, true)
  assert.deepEqual(parsedCustom.gitVerifyCommands, ['pytest -q'])
})

test('run-eval parseArgs validates --timeout-min and rejects unknown or incomplete flags', () => {
  assert.throws(() => parseRunArgs(['--timeout-min', 'abc']), /Invalid --timeout-min/)
  assert.throws(() => parseRunArgs(['--timeout-min', '0']), /Invalid --timeout-min/)
  assert.throws(() => parseRunArgs(['--timeout-min', '-3']), /Invalid --timeout-min/)
  assert.throws(() => parseRunArgs(['--timeout-min']), /Missing value/)
  assert.throws(() => parseRunArgs(['--bogus-flag']), /Unknown argument/)

  const ok = parseRunArgs(['--arms', 's,c', '--timeout-min', '15', '--tier', '2', '--limit', '3'])
  assert.deepEqual(ok.arms, ['s', 'c'])
  assert.equal(ok.timeoutMin, 15)
  assert.equal(ok.tier, 2)
  assert.equal(ok.limit, 3)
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
})
