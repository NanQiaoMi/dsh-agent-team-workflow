/**
 * PR-3 regressions: approval hot path, batched provisioning, presync
 * short-circuit, state read cache, compact state, and event truncation.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveSettings } from '../lib/config.js'
import { createOrchestrator } from '../lib/orchestrator.js'
import { createStore } from '../lib/store.js'
import { buildTools } from '../lib/tools.js'
import * as W from '../lib/workflow.js'
import { autoMergeApprovedWorktree, createApprovalMergeContext, provisionWorktrees } from '../lib/worktree-manager.js'
import { bridgeTeam } from './support/team-bridge.mjs'

const NOW = '2026-11-29T00:00:00.000Z'

function realExec(file, args, options = {}) {
  return new Promise((resolvePromise) => {
    execFile(
      file,
      args,
      { cwd: options.cwd, timeout: 60_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const exitCode = error === null || error === undefined ? 0 : Number.isInteger(error.code) ? error.code : 1
        resolvePromise({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      },
    )
  })
}

async function gitRun(cwd, args) {
  const result = await realExec('git', args, { cwd })
  assert.equal(result.exitCode, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

async function withRepo(fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'atw-pr3-')))
  const repo = join(dir, 'repo')
  try {
    await mkdir(repo)
    await gitRun(dir, ['init', '-q', '-b', 'main', 'repo'])
    await gitRun(repo, ['config', 'user.email', 'agentteam@example.test'])
    await gitRun(repo, ['config', 'user.name', 'Agent Team'])
    await gitRun(repo, ['config', 'commit.gpgsign', 'false'])
    await writeFile(join(repo, 'README.md'), '# demo\n')
    await writeFile(join(repo, '.gitignore'), '.agentteam/\n')
    await gitRun(repo, ['add', 'README.md', '.gitignore'])
    await gitRun(repo, ['commit', '-q', '-m', 'initial commit'])
    return await fn({ dir, repo })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function createHarness(cwd) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const members = [
    { name: 'lead', role: 'lead', id: lead.id, status: 'running' },
    { name: 'worker1', role: 'worker', id: 'session-w1', status: 'running' },
    { name: 'worker2', role: 'worker', id: 'session-w2', status: 'running' },
    { name: 'reviewer1', role: 'reviewer', id: 'session-r1', status: 'running' },
  ]
  const messages = []
  const tasks = []
  let taskNumber = 0
  const agentTeams = {
    tryMembership(agent) {
      const member = members.find((candidate) => candidate.id === agent.id)
      if (!member) return undefined
      return { root: lead, id: agent.id, name: member.name, role: member.role }
    },
    membership(agent) {
      const result = agentTeams.tryMembership(agent)
      if (!result) throw new Error('not a team member')
      return result
    },
    listMembers() {
      return members.map((member) => ({ ...member, diagnostics: [] }))
    },
    async sendMessage(caller, request) {
      messages.push({ from: caller.id, target: request.target, text: request.content[0]?.text ?? '' })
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
      const task = tasks.find((candidate) => candidate.id === taskId)
      if (!task) throw new Error(`Task ${taskId} not found`)
      return { ...task }
    },
    async updateTask(caller, request) {
      const task = tasks.find((candidate) => candidate.id === request.taskId)
      if (!task) throw new Error(`Task ${request.taskId} not found`)
      task.revision += 1
      if (request.action === 'claim') task.status = 'in_progress'
      if (request.action === 'complete') task.status = 'completed'
      return { ...task }
    },
    listTasks() {
      return tasks.map((task) => ({ ...task }))
    },
  }
  const ctx = {
    agentTeams,
    agents: {
      list: () => [lead, ...members.filter((member) => member.id !== lead.id).map((member) => ({ id: member.id }))],
      get: (id) => (id === lead.id ? lead : { id }),
    },
    workingDirectory: { get: () => cwd },
    logger: { warn: () => {}, debug: () => {} },
  }
  return { ctx: bridgeTeam(ctx), lead, members, messages, tasks }
}

function makeItem(id, owner, overrides = {}) {
  return {
    id,
    subject: `PR-3 item ${id}`,
    owner,
    role: 'implementer',
    writeScopes: [`src/${id}/`],
    blockedBy: [],
    definitionOfDone: [`${id} is done`],
    needsReview: true,
    reviewers: ['reviewer1'],
    evidenceOptional: false,
    status: W.ITEM_STATUS.PENDING,
    taskId: null,
    report: null,
    reviews: [],
    reviewSeq: 0,
    overrideReason: null,
    createdAt: NOW,
    updatedAt: NOW,
    reportedAt: null,
    approvedAt: null,
    approvedBy: null,
    ...overrides,
  }
}

function makeState(runId, settings, items, branch = null) {
  const state = W.createRun({
    workflowVersion: W.WORKFLOW_VERSION,
    runId,
    teamId: 'session-lead',
    objective: 'PR-3 regression',
    acceptanceCriteria: ['checks pass'],
    constraints: [],
    settings,
    items,
    actor: 'test',
    now: NOW,
  })
  if (branch !== null) state.git = { ...(state.git ?? {}), branch, base: 'main', remote: 'origin' }
  return state
}

function instrumentStore(base) {
  const counters = { readState: 0, mutateState: 0, writeState: 0 }
  const wrapped = Object.create(base)
  for (const name of ['readState', 'mutateState', 'writeState']) {
    wrapped[name] = async (...args) => {
      counters[name] += 1
      return base[name](...args)
    }
  }
  return { store: wrapped, counters }
}

async function commitInWorktree(worktree, id) {
  await writeFile(join(worktree, `change-${id}.txt`), `${id}\n`)
  await gitRun(worktree, ['add', '-A'])
  await gitRun(worktree, ['commit', '-q', '-m', `work ${id}`])
}

test('provisionWorktrees batches four worktrees into one state write and records the base SHA', () => {
  return withRepo(async ({ repo }) => {
    const harness = createHarness(repo)
    const settings = resolveSettings({
      gitEnabled: true,
      gitBaseBranch: 'main',
      worktreeIsolation: 'parallel',
      autoWorktree: true,
      worktreeProvisionConcurrency: 2,
      artifactsDir: '.agentteam',
    })
    const base = createStore({ ctx: harness.ctx, settings })
    const items = Array.from({ length: 4 }, (_, index) => makeItem(`B${index + 1}`, `worker${index % 2 + 1}`))
    await base.writeState(harness.lead, makeState('pr3-batch', settings, items, 'agentteam/pr3-batch'))
    await gitRun(repo, ['branch', 'agentteam/pr3-batch'])
    const runSha = (await gitRun(repo, ['rev-parse', 'agentteam/pr3-batch'])).trim()

    const { store, counters } = instrumentStore(base)
    const state = await store.readState(harness.lead)
    const result = await provisionWorktrees({
      cwd: repo,
      state,
      itemIds: items.map((item) => item.id),
      agent: harness.lead,
      store,
    })

    assert.equal(result.ok, true)
    assert.equal(result.provisioned.length, 4, JSON.stringify(result.failures))
    assert.deepEqual(result.failures, [])
    assert.equal(counters.mutateState, 1, 'the whole wave must persist with one mutation')
    const persisted = await base.readState(harness.lead)
    for (const item of persisted.items) {
      assert.equal(item.git?.worktreeBaseSha, runSha)
      assert.ok(item.git?.worktreePath)
    }
  })
})

test('presync is skipped while the run branch has not moved and runs after a prior merge', () => {
  return withRepo(async ({ repo }) => {
    const harness = createHarness(repo)
    const settings = resolveSettings({
      gitEnabled: true,
      gitBaseBranch: 'main',
      worktreeIsolation: 'parallel',
      autoWorktree: true,
      autoPresyncWorktree: true,
      artifactsDir: '.agentteam',
    })
    const base = createStore({ ctx: harness.ctx, settings })
    const items = [makeItem('M1', 'worker1'), makeItem('M2', 'worker2')]
    await base.writeState(harness.lead, makeState('pr3-presync', settings, items, 'agentteam/pr3-presync'))
    await gitRun(repo, ['branch', 'agentteam/pr3-presync'])
    const state = await base.readState(harness.lead)
    const provisioned = await provisionWorktrees({ cwd: repo, state, agent: harness.lead, store: base })
    assert.equal(provisioned.ok, true)
    for (const item of provisioned.provisioned) await commitInWorktree(item.absolute, item.id)
    await base.mutateState(harness.lead, (current) => {
      for (const item of current.items) item.status = W.ITEM_STATUS.APPROVED
      return current
    })

    let current = await base.readState(harness.lead)
    const first = await autoMergeApprovedWorktree({ cwd: repo, state: current, itemId: 'M1', agent: harness.lead, store: base })
    assert.equal(first.ok, true)
    assert.equal(first.presynced, false, 'M1 was cut from the current run head')
    current = await base.readState(harness.lead)
    assert.equal(current.events.some((event) => event.type === 'git/worktree-presynced'), false)

    const second = await autoMergeApprovedWorktree({ cwd: repo, state: current, itemId: 'M2', agent: harness.lead, store: base })
    assert.equal(second.ok, true)
    assert.equal(second.presynced, true, 'M2 must absorb the commit M1 merged into the run branch')
    current = await base.readState(harness.lead)
    assert.equal(current.events.some((event) => event.type === 'git/worktree-presynced'), true)
  })
})

test('approval merge context reuses repo and run-head probes across items', () => {
  return withRepo(async ({ repo }) => {
    const harness = createHarness(repo)
    const settings = resolveSettings({
      gitEnabled: true,
      gitBaseBranch: 'main',
      worktreeIsolation: 'parallel',
      autoWorktree: true,
      autoPresyncWorktree: true,
      artifactsDir: '.agentteam',
    })
    const base = createStore({ ctx: harness.ctx, settings })
    const items = [makeItem('C1', 'worker1'), makeItem('C2', 'worker2')]
    await base.writeState(harness.lead, makeState('pr3-context', settings, items, 'agentteam/pr3-context'))
    await gitRun(repo, ['branch', 'agentteam/pr3-context'])
    const state = await base.readState(harness.lead)
    const provisioned = await provisionWorktrees({ cwd: repo, state, agent: harness.lead, store: base })
    assert.equal(provisioned.ok, true)
    for (const item of provisioned.provisioned) await commitInWorktree(item.absolute, item.id)
    await base.mutateState(harness.lead, (current) => {
      for (const item of current.items) item.status = W.ITEM_STATUS.APPROVED
      return current
    })

    const current = await base.readState(harness.lead)
    const runSha = (await gitRun(repo, ['rev-parse', 'agentteam/pr3-context'])).trim()
    const context = await createApprovalMergeContext({ cwd: repo, state: current })
    assert.equal(context.root, repo)
    assert.equal(context.branch, 'main')
    assert.equal(context.runHeadSha, runSha)

    const first = await autoMergeApprovedWorktree({ cwd: repo, state: current, itemId: 'C1', agent: harness.lead, store: base, repo: context })
    assert.equal(first.ok, true)
    assert.equal(typeof first.headSha, 'string')
    assert.equal(context.branch, 'agentteam/pr3-context')
    assert.equal(context.runHeadSha, first.headSha)

    const afterFirst = await base.readState(harness.lead)
    const second = await autoMergeApprovedWorktree({ cwd: repo, state: afterFirst, itemId: 'C2', agent: harness.lead, store: base, repo: context })
    assert.equal(second.ok, true)
    assert.equal(second.presynced, true)
    assert.equal(context.runHeadSha, second.headSha)
  })
})

test('approval defers downstream provisioning to the orchestrator', () => {
  return withRepo(async ({ repo }) => {
    const harness = createHarness(repo)
    const settings = resolveSettings({
      gitEnabled: true,
      gitBaseBranch: 'main',
      worktreeIsolation: 'serial',
      autoWorktree: true,
      autoOrchestrate: true,
      autoWakeUnblocked: true,
      deferWorktreeProvision: true,
      autoStaff: false,
      artifactsDir: '.agentteam',
    })
    const store = createStore({ ctx: harness.ctx, settings })
    const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: '2.4.0', orchestrator })
    const planTool = tools.find((tool) => tool.name === 'team_flow_plan')
    const reportTool = tools.find((tool) => tool.name === 'team_flow_report')
    const reviewTool = tools.find((tool) => tool.name === 'team_flow_review_submit')
    const gitTool = tools.find((tool) => tool.name === 'team_flow_git')

    await planTool.execute({
      objective: 'Defer provisioning',
      acceptance_criteria: ['T1 merges before T2 is provisioned'],
      items: [
        { id: 'T1', subject: 'First', owner: 'worker1', reviewers: ['reviewer1'], definition_of_done: ['T1 done'], evidence_commands: ['echo 1'] },
        { id: 'T2', subject: 'Second', owner: 'worker2', reviewers: ['reviewer1'], definition_of_done: ['T2 done'], evidence_commands: ['echo 2'] },
      ],
    }, { agent: harness.lead })

    let state = await store.readState(harness.lead)
    const t1 = state.items.find((item) => item.id === 'T1')
    await writeFile(join(t1.git.worktreePath, 'step1.txt'), 'step1\n')
    await gitTool.execute(
      { action: 'commit', item_id: 'T1', files: ['step1.txt'], message: 'feat: step 1' },
      { agent: { id: 'session-w1', session: { id: 'session-w1' } } },
    )
    await reportTool.execute({
      item_id: 'T1',
      summary: 'Done',
      files: ['step1.txt'],
      evidence: [{ command: 'echo 1', exit_code: 0, output: '1' }],
    }, { agent: { id: 'session-w1', session: { id: 'session-w1' } } })
    await reviewTool.execute({
      item_id: 'T1',
      verdict: 'approve',
      summary: 'Approved',
      evidence_checked: ['step1.txt'],
    }, { agent: { id: 'session-r1', session: { id: 'session-r1' } } })

    state = await store.readState(harness.lead)
    const deferred = state.items.find((item) => item.id === 'T2')
    assert.equal(deferred.git?.worktreeBranch, undefined, 'approval must not create downstream worktrees')

    await orchestrator.reconcile(harness.lead, { force: true })
    state = await store.readState(harness.lead)
    const provisioned = state.items.find((item) => item.id === 'T2')
    assert.ok(provisioned.git?.worktreeBranch, 'the orchestrator provisions T2 on dispatch')
  })
})

test('state read cache skips the disk while (mtime, size) is unchanged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atw-pr3-store-'))
  const agent = { id: 'lead', session: { id: 'lead' } }
  const ctx = {
    agentTeams: { tryMembership: () => ({ root: agent }) },
    workingDirectory: { get: () => dir },
  }
  try {
    const settings = resolveSettings({ artifactsDir: '.agentteam', stateReadCache: true })
    const store = createStore({ ctx, settings })
    const state = makeState('pr3-store', settings, [makeItem('S1', 'worker1')])
    await store.writeState(agent, state)
    const path = store.statePath(agent)
    // Pin the stamp to a whole second so utimes can restore it exactly on any
    // filesystem precision, then let the store record that stamp.
    const fixedSeconds = 1_700_000_000
    await utimes(path, fixedSeconds, fixedSeconds)
    await store.readState(agent)
    const before = await stat(path)
    const original = await readFile(path, 'utf8')

    // Same size + mtime but invalid JSON: a cache hit never parses it.
    const poisoned = 'x'.repeat(Buffer.byteLength(original))
    await writeFile(path, poisoned, 'utf8')
    await utimes(path, fixedSeconds, fixedSeconds)
    const afterPoison = await stat(path)
    assert.equal(afterPoison.size, before.size)
    assert.equal(afterPoison.mtimeMs, before.mtimeMs, 'fixture must preserve the recorded stamp')
    const cached = await store.readState(agent)
    assert.equal(cached.runId, 'pr3-store')

    // A changed mtime forces a disk read, which now surfaces the corruption.
    await utimes(path, fixedSeconds + 10, fixedSeconds + 10)
    await assert.rejects(() => store.readState(agent), /not valid JSON/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('state is written as compact JSON and event details are capped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atw-pr3-compact-'))
  const agent = { id: 'lead', session: { id: 'lead' } }
  const ctx = {
    agentTeams: { tryMembership: () => ({ root: agent }) },
    workingDirectory: { get: () => dir },
  }
  try {
    const settings = resolveSettings({ artifactsDir: '.agentteam', eventDetailMaxChars: 120 })
    const store = createStore({ ctx, settings })
    const state = makeState('pr3-compact', settings, [makeItem('C1', 'worker1')])
    W.appendEvent(state, { type: 'test/detail', detail: 'y'.repeat(2000) })
    assert.equal(state.events.at(-1).detail.length, 120)
    for (let index = 0; index < 250; index += 1) W.appendEvent(state, { type: 'test/bulk', detail: String(index) })
    assert.equal(state.events.length, 200)

    await store.writeState(agent, state)
    const raw = await readFile(store.statePath(agent), 'utf8')
    assert.equal(raw.includes('\n  '), false, 'state must not be pretty-printed')
    assert.deepEqual(JSON.parse(raw), state)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
