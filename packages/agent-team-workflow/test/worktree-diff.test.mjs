/**
 * Focused unit & integration tests for `lib/worktree-diff.js`, its re-exports
 * from `lib/worktree-manager.js`, and `bench/check-architecture.mjs` sibling
 * module info tracking (Track H3).
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import * as WorktreeDiff from '../lib/worktree-diff.js'
import * as WorktreeManager from '../lib/worktree-manager.js'

const PKG_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

function runCmd(file, args, options = {}) {
  return new Promise((resolvePromise) => {
    execFile(
      file,
      args,
      { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', ...options },
      (error, stdout, stderr) => {
        const exitCode = error === null || error === undefined ? 0 : Number.isInteger(error.code) ? error.code : 1
        resolvePromise({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      },
    )
  })
}

async function gitRun(cwd, args) {
  const result = await runCmd('git', args, { cwd })
  assert.equal(result.exitCode, 0, `git ${args.join(' ')} failed: ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}

async function withRepo(fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'atw-wt-diff-')))
  const repo = join(dir, 'repo')
  try {
    await gitRun(dir, ['init', '-q', '-b', 'main', 'repo'])
    await gitRun(repo, ['config', 'user.email', 'wt-diff@example.test'])
    await gitRun(repo, ['config', 'user.name', 'Worktree Diff Test'])
    await gitRun(repo, ['config', 'commit.gpgsign', 'false'])
    await writeFile(join(repo, 'a.txt'), 'line 1\nline 2\n')
    await gitRun(repo, ['add', '.'])
    await gitRun(repo, ['commit', '-q', '-m', 'init'])
    return await fn({ dir, repo })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

test('worktree-manager re-exports extracted worktree-diff helpers verbatim', () => {
  assert.equal(WorktreeManager.autoCommitWorktreeIfSafe, WorktreeDiff.autoCommitWorktreeIfSafe)
  assert.equal(WorktreeManager.createApprovalMergeContext, WorktreeDiff.createApprovalMergeContext)
  assert.equal(WorktreeManager.getWorktreeDiffSummary, WorktreeDiff.getWorktreeDiffSummary)
  assert.equal(WorktreeManager.worktreeHeadReader, WorktreeDiff.worktreeHeadReader)
})

test('formatDiffSummary handles missing patch, uncapped patch, and truncation', () => {
  assert.equal(WorktreeDiff.formatDiffSummary('a.txt | 1 +', null, 10), 'Diff stat:\na.txt | 1 +')
  assert.equal(WorktreeDiff.formatDiffSummary('a.txt | 1 +', '', 10), 'Diff stat:\na.txt | 1 +')

  const short = WorktreeDiff.formatDiffSummary('a.txt | 1 +', '+hello\n-world', 5)
  assert.match(short, /Diff stat:\na\.txt \| 1 \+/)
  assert.match(short, /```diff\n\+hello\n-world\n```/)
  assert.doesNotMatch(short, /more lines truncated/)

  const capped = WorktreeDiff.formatDiffSummary('a.txt | 4 +', 'l1\nl2\nl3\nl4', 2)
  assert.match(capped, /```diff\nl1\nl2\n\.\.\. \(2 more lines truncated\)\n```/)
})

test('getWorktreeDiffSummary supports worktree incremental/full diff and non-worktree fallback', async () => {
  assert.equal(await WorktreeDiff.getWorktreeDiffSummary({ cwd: '' }), null)

  await withRepo(async ({ repo }) => {
    await gitRun(repo, ['checkout', '-q', '-b', 'agentteam/run-1'])
    await gitRun(repo, ['checkout', '-q', '-b', 'agentteam-wt/run-1/W1'])
    await writeFile(join(repo, 'a.txt'), 'line 1\nline 2\nfirst edit\n')
    await gitRun(repo, ['add', 'a.txt'])
    await gitRun(repo, ['commit', '-q', '-m', 'first edit'])
    const firstSha = await gitRun(repo, ['rev-parse', 'HEAD'])

    await writeFile(join(repo, 'a.txt'), 'line 1\nline 2\nfirst edit\nsecond edit\n')
    await gitRun(repo, ['add', 'a.txt'])
    await gitRun(repo, ['commit', '-q', '-m', 'second edit'])

    const state = { settings: { gitEnabled: true }, git: { branch: 'agentteam/run-1' } }
    const item = { git: { worktreeBranch: 'agentteam-wt/run-1/W1' } }

    const full = await WorktreeDiff.getWorktreeDiffSummary({ cwd: repo, state, item, maxLines: 50 })
    assert.ok(full)
    assert.match(full, /\+first edit/)
    assert.match(full, /\+second edit/)

    const incremental = await WorktreeDiff.getWorktreeDiffSummary({
      cwd: repo,
      state,
      item,
      maxLines: 50,
      sinceSha: firstSha,
    })
    assert.ok(incremental)
    assert.doesNotMatch(incremental, /\+first edit/)
    assert.match(incremental, /\+second edit/)

    // Non-worktree fallback: path-scoped diff against HEAD, ignoring flag-like entries
    await writeFile(join(repo, 'a.txt'), 'line 1\nline 2\nfirst edit\nsecond edit\ndirty edit\n')
    const fallback = await WorktreeDiff.getWorktreeDiffSummary({
      cwd: repo,
      state: { settings: { gitEnabled: false } },
      item: { report: { files: ['--stat', 'a.txt'] } },
      maxLines: 50,
    })
    assert.ok(fallback)
    assert.match(fallback, /\+dirty edit/)
  })
})

test('autoCommitWorktreeIfSafe enforces writeScopes and commits in-scope changes', async () => {
  const skipped = await WorktreeDiff.autoCommitWorktreeIfSafe({
    cwd: '/tmp',
    state: { settings: { gitEnabled: false } },
    item: { id: 'W1' },
  })
  assert.deepEqual(skipped, { ok: true, skipped: true })

  await withRepo(async ({ repo }) => {
    await gitRun(repo, ['checkout', '-q', '-b', 'agentteam-wt/run-1/W1'])
    const state = { settings: { gitEnabled: true, autoCommitOnReport: true, gitBaseBranch: 'main' } }
    const clean = await WorktreeDiff.autoCommitWorktreeIfSafe({
      cwd: repo,
      state,
      item: { id: 'W1', writeScopes: ['src/'], git: { worktreePath: repo } },
    })
    assert.deepEqual(clean, { ok: true, clean: true, committed: false, files: [] })

    await writeFile(join(repo, 'outside.txt'), 'nope\n')
    const rejected = await WorktreeDiff.autoCommitWorktreeIfSafe({
      cwd: repo,
      state,
      item: { id: 'W1', writeScopes: ['a.txt'], git: { worktreePath: repo } },
    })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.outOfScope, true)
    assert.deepEqual(rejected.outside, ['outside.txt'])

    await rm(join(repo, 'outside.txt'))
    await writeFile(join(repo, 'a.txt'), 'line 1\nupdated\n')
    const committed = await WorktreeDiff.autoCommitWorktreeIfSafe({
      cwd: repo,
      state,
      item: { id: 'W1', writeScopes: ['a.txt'], git: { worktreePath: repo } },
    })
    assert.equal(committed.ok, true)
    assert.equal(committed.committed, true)
    assert.match(committed.sha, /^[0-9a-f]{7,40}$/)
    assert.deepEqual(committed.files, ['a.txt'])
  })
})

test('createApprovalMergeContext, presyncWorktreeIfNeeded, and worktreeHeadReader work end-to-end', async () => {
  await withRepo(async ({ dir, repo }) => {
    const nonRepo = await WorktreeDiff.createApprovalMergeContext({ cwd: dir, state: {} })
    assert.equal(nonRepo, null)

    await gitRun(repo, ['checkout', '-q', '-b', 'agentteam/run-2'])
    const baseSha = await gitRun(repo, ['rev-parse', 'HEAD'])

    const ctx = await WorktreeDiff.createApprovalMergeContext({
      cwd: repo,
      state: { git: { branch: 'agentteam/run-2' } },
    })
    assert.ok(ctx)
    assert.equal(ctx.branch, 'agentteam/run-2')
    assert.equal(ctx.runHeadSha, baseSha)

    const wtPath = join(dir, 'wt-w1')
    await gitRun(repo, ['worktree', 'add', '-q', '-b', 'agentteam-wt/run-2/W1', wtPath, 'agentteam/run-2'])

    const reader = WorktreeDiff.worktreeHeadReader(repo)
    assert.equal(await reader({ git: { worktreePath: wtPath } }), baseSha)
    assert.equal(await reader({}), baseSha)

    // Matching worktreeBaseSha skips presync cleanly and populates runHeadSha when null
    const probeCtx = { root: ctx.root, branch: ctx.branch, runHeadSha: null }
    const noOp = await WorktreeDiff.presyncWorktreeIfNeeded({
      cwd: repo,
      state: { settings: { autoPresyncWorktree: true }, git: { branch: 'agentteam/run-2' } },
      item: { git: { worktreePath: wtPath, worktreeBaseSha: baseSha } },
      repoContext: probeCtx,
    })
    assert.deepEqual(noOp, { ok: true, presynced: false, presyncSha: null })
    assert.equal(probeCtx.runHeadSha, baseSha)

    // Advance run branch on a disjoint file, then presync merges cleanly
    await writeFile(join(repo, 'other.txt'), 'upstream change\n')
    await gitRun(repo, ['add', 'other.txt'])
    await gitRun(repo, ['commit', '-q', '-m', 'run branch advance'])
    const newRunSha = await gitRun(repo, ['rev-parse', 'HEAD'])

    await writeFile(join(wtPath, 'a.txt'), 'line 1\nline 2\nwt edit\n')
    await gitRun(wtPath, ['add', 'a.txt'])
    await gitRun(wtPath, ['commit', '-q', '-m', 'wt edit'])

    const synced = await WorktreeDiff.presyncWorktreeIfNeeded({
      cwd: repo,
      state: { settings: { autoPresyncWorktree: true }, git: { branch: 'agentteam/run-2' } },
      item: { git: { worktreePath: wtPath, worktreeBaseSha: baseSha } },
      repoContext: { root: ctx.root, branch: ctx.branch, runHeadSha: newRunSha },
    })
    assert.equal(synced.ok, true)
    assert.equal(synced.presynced, true)
    assert.match(synced.presyncSha, /^[0-9a-f]{7,40}$/)

    // Conflicting edit on same line reports conflict cleanly
    await writeFile(join(repo, 'a.txt'), 'conflict from run branch\n')
    await gitRun(repo, ['add', 'a.txt'])
    await gitRun(repo, ['commit', '-q', '-m', 'run conflict'])
    const conflictRunSha = await gitRun(repo, ['rev-parse', 'HEAD'])

    const conflict = await WorktreeDiff.presyncWorktreeIfNeeded({
      cwd: repo,
      state: { settings: { autoPresyncWorktree: true }, git: { branch: 'agentteam/run-2' } },
      item: { git: { worktreePath: wtPath, worktreeBaseSha: baseSha } },
      repoContext: { root: ctx.root, branch: ctx.branch, runHeadSha: conflictRunSha },
    })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.conflict, true)
    assert.deepEqual(conflict.conflictedFiles, ['a.txt'])
  })
})

test('check-architecture.mjs reports dsh-git-graph/lib/*.js as non-failing info lines', async () => {
  const res = await runCmd(process.execPath, ['bench/check-architecture.mjs', '--check'], { cwd: PKG_ROOT })
  assert.equal(res.exitCode, 0, res.stderr || res.stdout)
  assert.match(res.stdout, /^ok\s+graph:lib\/\*\*\/\*\.js\s+\d+ modules, \d+ edges, 0 cycles$/m)
  assert.match(res.stdout, /^info module:packages\/dsh-git-graph\/lib\/git-engine\.js\s+\d+ lines\s+\d+ B$/m)
  assert.match(res.stdout, /^info module:packages\/dsh-git-graph\/lib\/route\.js\s+\d+ lines\s+\d+ B$/m)
})
