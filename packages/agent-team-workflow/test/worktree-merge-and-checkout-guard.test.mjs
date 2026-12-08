/**
 * Regression & integration tests for:
 * 1. `gitMerge` squash commit failure preserving both stderr and stdout.
 * 2. `autoMergeApprovedWorktree` empty-diff squash handling with dirty/untracked
 *    main checkout, `runHeadSha` preservation, and `worktreeMergeDirtyRoot` +
 *    `worktreeConflictMessage` guidance.
 * 3. `findMisplacedMainCheckoutFiles` & `team_flow_report` rejection of
 *    misplaced main-checkout edits (plus deviation / files:[] / committed pass-through).
 * 4. `scopeGuardReason` blocking main-checkout writes when all active owned items
 *    have isolated worktrees while preserving mixed-item behavior.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveSettings } from '../lib/config.js'
import * as Git from '../lib/git.js'
import { scopeGuardReason } from '../lib/scope-guard.js'
import { createStore } from '../lib/store.js'
import { buildTools } from '../lib/tools.js'
import * as W from '../lib/workflow.js'
import * as WorktreeDiff from '../lib/worktree-diff.js'
import { worktreeConflictMessage } from '../lib/worktree-gc.js'
import * as WorktreeManager from '../lib/worktree-manager.js'
import { bridgeTeam } from './support/team-bridge.mjs'

function realExec(file, args, options = {}) {
  return new Promise((resolvePromise) => {
    execFile(
      file,
      args,
      { cwd: options.cwd, timeout: options.timeout ?? 60_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const exitCode = error === null || error === undefined ? 0 : Number.isInteger(error.code) ? error.code : 1
        resolvePromise({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      },
    )
  })
}

async function gitRun(cwd, args) {
  const result = await realExec('git', args, { cwd })
  assert.equal(result.exitCode, 0, `git ${args.join(' ')} failed: ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}

async function withRepo(fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'atw-guard-merge-')))
  const repo = join(dir, 'repo')
  try {
    await mkdir(repo)
    await gitRun(dir, ['init', '-q', '-b', 'main', 'repo'])
    await gitRun(repo, ['config', 'user.email', 'agentteam@example.test'])
    await gitRun(repo, ['config', 'user.name', 'Agent Team'])
    await gitRun(repo, ['config', 'commit.gpgsign', 'false'])
    await writeFile(join(repo, 'README.md'), '# demo\n')
    await writeFile(join(repo, 'shared.txt'), 'line 1\nline 2\n')
    await writeFile(join(repo, '.gitignore'), '.dsh-state\n.dsh-artifacts\n.agentteam/\n')
    await gitRun(repo, ['add', '.'])
    await gitRun(repo, ['commit', '-q', '-m', 'initial commit'])
    return await fn({ dir, repo })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

function createHarness(cwd) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const worker1 = { id: 'session-w1', session: { id: 'session-w1' } }
  const worker2 = { id: 'session-w2', session: { id: 'session-w2' } }
  const reviewer1 = { id: 'session-r1', session: { id: 'session-r1' } }
  const members = [
    { name: 'lead', role: 'lead', id: lead.id, status: 'running' },
    { name: 'worker1', role: 'worker', id: worker1.id, status: 'running' },
    { name: 'worker2', role: 'worker', id: worker2.id, status: 'running' },
    { name: 'reviewer1', role: 'reviewer', id: reviewer1.id, status: 'running' },
  ]
  const messages = []
  const tasks = []
  let taskNumber = 0
  const agentTeams = {
    tryMembership(agent) {
      const member = members.find((candidate) => candidate.id === agent?.id)
      return member ? { root: lead, id: agent.id, name: member.name, role: member.role } : undefined
    },
    membership(agent) {
      const res = agentTeams.tryMembership(agent)
      if (!res) throw new Error('not a team member')
      return res
    },
    listMembers() {
      return members.map((m) => ({ ...m, diagnostics: [] }))
    },
    async sendMessage(caller, request) {
      messages.push({ from: caller.id, target: request.target, text: request.content?.[0]?.text ?? '' })
      return { messageId: `msg-${messages.length}` }
    },
    async createTask(caller, request) {
      taskNumber += 1
      const task = {
        id: `task-${taskNumber}`,
        revision: 1,
        subject: request.subject,
        description: request.description,
        status: 'pending',
        blockedBy: [...(request.blockedBy ?? [])],
        writeScopes: [...(request.writeScopes ?? [])],
      }
      tasks.push(task)
      return task
    },
    getTask(caller, taskId) {
      const task = tasks.find((t) => t.id === taskId)
      if (!task) throw new Error(`Task ${taskId} not found`)
      return { ...task }
    },
    async updateTask(caller, request) {
      const task = tasks.find((t) => t.id === request.taskId)
      if (!task) throw new Error(`Task ${request.taskId} not found`)
      if (request.expectedRevision !== undefined && task.revision !== request.expectedRevision) {
        throw new Error('Revision mismatch')
      }
      task.revision += 1
      if (request.action === 'claim') task.status = 'in_progress'
      if (request.action === 'complete') task.status = 'completed'
      return { ...task }
    },
  }
  const ctx = {
    agentTeams,
    agents: { list: () => [lead] },
    workingDirectory: { get: () => cwd },
    artifactsDir: () => join(cwd, '.dsh-artifacts'),
    logger: { warn: () => {}, debug: () => {} },
  }
  return { ctx: bridgeTeam(ctx), lead, worker1, worker2, reviewer1, messages }
}

test('gitMerge squash combines stderr warnings and stdout commit notice when commit exits non-zero', async () => {
  const calls = []
  const fakeExec = async (file, args) => {
    calls.push([file, ...args])
    if (args[0] === 'merge' && args[1] === '--squash') {
      return { exitCode: 0, stdout: 'Already up to date.\n', stderr: '' }
    }
    if (args[0] === 'commit') {
      return {
        exitCode: 1,
        stdout: 'On branch agentteam/run-1\nno changes added to commit (use "git add" and "git commit")\n',
        stderr: 'warning: some git warning',
      }
    }
    if (args[0] === 'rev-parse' || args[0] === 'diff') {
      return { exitCode: 1, stdout: '', stderr: '' }
    }
    if (args[0] === 'status') {
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    return { exitCode: 0, stdout: '', stderr: '' }
  }

  const res = await Git.gitMerge({
    cwd: '/repo',
    root: '/repo',
    currentBranch: 'agentteam/run-1',
    trustBranches: true,
    branch: 'agentteam-wt/run-1/W1',
    into: 'agentteam/run-1',
    method: 'squash',
    exec: fakeExec,
  })
  assert.equal(res.ok, false)
  assert.match(res.error, /warning: some git warning/)
  assert.match(res.error, /no changes added to commit/)
  assert.ok(calls.some((cmd) => cmd[1] === 'commit'))
})

test('autoMergeApprovedWorktree treats empty-diff squash with dirty/untracked main checkout as clean and preserves runHeadSha', async () => {
  await withRepo(async ({ repo }) => {
    const harness = createHarness(repo)
    const settings = resolveSettings({
      gitEnabled: true,
      gitBaseBranch: 'main',
      worktreeIsolation: 'parallel',
      autoWorktree: true,
      autoMergeWorktree: true,
      autoStaff: false,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    const initialState = W.createRun({
      workflowVersion: W.WORKFLOW_VERSION,
      runId: 'run-empty-squash',
      teamId: harness.lead.id,
      objective: 'Empty squash + runHeadSha test',
      acceptanceCriteria: ['Empty squash merges cleanly'],
      constraints: [],
      settings,
      items: [
        { id: 'W1', subject: 'Empty change item', owner: 'worker1', reviewers: ['reviewer1'], writeScopes: ['README.md'], definitionOfDone: ['Done'] },
        { id: 'W2', subject: 'Untracked-only empty item', owner: 'worker1', reviewers: ['reviewer1'], writeScopes: ['shared.txt'], definitionOfDone: ['Done'] },
        { id: 'W3', subject: 'Real change item', owner: 'worker2', reviewers: ['reviewer1'], writeScopes: ['feature.txt'], definitionOfDone: ['Done'] },
      ],
      actor: 'lead',
    })
    await store.writeState(harness.lead, initialState)

    const prov = await WorktreeManager.provisionWorktrees({
      cwd: repo,
      state: await store.readState(harness.lead),
      agent: harness.lead,
      store,
    })
    assert.equal(prov.ok, true)
    assert.equal(prov.provisioned.length, 3)

    let state = await store.readState(harness.lead)
    const w3 = state.items.find((it) => it.id === 'W3')
    await writeFile(join(w3.git.worktreePath, 'feature.txt'), 'real feature\n')
    await gitRun(w3.git.worktreePath, ['add', 'feature.txt'])
    await gitRun(w3.git.worktreePath, ['commit', '-q', '-m', 'feat: W3'])

    await store.mutateState(harness.lead, (current) => {
      for (const it of current.items) it.status = W.ITEM_STATUS.APPROVED
      return current
    })
    state = await store.readState(harness.lead)

    const mergeCtx = await WorktreeManager.createApprovalMergeContext({ cwd: repo, state })
    const initialRunSha = mergeCtx.runHeadSha
    assert.match(initialRunSha, /^[0-9a-f]{40}$/)

    // 1. Dirty tracked + untracked files in main checkout -> "no changes added to commit"
    await writeFile(join(repo, 'README.md'), '# dirty in main checkout\n')
    await writeFile(join(repo, 'untracked-note.txt'), 'untracked\n')

    const res1 = await WorktreeManager.autoMergeApprovedWorktree({
      cwd: repo,
      state,
      itemId: 'W1',
      agent: harness.lead,
      store,
      repo: mergeCtx,
    })
    assert.equal(res1.ok, true)
    assert.equal(res1.headSha, null)
    assert.equal(mergeCtx.runHeadSha, initialRunSha, 'no-op squash must preserve repoContext.runHeadSha')

    // 2. Untracked-only file in main checkout -> "nothing added to commit"
    await gitRun(repo, ['checkout', '--', 'README.md'])
    const res2 = await WorktreeManager.autoMergeApprovedWorktree({
      cwd: repo,
      state,
      itemId: 'W2',
      agent: harness.lead,
      store,
      repo: mergeCtx,
    })
    assert.equal(res2.ok, true)
    assert.equal(res2.headSha, null)
    assert.equal(mergeCtx.runHeadSha, initialRunSha, 'second no-op squash must still preserve runHeadSha')

    // 3. Real item W3 merges with presynced=false (because runHeadSha stayed equal to worktreeBaseSha)
    const res3 = await WorktreeManager.autoMergeApprovedWorktree({
      cwd: repo,
      state,
      itemId: 'W3',
      agent: harness.lead,
      store,
      repo: mergeCtx,
    })
    assert.equal(res3.ok, true)
    assert.equal(res3.presynced, false)
    assert.match(res3.headSha, /^[0-9a-f]{7,40}$/)
    assert.equal(mergeCtx.runHeadSha, res3.headSha)

    const finalState = await store.readState(harness.lead)
    const savedW1 = finalState.items.find((it) => it.id === 'W1')
    const savedW2 = finalState.items.find((it) => it.id === 'W2')
    const savedW3 = finalState.items.find((it) => it.id === 'W3')
    assert.ok(savedW1.git.worktreeMergedAt)
    assert.equal(savedW1.git.worktreeMergeSha, null)
    assert.equal(savedW1.git.worktreeMergeError, null)
    assert.equal(savedW1.git.worktreeMergeDirtyRoot, null)
    assert.ok(savedW2.git.worktreeMergedAt)
    assert.equal(savedW2.git.worktreeMergeSha, null)
    assert.equal(savedW3.git.worktreeMergeSha, res3.headSha)
  })
})

test('autoMergeApprovedWorktree records worktreeMergeDirtyRoot and worktreeConflictMessage guides Lead without worktree_sync', async () => {
  await withRepo(async ({ repo }) => {
    const harness = createHarness(repo)
    const settings = resolveSettings({
      gitEnabled: true,
      gitBaseBranch: 'main',
      worktreeIsolation: 'parallel',
      autoWorktree: true,
      autoMergeWorktree: true,
      autoStaff: false,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    const initialState = W.createRun({
      workflowVersion: W.WORKFLOW_VERSION,
      runId: 'run-dirty-root',
      teamId: harness.lead.id,
      objective: 'Dirty root overwrite test',
      acceptanceCriteria: ['Dirty root reported clearly'],
      constraints: [],
      settings,
      items: [
        { id: 'W1', subject: 'Shared edit item', owner: 'worker1', reviewers: ['reviewer1'], writeScopes: ['shared.txt'], definitionOfDone: ['Done'] },
      ],
      actor: 'lead',
    })
    await store.writeState(harness.lead, initialState)
    await WorktreeManager.provisionWorktrees({
      cwd: repo,
      state: await store.readState(harness.lead),
      agent: harness.lead,
      store,
    })

    let state = await store.readState(harness.lead)
    const w1 = state.items.find((it) => it.id === 'W1')
    await writeFile(join(w1.git.worktreePath, 'shared.txt'), 'line 1\nworktree change\n')
    await gitRun(w1.git.worktreePath, ['add', 'shared.txt'])
    await gitRun(w1.git.worktreePath, ['commit', '-q', '-m', 'feat: shared change'])

    // Dirty the same tracked file in the main checkout so squash-merge refuses to overwrite local changes
    await writeFile(join(repo, 'shared.txt'), 'line 1\nuncommitted main checkout edit\n')

    await store.mutateState(harness.lead, (current) => {
      current.items[0].status = W.ITEM_STATUS.APPROVED
      return current
    })
    state = await store.readState(harness.lead)

    const failed = await WorktreeManager.autoMergeApprovedWorktree({
      cwd: repo,
      state,
      itemId: 'W1',
      agent: harness.lead,
      store,
    })
    assert.equal(failed.ok, false)
    assert.equal(failed.dirtyRoot, true)
    assert.match(failed.error, /local changes to the following files would be overwritten/i)

    const errState = await store.readState(harness.lead)
    const saved = errState.items.find((it) => it.id === 'W1')
    assert.equal(saved.git.worktreeMergeDirtyRoot, true)
    assert.match(saved.git.worktreeMergeError, /local changes to the following files would be overwritten/i)

    const msg = worktreeConflictMessage(saved, errState.git.branch)
    assert.ok(msg.startsWith('[AUTO_DISPATCH]'))
    assert.match(msg, /uncommitted local changes in the main checkout/i)
    assert.match(msg, new RegExp(errState.git.branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.match(msg, /Lead/)
    assert.doesNotMatch(msg, /worktree_sync/)

    // Fallback regex detection when worktreeMergeDirtyRoot is absent
    const fallbackMsg = worktreeConflictMessage(
      { id: 'W9', subject: 'demo', git: { worktreeMergeError: 'error: Please commit your changes or stash them before you switch branches.' } },
      'agentteam/run-x',
    )
    assert.match(fallbackMsg, /uncommitted local changes in the main checkout/i)
    assert.doesNotMatch(fallbackMsg, /worktree_sync/)

    // Ordinary merge conflict still recommends worktree_sync
    const normalMsg = worktreeConflictMessage(
      { id: 'W8', subject: 'demo', git: { worktreeMergeError: 'CONFLICT (content)', worktreeConflictedFiles: ['a.js'] } },
      'agentteam/run-x',
    )
    assert.match(normalMsg, /worktree_sync/)

    // Cleaning the main checkout allows the retry to succeed and clears worktreeMergeDirtyRoot
    await gitRun(repo, ['checkout', '--', 'shared.txt'])
    const recovered = await WorktreeManager.autoMergeApprovedWorktree({
      cwd: repo,
      state: errState,
      itemId: 'W1',
      agent: harness.lead,
      store,
    })
    assert.equal(recovered.ok, true)
    const afterState = await store.readState(harness.lead)
    const afterItem = afterState.items.find((it) => it.id === 'W1')
    assert.equal(afterItem.git.worktreeMergeDirtyRoot, null)
    assert.equal(afterItem.git.worktreeMergeError, null)
  })
})

test('findMisplacedMainCheckoutFiles and team_flow_report guard against main-checkout leakage', async () => {
  assert.equal(WorktreeManager.findMisplacedMainCheckoutFiles, WorktreeDiff.findMisplacedMainCheckoutFiles)
  assert.deepEqual(await WorktreeDiff.findMisplacedMainCheckoutFiles({}), [])
  assert.deepEqual(
    await WorktreeDiff.findMisplacedMainCheckoutFiles({
      cwd: '/tmp/repo',
      item: { git: { worktreePath: '/tmp/repo', worktreeBaseSha: 'abc' } },
      reportedFiles: ['a.js'],
    }),
    [],
  )
  assert.deepEqual(
    await WorktreeDiff.findMisplacedMainCheckoutFiles({
      cwd: '/tmp/repo',
      item: { git: { worktreePath: '/tmp/wt', worktreeBaseSha: 'abc' } },
      reportedFiles: [],
    }),
    [],
  )

  await withRepo(async ({ repo }) => {
    const harness = createHarness(repo)
    const settings = resolveSettings({
      gitEnabled: true,
      gitBaseBranch: 'main',
      worktreeIsolation: 'parallel',
      autoWorktree: true,
      autoMergeWorktree: true,
      autoStaff: false,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: '2.9.0' })
    const planTool = tools.find((t) => t.name === 'team_flow_plan')
    const reportTool = tools.find((t) => t.name === 'team_flow_report')

    await planTool.execute(
      {
        objective: 'Guard misplaced main-checkout edits on report',
        acceptance_criteria: ['Misplaced edits rejected'],
        items: [
          {
            id: 'T1',
            subject: 'Misplaced edit item',
            owner: 'worker1',
            reviewers: ['reviewer1'],
            write_scopes: ['src/t1/'],
            definition_of_done: ['T1 done'],
            evidence_commands: ['echo ok'],
          },
          {
            id: 'T2',
            subject: 'Committed worktree item',
            owner: 'worker2',
            reviewers: ['reviewer1'],
            write_scopes: ['src/t2/'],
            definition_of_done: ['T2 done'],
            evidence_commands: ['echo ok'],
          },
          {
            id: 'T3',
            subject: 'Clean no-op report item',
            owner: 'worker1',
            reviewers: ['reviewer1'],
            write_scopes: ['src/t3/'],
            definition_of_done: ['T3 done'],
            evidence_commands: ['echo ok'],
          },
        ],
      },
      { agent: harness.lead },
    )

    const state = await store.readState(harness.lead)
    const t1 = state.items.find((it) => it.id === 'T1')
    const t2 = state.items.find((it) => it.id === 'T2')

    // Worker1 mistakenly writes inside main checkout instead of T1's isolated worktree
    await mkdir(join(repo, 'src', 't1'), { recursive: true })
    await writeFile(join(repo, 'src', 't1', 'app.js'), 'export const misplaced = true\n')

    // 1. Misplaced edit triggers rejection
    await assert.rejects(
      () =>
        reportTool.execute(
          {
            item_id: 'T1',
            summary: 'Implemented T1',
            files: ['src/t1/app.js'],
            commands: [{ command: 'echo ok', exit_code: 0 }],
            evidence: ['ok'],
          },
          { agent: harness.worker1 },
        ),
      /team_flow_report rejected: item "T1" has an isolated worktree .* edits \(src\/t1\/app\.js\) were modified in the main checkout instead of the item worktree \(worktree branch has 0 commits\)/,
    )

    // 2. Empty reported files (`files: []`) passes through even with main checkout dirty
    const emptyFilesRes = await reportTool.execute(
      {
        item_id: 'T3',
        summary: 'No changes needed',
        files: [],
        commands: [{ command: 'echo ok', exit_code: 0 }],
        evidence: ['ok'],
      },
      { agent: harness.worker1 },
    )
    assert.equal(emptyFilesRes.reported, true)

    // 3. Explicit `deviation` overrides the misplaced-edit rejection
    const deviationRes = await reportTool.execute(
      {
        item_id: 'T1',
        summary: 'Implemented T1 with deviation',
        files: ['src/t1/app.js'],
        commands: [{ command: 'echo ok', exit_code: 0 }],
        evidence: ['ok'],
        deviation: 'Intentionally staged in main checkout for inspection',
      },
      { agent: harness.worker1 },
    )
    assert.equal(deviationRes.reported, true)

    // 4. Normal committed worktree (wtHead !== worktreeBaseSha) passes even while main checkout is dirty
    await mkdir(join(t2.git.worktreePath, 'src', 't2'), { recursive: true })
    await writeFile(join(t2.git.worktreePath, 'src', 't2', 'app.js'), 'export const inWt = true\n')
    await gitRun(t2.git.worktreePath, ['add', 'src/t2/app.js'])
    await gitRun(t2.git.worktreePath, ['commit', '-q', '-m', 'feat: T2'])

    const wtCommittedRes = await reportTool.execute(
      {
        item_id: 'T2',
        summary: 'Implemented T2 in worktree',
        files: ['src/t2/app.js'],
        commands: [{ command: 'echo ok', exit_code: 0 }],
        evidence: ['ok'],
      },
      { agent: harness.worker2 },
    )
    assert.equal(wtCommittedRes.reported, true)
  })
})

test('scopeGuardReason denies main-checkout writes when all active owned items have worktreePath, and preserves mixed-item behavior', () => {
  const lead = { id: 'session-lead' }
  const worker1 = { id: 'session-w1' }
  const wt1 = '/ws/.agentteam/worktrees/run-1/W1'
  const wt2 = '/ws/.agentteam/worktrees/run-1/W2'

  const memberships = new Map([
    [lead.id, { root: lead, id: lead.id, role: 'lead', name: 'lead' }],
    [worker1.id, { root: lead, id: worker1.id, role: 'teammate', name: 'worker1' }],
  ])
  const ctx = bridgeTeam({ agentTeams: { tryMembership: (agent) => memberships.get(agent.id) } })
  const settings = { enforceWriteScopes: true }

  const isolatedState = {
    settings: { enforceWriteScopes: true },
    items: [
      { id: 'W1', owner: 'worker1', status: 'running', writeScopes: ['src/a/'], git: { worktreePath: wt1 } },
      { id: 'W2', owner: 'worker2', status: 'running', writeScopes: ['src/b/'], git: { worktreePath: wt2 } },
    ],
  }
  const isolatedStore = {
    peekCachedState: () => isolatedState,
    cachedState: () => isolatedState,
    workingDir: () => '/ws',
  }

  // Write inside W1's worktree within scope -> allowed
  assert.equal(
    scopeGuardReason({ name: 'write', agent: worker1, arguments: { file_path: `${wt1}/src/a/mod.js` } }, ctx, isolatedStore, settings),
    undefined,
  )
  // Write inside W1's worktree outside scope -> scope error
  assert.match(
    scopeGuardReason({ name: 'write', agent: worker1, arguments: { file_path: `${wt1}/src/other.js` } }, ctx, isolatedStore, settings),
    /outside the declared write scope of W1/,
  )
  // Write to main checkout (even matching writeScopes!) -> blocked as main checkout
  assert.match(
    scopeGuardReason({ name: 'write', agent: worker1, arguments: { file_path: '/ws/src/a/mod.js' } }, ctx, isolatedStore, settings),
    /targets the main checkout instead of W1's isolated worktree/,
  )
  assert.match(
    scopeGuardReason({ name: 'edit', agent: worker1, arguments: { file_path: '/ws/README.md' } }, ctx, isolatedStore, settings),
    /targets the main checkout instead of W1's isolated worktree/,
  )
  // Relative path within worktree scope stays treated as worktree-relative
  assert.equal(
    scopeGuardReason({ name: 'write', agent: worker1, arguments: { file_path: 'src/a/mod.js' } }, ctx, isolatedStore, settings),
    undefined,
  )
  // Write to another item's worktree -> outside declared write scope (never mislabeled as main checkout)
  assert.match(
    scopeGuardReason({ name: 'write', agent: worker1, arguments: { file_path: `${wt2}/src/b/mod.js` } }, ctx, isolatedStore, settings),
    /outside the declared write scope of W1/,
  )
  // Path escaping Team working directory -> escapes error
  assert.match(
    scopeGuardReason({ name: 'write', agent: worker1, arguments: { file_path: '../secret.txt' } }, ctx, isolatedStore, settings),
    /escapes the Team working directory/,
  )

  // Mixed active items (one with worktreePath, one without) -> preserves main-checkout cwd scope check
  const mixedState = {
    settings: { enforceWriteScopes: true },
    items: [
      { id: 'W1', owner: 'worker1', status: 'running', writeScopes: ['src/a/'], git: { worktreePath: wt1 } },
      { id: 'W3', owner: 'worker1', status: 'running', writeScopes: ['src/c/'] },
    ],
  }
  const mixedStore = {
    peekCachedState: () => mixedState,
    cachedState: () => mixedState,
    workingDir: () => '/ws',
  }
  assert.equal(
    scopeGuardReason({ name: 'write', agent: worker1, arguments: { file_path: '/ws/src/c/index.js' } }, ctx, mixedStore, settings),
    undefined,
  )
  assert.match(
    scopeGuardReason({ name: 'write', agent: worker1, arguments: { file_path: '/ws/src/other.js' } }, ctx, mixedStore, settings),
    /outside the declared write scope of W1, W3/,
  )
})
