/**
 * Wave 6 Track 6B:
 * 1. `autoDiscoverIntegrationVerify` reversible switch (`false` default),
 *    `runIntegrationVerify` reuse of frozen `gitVerifyCommands` + fallback to
 *    `discoverVerifyCommands(cwd)` + `verifySource` in `toIntegrationGateRecord`
 *    and `buildSwitchEffects`.
 * 2. Read-only `inspectOrphanedWorktrees` diagnostic helper in `lib/worktree-gc.js`
 *    (re-exported from `lib/worktree-manager.js`).
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { DEFAULT_SETTINGS, resolveSettings, runSettings } from '../lib/config.js'
import { VERIFY_COMMAND_SOURCES, buildSwitchEffects } from '../lib/dashboard/switches.js'
import { runIntegrationVerify, toIntegrationGateRecord } from '../lib/integration-gate.js'
import { inspectOrphanedWorktrees } from '../lib/worktree-gc.js'
import { inspectOrphanedWorktrees as inspectOrphanedWorktreesFromManager } from '../lib/worktree-manager.js'

const execFileAsync = promisify(execFile)

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function writeFixture(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, content, 'utf8')
  }
}

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' })
  return stdout.trim()
}

async function initGitRepo(dir) {
  await git(dir, ['init', '-b', 'main'])
  await git(dir, ['config', 'user.email', 'test@example.com'])
  await git(dir, ['config', 'user.name', 'Test User'])
  await writeFixture(dir, { 'src/app.py': 'def f():\n    return 1\n' })
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-m', 'init'])
  return git(dir, ['rev-parse', 'HEAD'])
}

test('autoDiscoverIntegrationVerify defaults to false, resolves via readBool, and freezes into runSettings', () => {
  assert.equal(DEFAULT_SETTINGS.autoDiscoverIntegrationVerify, false)
  assert.equal(resolveSettings({}).autoDiscoverIntegrationVerify, false)
  assert.equal(resolveSettings({ autoDiscoverIntegrationVerify: true }).autoDiscoverIntegrationVerify, true)
  assert.equal(resolveSettings({ autoDiscoverIntegrationVerify: 'yes' }).autoDiscoverIntegrationVerify, false)
  assert.equal(runSettings(resolveSettings({})).autoDiscoverIntegrationVerify, false)
  assert.equal(runSettings(resolveSettings({ autoDiscoverIntegrationVerify: true })).autoDiscoverIntegrationVerify, true)
})

test('runIntegrationVerify stays skipped when autoDiscoverIntegrationVerify is false even with gitVerifyCommands or pytest fixture', async () => {
  await withTempDir('atw-6b-off-', async (dir) => {
    await writeFixture(dir, {
      'pytest.ini': '[pytest]\n',
      'tests/test_ok.py': 'def test_ok(): assert True\n',
    })
    const result = await runIntegrationVerify({
      cwd: dir,
      state: {
        runId: 'run-off',
        settings: {
          integrationVerifyCommands: [],
          gitVerifyCommands: ['node -e "process.exit(0)"'],
          autoDiscoverIntegrationVerify: false,
        },
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.skipped, true)
    assert.equal(result.verifySource, 'none')
    assert.deepEqual(result.results, [])
  })
})

test('runIntegrationVerify honors explicit integrationVerifyCommands as configured', async () => {
  await withTempDir('atw-6b-configured-', async (dir) => {
    const result = await runIntegrationVerify({
      cwd: dir,
      state: {
        runId: 'run-cfg',
        settings: {
          integrationVerifyCommands: ['node -e "process.exit(0)"'],
          gitVerifyCommands: ['node -e "process.exit(1)"'],
          autoDiscoverIntegrationVerify: true,
        },
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.skipped, false)
    assert.equal(result.verifySource, 'configured')
    assert.equal(result.results.length, 1)
    assert.equal(result.results[0].exitCode, 0)

    const record = toIntegrationGateRecord(result)
    assert.equal(record.pass, true)
    assert.equal(record.verifySource, 'configured')

    // Backward compatibility: legacy integration objects without verifySource omit the key.
    const legacyRecord = toIntegrationGateRecord({ ok: true, results: [] })
    assert.equal('verifySource' in legacyRecord, false)
  })
})

test('runIntegrationVerify with autoDiscoverIntegrationVerify: true reuses frozen gitVerifyCommands without scanning', async () => {
  await withTempDir('atw-6b-reuse-', async (dir) => {
    // Unknown repo with no config files — only frozen gitVerifyCommands can satisfy this.
    let probeCalled = false
    const result = await runIntegrationVerify({
      cwd: dir,
      state: {
        runId: 'run-reuse',
        settings: {
          integrationVerifyCommands: [],
          gitVerifyCommands: ['node -e "process.exit(0)"'],
          autoDiscoverIntegrationVerify: true,
        },
      },
      probeExecutable: () => {
        probeCalled = true
        return true
      },
    })
    assert.equal(probeCalled, false, 'must reuse frozen gitVerifyCommands without filesystem discovery')
    assert.equal(result.ok, true)
    assert.equal(result.skipped, false)
    assert.equal(result.verifySource, 'auto-discovered')
    assert.equal(result.results.length, 1)
    assert.equal(result.results[0].exitCode, 0)
    assert.equal(toIntegrationGateRecord(result).verifySource, 'auto-discovered')
  })
})

test('runIntegrationVerify with autoDiscoverIntegrationVerify: true falls back to discoverVerifyCommands and stays fail-closed on unknown repos', async () => {
  await withTempDir('atw-6b-discover-', async (dir) => {
    const repoDir = join(dir, 'repo')
    const binDir = join(dir, 'bin')
    await writeFixture(repoDir, {
      'pytest.ini': '[pytest]\n',
      'tests/test_sample.py': 'def test_ok(): assert True\n',
    })
    await mkdir(binDir, { recursive: true })
    const fakePytest = join(binDir, 'pytest')
    await writeFile(fakePytest, '#!/bin/sh\necho "1 passed"\nexit 0\n', 'utf8')
    await chmod(fakePytest, 0o755)

    const savedPath = process.env.PATH
    process.env.PATH = `${binDir}${delimiter}${savedPath ?? ''}`
    try {
      const result = await runIntegrationVerify({
        cwd: repoDir,
        state: {
          runId: 'run-py',
          settings: {
            integrationVerifyCommands: [],
            gitVerifyCommands: [],
            autoDiscoverIntegrationVerify: true,
          },
        },
      })
      assert.equal(result.ok, true)
      assert.equal(result.skipped, false)
      assert.equal(result.verifySource, 'auto-discovered')
      assert.equal(result.results[0].command, 'pytest')
      assert.equal(result.results[0].exitCode, 0)
    } finally {
      process.env.PATH = savedPath
    }
  })

  await withTempDir('atw-6b-unknown-', async (dir) => {
    await writeFixture(dir, { Makefile: 'test:\n\techo never-run\n' })
    const result = await runIntegrationVerify({
      cwd: dir,
      state: {
        runId: 'run-unknown',
        settings: {
          integrationVerifyCommands: [],
          gitVerifyCommands: [],
          autoDiscoverIntegrationVerify: true,
        },
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.skipped, true)
    assert.equal(result.verifySource, 'none')
    assert.deepEqual(result.results, [])
  })
})

test('buildSwitchEffects surfaces integrationVerifySource cleanly across all states', () => {
  const cases = [
    [
      { runId: 'r1', settings: { integrationVerifyCommands: ['pytest'] }, items: [] },
      'configured',
    ],
    [
      { runId: 'r2', settings: { integrationVerifyCommands: [], autoDiscoverIntegrationVerify: false }, items: [] },
      'none',
    ],
    [
      { runId: 'r3', settings: { integrationVerifyCommands: [] }, items: [] },
      'none',
    ],
    [
      {
        runId: 'r4',
        settings: { integrationVerifyCommands: [], autoDiscoverIntegrationVerify: true, gitVerifyCommands: ['pytest'] },
        items: [],
      },
      'auto-discovered',
    ],
    [
      {
        runId: 'r5',
        settings: { integrationVerifyCommands: [], autoDiscoverIntegrationVerify: true, gitVerifyCommands: [] },
        items: [],
      },
      'unknown',
    ],
    [
      {
        runId: 'r6',
        settings: { integrationVerifyCommands: [], autoDiscoverIntegrationVerify: true, gitVerifyCommands: [] },
        integrationGate: { pass: true, verifySource: 'auto-discovered' },
        items: [],
      },
      'auto-discovered',
    ],
    [
      { runId: 'r7', settings: undefined, items: [] },
      'unknown',
    ],
  ]

  for (const [state, expected] of cases) {
    const fx = buildSwitchEffects(state)
    assert.equal(VERIFY_COMMAND_SOURCES.includes(fx.integrationVerifySource), true)
    assert.equal(fx.integrationVerifySource, expected, `unexpected integrationVerifySource for ${state.runId}`)
  }
})

test('inspectOrphanedWorktrees detects dirty uncommitted edits, committed unmerged HEAD movement, skips merged items, and degrades cleanly', async () => {
  assert.equal(inspectOrphanedWorktrees, inspectOrphanedWorktreesFromManager)

  await withTempDir('atw-6b-orphans-', async (dir) => {
    const repo = join(dir, 'repo')
    await mkdir(repo, { recursive: true })
    const baseSha = await initGitRepo(repo)

    const wtDirty = join(repo, '.agentteam/worktrees/run-1/W1')
    const wtCommitted = join(repo, '.agentteam/worktrees/run-1/W2')
    const wtMerged = join(repo, '.agentteam/worktrees/run-1/W3')
    const wtMissing = join(repo, '.agentteam/worktrees/run-1/W4')
    const wtNotGit = join(dir, 'plain-dir')

    await git(repo, ['worktree', 'add', '-b', 'agentteam-wt/run-1/W1', wtDirty, 'main'])
    await git(repo, ['worktree', 'add', '-b', 'agentteam-wt/run-1/W2', wtCommitted, 'main'])
    await git(repo, ['worktree', 'add', '-b', 'agentteam-wt/run-1/W3', wtMerged, 'main'])
    await mkdir(wtNotGit, { recursive: true })

    // W1: dirty uncommitted fix (like mwaskom__seaborn-3187)
    await writeFixture(wtDirty, {
      'src/app.py': 'def f():\n    return 2\n',
      'tests/test_fix.py': 'def test_fix(): assert True\n',
    })

    // W2: committed on worktree branch, not yet merged
    await writeFixture(wtCommitted, { 'src/app.py': 'def f():\n    return 3\n' })
    await git(wtCommitted, ['add', 'src/app.py'])
    await git(wtCommitted, ['commit', '-m', 'fix in W2'])
    const w2HeadSha = await git(wtCommitted, ['rev-parse', 'HEAD'])

    const state = {
      runId: 'run-1',
      items: [
        {
          id: 'W1',
          owner: 'worker-a',
          status: 'in_progress',
          git: { worktreePath: wtDirty, worktreeBaseSha: baseSha },
        },
        {
          id: 'W2',
          owner: 'worker-b',
          status: 'approved',
          git: { worktreePath: wtCommitted, worktreeBaseSha: baseSha },
        },
        {
          id: 'W3',
          owner: 'worker-c',
          status: 'approved',
          git: { worktreePath: wtMerged, worktreeBaseSha: baseSha, worktreeMergedAt: '2026-12-08T00:00:00.000Z' },
        },
        {
          id: 'W4',
          owner: 'worker-d',
          status: 'in_progress',
          git: { worktreePath: wtMissing, worktreeBaseSha: baseSha },
        },
        {
          id: 'W5',
          owner: 'worker-e',
          status: 'in_progress',
          git: { worktreePath: wtNotGit, worktreeBaseSha: baseSha },
        },
        {
          id: 'W6',
          owner: 'worker-f',
          status: 'pending',
          git: {},
        },
      ],
    }

    const beforeSnapshot = JSON.stringify(state)
    const report = await inspectOrphanedWorktrees({ cwd: repo, state })

    assert.equal(report.ok, true)
    assert.equal(JSON.stringify(state), beforeSnapshot, 'must not mutate state')
    assert.deepEqual(
      report.orphans.map((entry) => entry.itemId),
      ['W1', 'W2', 'W4', 'W5'],
      'must skip merged W3 and worktree-less W6',
    )

    const [w1, w2, w4, w5] = report.orphans
    assert.deepEqual(w1, {
      itemId: 'W1',
      owner: 'worker-a',
      status: 'in_progress',
      worktreePath: wtDirty,
      exists: true,
      dirtyFiles: ['src/app.py', 'tests/test_fix.py'],
      headMoved: false,
      headSha: baseSha,
      baseSha,
    })
    assert.deepEqual(w2, {
      itemId: 'W2',
      owner: 'worker-b',
      status: 'approved',
      worktreePath: wtCommitted,
      exists: true,
      dirtyFiles: [],
      headMoved: true,
      headSha: w2HeadSha,
      baseSha,
    })
    assert.deepEqual(w4, {
      itemId: 'W4',
      owner: 'worker-d',
      status: 'in_progress',
      worktreePath: wtMissing,
      exists: false,
      dirtyFiles: [],
      headMoved: false,
      headSha: null,
      baseSha,
    })
    assert.deepEqual(w5, {
      itemId: 'W5',
      owner: 'worker-e',
      status: 'in_progress',
      worktreePath: wtNotGit,
      exists: true,
      dirtyFiles: [],
      headMoved: false,
      headSha: null,
      baseSha,
    })

    // Strictly read-only: dirty edits in W1 remain untouched.
    assert.equal((await git(wtDirty, ['status', '--porcelain'])).length > 0, true)
    assert.equal(await git(wtDirty, ['rev-parse', 'HEAD']), baseSha)

    // Fail-open on empty / null state.
    assert.deepEqual(await inspectOrphanedWorktrees({ cwd: repo, state: null }), { ok: true, orphans: [] })
  })
})
