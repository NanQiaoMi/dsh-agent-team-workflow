/**
 * Regression tests for Track S2:
 * - `worktreeMergeSha` persistence in `autoMergeApprovedWorktree`
 * - linked-worktree `info/exclude` resolution (`ensureExcludeAgentteam`)
 * - detached HEAD parsing in `gitWorktreeList`
 * - concurrent `verify-cache` read-modify-write locking & `host-verify` `keyCwd` sharing
 * - `exec.js` process-group termination on timeout (SIGTERM + SIGKILL fallback)
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveSettings } from '../lib/config.js'
import { runCommand, TIMEOUT_EXIT } from '../lib/exec.js'
import * as Git from '../lib/git.js'
import { runHostVerifyIfEnabled } from '../lib/host-verify.js'
import { createStore } from '../lib/store.js'
import { readCacheFile, verifyWithCache } from '../lib/verify-cache.js'
import * as W from '../lib/workflow.js'
import { ensureExcludeAgentteam, resolveExcludePath } from '../lib/worktree-git.js'
import { autoMergeApprovedWorktree, provisionWorktrees, runIntegrationVerify } from '../lib/worktree-manager.js'
import { bridgeTeam } from './support/team-bridge.mjs'

function runRaw(file, args, options = {}) {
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
  const result = await runRaw('git', args, { cwd })
  assert.equal(result.exitCode, 0, `git ${args.join(' ')} failed: ${result.stderr || result.stdout}`)
  return result.stdout
}

async function withRepo(fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'atw-s2-hygiene-')))
  const repo = join(dir, 'repo')
  try {
    await gitRun(dir, ['init', '-q', '-b', 'main', 'repo'])
    await gitRun(repo, ['config', 'user.email', 'hygiene-test@example.test'])
    await gitRun(repo, ['config', 'user.name', 'Hygiene Test'])
    await gitRun(repo, ['config', 'commit.gpgsign', 'false'])
    await writeFile(join(repo, 'README.md'), '# hygiene test\n')
    await gitRun(repo, ['add', '.'])
    await gitRun(repo, ['commit', '-q', '-m', 'initial commit'])
    return await fn({ dir, repo })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

function createHarness(cwd) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const members = [
    { name: 'lead', role: 'lead', id: lead.id, status: 'running' },
    { name: 'worker1', role: 'worker', id: 'session-w1', status: 'running' },
  ]
  const agentTeams = {
    tryMembership(agent) {
      const m = members.find((c) => c.id === agent?.id)
      return m ? { root: lead, id: agent.id, name: m.name, role: m.role } : undefined
    },
    membership(agent) {
      const m = agentTeams.tryMembership(agent)
      if (!m) throw new Error('not a member')
      return m
    },
    listMembers: () => members.map((m) => ({ ...m, diagnostics: [] })),
    async sendMessage() {
      return { messageId: 'msg-1' }
    },
  }
  const ctx = bridgeTeam({
    agentTeams,
    agents: { list: () => [lead], get: () => lead },
    workingDirectory: { get: () => cwd },
    logger: { warn: () => {}, debug: () => {} },
  })
  return { ctx, lead }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

async function waitForPidExit(pid, timeoutMs = 1_500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return !isPidAlive(pid)
}

test('autoMergeApprovedWorktree persists item.git.worktreeMergeSha and updates checkpoint keys', async () => {
  await withRepo(async ({ repo }) => {
    const { ctx, lead } = createHarness(repo)
    const settings = resolveSettings({
      gitEnabled: true,
      gitBaseBranch: 'main',
      worktreeIsolation: 'parallel',
      autoWorktree: true,
      autoMergeWorktree: true,
      autoStaff: false,
      artifactsDir: '.agentteam',
    })
    const store = createStore({ ctx, settings })
    const now = '2026-12-08T00:00:00.000Z'
    const state = W.createRun({
      workflowVersion: W.WORKFLOW_VERSION,
      runId: 'run-merge-sha',
      teamId: lead.id,
      objective: 'Persist merge SHA',
      acceptanceCriteria: ['merge SHA persisted'],
      constraints: [],
      settings,
      items: [
        {
          id: 'W1',
          subject: 'Add module',
          owner: 'worker1',
          role: 'implementer',
          writeScopes: ['src/'],
          blockedBy: [],
          definitionOfDone: ['added'],
          needsReview: true,
          reviewers: ['reviewer1'],
          status: W.ITEM_STATUS.PENDING,
          report: null,
          reviews: [],
          reviewSeq: 0,
          createdAt: now,
          updatedAt: now,
        },
      ],
      actor: 'lead',
      now,
    })
    await store.writeState(lead, state)

    const prov = await provisionWorktrees({ cwd: repo, state, agent: lead, store })
    assert.equal(prov.ok, true)
    assert.equal(prov.provisioned.length, 1)

    const wtPath = prov.provisioned[0].absolute
    await mkdir(join(wtPath, 'src'), { recursive: true })
    await writeFile(join(wtPath, 'src', 'feature.js'), 'export const ok = true\n')
    await gitRun(wtPath, ['add', 'src/feature.js'])
    await gitRun(wtPath, ['commit', '-q', '-m', 'implement W1'])

    const approvedState = await store.mutateState(lead, (current) => {
      const target = W.findItem(current, 'W1')
      target.status = W.ITEM_STATUS.APPROVED
      target.approvedAt = now
      return current
    })

    const keyBefore = W.buildExternalCheckpointKey({ scope: 'finalize', wave: 0, items: approvedState.items })
    const merged = await autoMergeApprovedWorktree({
      cwd: repo,
      state: approvedState,
      itemId: 'W1',
      agent: lead,
      store,
    })
    assert.equal(merged.ok, true)
    assert.match(String(merged.headSha ?? ''), /^[0-9a-f]{7,40}$/)

    const persisted = await store.readState(lead)
    const persistedItem = W.findItem(persisted, 'W1')
    assert.equal(persistedItem.git.worktreeMergeSha, merged.headSha)
    assert.ok(persistedItem.git.worktreeMergedAt)

    const runHeadFull = (await gitRun(repo, ['rev-parse', persisted.git.branch])).trim()
    assert.ok(runHeadFull.startsWith(persistedItem.git.worktreeMergeSha), `run HEAD ${runHeadFull} should match persisted merge SHA ${persistedItem.git.worktreeMergeSha}`)

    const keyAfter = W.buildExternalCheckpointKey({ scope: 'finalize', wave: 0, items: persisted.items })
    assert.notEqual(keyAfter, keyBefore, 'external checkpoint key must reflect persisted worktreeMergeSha')
    assert.ok(keyAfter.includes(persistedItem.git.worktreeMergeSha))
  })
})

test('ensureExcludeAgentteam resolves git-common-dir info/exclude in linked worktrees', async () => {
  await withRepo(async ({ dir, repo }) => {
    const linkedWt = join(dir, 'linked-checkout')
    await gitRun(repo, ['worktree', 'add', '-b', 'feat/linked', linkedWt])

    // Confirm `.git` inside the linked worktree is a file, not a directory.
    const dotGitStat = await stat(join(linkedWt, '.git'))
    assert.equal(dotGitStat.isFile(), true)

    const resolved = await resolveExcludePath({ root: linkedWt }, linkedWt)
    assert.equal(resolved, join(repo, '.git', 'info', 'exclude'))

    await ensureExcludeAgentteam({ root: linkedWt }, linkedWt)
    const excludeBody = await readFile(join(repo, '.git', 'info', 'exclude'), 'utf8')
    assert.ok(excludeBody.includes('.agentteam/'), 'linked worktree must update shared info/exclude')

    // Verify git inside the linked worktree ignores `.agentteam/` files.
    await mkdir(join(linkedWt, '.agentteam'), { recursive: true })
    await writeFile(join(linkedWt, '.agentteam', 'probe.json'), '{}\n')
    const porcelain = await gitRun(linkedWt, ['status', '--porcelain'])
    assert.equal(porcelain.trim(), '', 'files under .agentteam/ must be ignored in linked worktree')

    // Standard checkout fast path also resolves directly.
    const standardResolved = await resolveExcludePath({ root: repo }, repo)
    assert.equal(standardResolved, join(repo, '.git', 'info', 'exclude'))
  })
})

test('gitWorktreeList accurately parses detached HEAD worktrees alongside branched entries', async () => {
  await withRepo(async ({ dir, repo }) => {
    const detachedPath = join(dir, 'wt-detached')
    const branchPath = join(dir, 'wt-branch')
    await gitRun(repo, ['worktree', 'add', '--detach', detachedPath, 'HEAD'])
    await gitRun(repo, ['worktree', 'add', '-b', 'feat/listed', branchPath, 'HEAD'])

    const listed = await Git.gitWorktreeList({ cwd: repo })
    assert.equal(listed.ok, true)
    assert.equal(listed.worktrees.length, 3)

    const mainEntry = listed.worktrees.find((w) => w.path === repo)
    const detachedEntry = listed.worktrees.find((w) => w.path === detachedPath)
    const branchEntry = listed.worktrees.find((w) => w.path === branchPath)

    assert.equal(mainEntry?.branch, 'main')
    assert.equal(mainEntry?.detached, false)
    assert.match(String(mainEntry?.head ?? ''), /^[0-9a-f]{40}$/)

    assert.ok(detachedEntry, 'detached worktree must be included in gitWorktreeList')
    assert.equal(detachedEntry.branch, null)
    assert.equal(detachedEntry.detached, true)
    assert.match(String(detachedEntry.head ?? ''), /^[0-9a-f]{40}$/)

    assert.ok(branchEntry, 'branch worktree following a detached entry must parse cleanly')
    assert.equal(branchEntry.branch, 'feat/listed')
    assert.equal(branchEntry.detached, false)
  })
})

test('gitWorktreeList handles locked, prunable, bare, and CRLF porcelain stanzas without field bleed', async () => {
  const porcelain = [
    'worktree /repo/bare.git',
    'bare',
    '',
    'worktree /repo/wt-detached',
    'HEAD 1111111111111111111111111111111111111111',
    'detached',
    'locked maintenance window',
    '',
    'worktree /repo/wt-feature',
    'HEAD 2222222222222222222222222222222222222222',
    'branch refs/heads/feat/clean',
    'prunable gitdir file points to non-existent location',
  ].join('\r\n')

  const exec = async (_file, args) => {
    if (args[0] === 'rev-parse') return { exitCode: 0, stdout: '/repo\n', stderr: '' }
    if (args[0] === 'worktree') return { exitCode: 0, stdout: porcelain, stderr: '' }
    return { exitCode: 1, stdout: '', stderr: 'unexpected' }
  }

  const listed = await Git.gitWorktreeList({ cwd: '/repo', exec })
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.worktrees, [
    { path: '/repo/bare.git', branch: null, head: null, detached: false, bare: true },
    { path: '/repo/wt-detached', branch: null, head: '1111111111111111111111111111111111111111', detached: true, bare: false },
    { path: '/repo/wt-feature', branch: 'feat/clean', head: '2222222222222222222222222222222222222222', detached: false, bare: false },
  ])
})

test('verify-cache preserves all entries under concurrent parallel writes and recovers stale locks', async () => {
  await withRepo(async ({ dir, repo }) => {
    const cacheFile = join(dir, 'teams', 'team-1', 'verify-cache.json')
    const count = 8
    const commands = Array.from({ length: count }, (_, idx) => `printf 'cmd-${idx}\\n'`)

    // Run 8 concurrent verifications sharing one cache file.
    const firstBatch = await Promise.all(
      commands.map((cmd, idx) =>
        verifyWithCache({
          cwd: repo,
          commands: [cmd],
          cacheFile,
          treeSha: `tree-sha-${idx}`,
          allowDirty: true,
        }),
      ),
    )
    assert.ok(firstBatch.every((res) => res.ok === true && res.cacheHits === 0))

    const stored = await readCacheFile(cacheFile)
    assert.equal(Object.keys(stored.entries).length, count, 'all concurrent verify-cache writes must be preserved without clobbering')

    // Re-running all 8 concurrently must hit the cache on every entry.
    const secondBatch = await Promise.all(
      commands.map((cmd, idx) =>
        verifyWithCache({
          cwd: repo,
          commands: [cmd],
          cacheFile,
          treeSha: `tree-sha-${idx}`,
          allowDirty: true,
        }),
      ),
    )
    assert.ok(secondBatch.every((res) => res.ok === true && res.cacheHits === 1))

    // Stale lockfile recovery: an abandoned lock older than STALE_LOCK_MS must not block writes.
    const lockPath = `${cacheFile}.lock`
    await writeFile(lockPath, '999999:0\n', 'utf8')
    const staleDate = new Date(Date.now() - 60_000)
    await utimes(lockPath, staleDate, staleDate)

    const afterStale = await verifyWithCache({
      cwd: repo,
      commands: ['printf "after-stale\\n"'],
      cacheFile,
      treeSha: 'tree-sha-stale-recovery',
      allowDirty: true,
    })
    assert.equal(afterStale.ok, true)
    const repaired = await readCacheFile(cacheFile)
    assert.equal(Object.keys(repaired.entries).length, count + 1, 'stale lock must be evicted so new entries persist')
  })
})

test('runHostVerifyIfEnabled shares keyCwd with main repo root so worktree and integration verify hit cache', async () => {
  await withRepo(async ({ dir, repo }) => {
    const counter = join(dir, 'runs.log')
    const command = `printf x >> ${JSON.stringify(counter)}`
    const cacheFile = join(dir, 'shared-verify-cache.json')
    const wt1 = join(dir, 'wt-1')
    const wt2 = join(dir, 'wt-2')
    await gitRun(repo, ['branch', 'agentteam/run-shared'])
    await gitRun(repo, ['worktree', 'add', '-b', 'wt/item-1', wt1, 'agentteam/run-shared'])
    await gitRun(repo, ['worktree', 'add', '-b', 'wt/item-2', wt2, 'agentteam/run-shared'])

    const settings = resolveSettings({
      hostVerifyOnReport: true,
      gitVerifyCommands: [command],
      integrationVerifyCommands: [command],
      verifyCache: true,
    })
    const snapshot = { settings }
    const now = '2026-12-08T00:00:00.000Z'

    // First verify inside worktree 1 populates cache under shared `keyCwd: repo`.
    const first = await runHostVerifyIfEnabled({
      cwd: repo,
      snapshot,
      item: { id: 'W1', git: { worktreePath: wt1 } },
      settings,
      now,
      toolName: 'team_flow_report',
      cacheFile,
    })
    assert.equal(first.ok, true)
    assert.equal(first.cacheHits, 0)
    assert.equal((await readFile(counter, 'utf8')).length, 1)

    // Second verify inside worktree 2 (identical clean tree SHA) hits cache immediately!
    const second = await runHostVerifyIfEnabled({
      cwd: repo,
      snapshot,
      item: { id: 'W2', git: { worktreePath: wt2 } },
      settings,
      now,
      toolName: 'team_flow_report',
      cacheFile,
    })
    assert.equal(second.ok, true)
    assert.equal(second.cacheHits, 1)
    assert.equal((await readFile(counter, 'utf8')).length, 1)

    // Integration verification on the same run branch tree SHA also hits the shared cache!
    const integration = await runIntegrationVerify({
      cwd: repo,
      state: { runId: 'run-shared', git: { branch: 'agentteam/run-shared' }, settings },
      cacheFile,
      timeoutMs: 30_000,
    })
    assert.equal(integration.ok, true)
    assert.equal(integration.cacheHits, 1)
    assert.equal((await readFile(counter, 'utf8')).length, 1)

    // A commit in worktree 2 changes its tree SHA and cleanly misses the cache.
    await writeFile(join(wt2, 'new-file.txt'), 'change\n')
    await gitRun(wt2, ['add', 'new-file.txt'])
    await gitRun(wt2, ['commit', '-q', '-m', 'change tree'])
    const changed = await runHostVerifyIfEnabled({
      cwd: repo,
      snapshot,
      item: { id: 'W2', git: { worktreePath: wt2 } },
      settings,
      now,
      toolName: 'team_flow_report',
      cacheFile,
    })
    assert.equal(changed.ok, true)
    assert.equal(changed.cacheHits, 0)
    assert.equal((await readFile(counter, 'utf8')).length, 2)
  })
})

test('exec.js kills the entire process group on timeout (SIGTERM and SIGKILL fallback)', { skip: process.platform === 'win32' }, async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'atw-exec-pg-')))
  const pidsToCleanup = []
  try {
    // 1. Standard grandchild (`sleep 30`) terminated by process-group SIGTERM on timeout.
    const pidFile1 = join(dir, 'grandchild1.pid')
    const started1 = Date.now()
    const res1 = await runCommand(
      null,
      '/bin/sh',
      ['-c', 'sleep 30 & pid=$!; printf "%s\\n" "$pid" > "$PID_FILE"; wait'],
      { cwd: dir, env: { ...process.env, PID_FILE: pidFile1 }, timeout: 250 },
    )
    const elapsed1 = Date.now() - started1
    assert.equal(res1.timedOut, true)
    assert.equal(res1.aborted, false)
    assert.equal(res1.exitCode, TIMEOUT_EXIT)
    assert.ok(elapsed1 < 5_000, `timeout should complete promptly (${elapsed1}ms)`)

    const pid1 = Number.parseInt((await readFile(pidFile1, 'utf8')).trim(), 10)
    assert.ok(Number.isInteger(pid1) && pid1 > 0, `expected valid grandchild pid, got ${pid1}`)
    pidsToCleanup.push(pid1)
    assert.equal(await waitForPidExit(pid1), true, `grandchild sleep pid ${pid1} must be terminated on timeout`)

    // 2. SIGTERM-ignoring grandchild terminated by process-group SIGKILL fallback.
    const pidFile2 = join(dir, 'grandchild2.pid')
    const started2 = Date.now()
    const res2 = await runCommand(
      null,
      '/bin/sh',
      ['-c', 'trap "" TERM; (trap "" TERM; exec sleep 30) & pid=$!; printf "%s\\n" "$pid" > "$PID_FILE"; wait'],
      { cwd: dir, env: { ...process.env, PID_FILE: pidFile2 }, timeout: 150, killGraceMs: 250 },
    )
    const elapsed2 = Date.now() - started2
    assert.equal(res2.timedOut, true)
    assert.equal(res2.aborted, false)
    assert.equal(res2.exitCode, TIMEOUT_EXIT)
    assert.ok(elapsed2 < 5_000, `SIGKILL fallback timeout should complete promptly (${elapsed2}ms)`)

    const pid2 = Number.parseInt((await readFile(pidFile2, 'utf8')).trim(), 10)
    assert.ok(Number.isInteger(pid2) && pid2 > 0, `expected valid trapped grandchild pid, got ${pid2}`)
    pidsToCleanup.push(pid2)
    assert.equal(await waitForPidExit(pid2), true, `SIGTERM-ignoring grandchild pid ${pid2} must be killed by SIGKILL fallback`)
  } finally {
    for (const pid of pidsToCleanup) {
      try { process.kill(pid, 'SIGKILL') } catch {}
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})
