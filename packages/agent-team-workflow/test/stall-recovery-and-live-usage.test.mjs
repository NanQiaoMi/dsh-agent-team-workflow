/**
 * ADR-054 regressions:
 * 1. Live usage folding on commit + synchronous flush on Lead disposal/teardown
 *    so timed-out or interrupted runs preserve member usage & coverage.
 * 2. Wave-1 multi-item same-owner staffing marks only the actually-delivered
 *    item as notified, leaving secondary Wave-1 items eligible for immediate
 *    orchestrator dispatch once the owner goes idle.
 * 3. Active-member long-running stall detection (`activeStallTimeoutSeconds`)
 *    warns the Lead once when a running member makes no board progress.
 * 4. `agent/status: 'error'` schedules an immediate reconcile pass.
 * 5. `team_flow_staff` clarifies skipped members as already active/running.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import { resolveSettings } from '../lib/config.js'
import { createOrchestrator } from '../lib/orchestrator.js'
import { createStore } from '../lib/store.js'
import { createTimelineRecorder } from '../lib/timeline.js'
import { buildTools } from '../lib/tools.js'
import { bridgeTeam } from './support/team-bridge.mjs'

async function withWorkspace(run) {
  const dir = await mkdtemp(join(tmpdir(), 'atw-adr054-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

function createOrchestratorHarness(cwd) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const members = [{ name: 'lead', role: 'lead', id: lead.id, status: 'running' }]
  const messages = []
  const spawned = []
  const tasks = []
  let taskNumber = 0
  let spawnSeq = 0

  const agentTeams = {
    tryMembership(agent) {
      const member = members.find((candidate) => candidate.id === agent.id)
      if (!member) return undefined
      return { root: lead, id: agent.id, name: member.name, role: member.role }
    },
    membership(agent) {
      const found = agentTeams.tryMembership(agent)
      if (!found) throw new Error('not a team member')
      return found
    },
    listMembers() {
      return members.map((member) => ({ ...member, diagnostics: [] }))
    },
    async sendMessage(caller, request) {
      messages.push({ from: caller.id, target: request.target, text: request.content[0]?.text ?? '' })
      return { messageId: `msg-${messages.length}` }
    },
    async spawnTeammate(caller, request) {
      spawnSeq += 1
      const id = `session-${request.name}-${spawnSeq}`
      const row = { name: request.name, role: 'teammate', id, status: 'running', context: request.context }
      members.push(row)
      spawned.push({ name: request.name, prompt: request.prompt?.[0]?.text ?? '' })
      return { id, name: request.name }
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
      return { ...task }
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
    agents: { list: () => [lead], get: () => undefined },
    workingDirectory: { get: () => cwd },
    logger: { warn: () => {}, debug: () => {}, info: () => {} },
  }
  return { ctx: bridgeTeam(ctx), lead, members, messages, spawned, tasks }
}

function createPluginHarness(cwd, tokenMap) {
  const registeredTools = []
  const handlers = new Map()
  const effects = []
  const liveAgents = []
  const members = []
  const messages = []
  const tasks = []
  let taskNumber = 0
  let spawnSeq = 0

  const makeAgent = (id, name, role) => {
    let selection = { provider: 'deepseek', model: 'deepseek-v4-pro' }
    const agent = {
      id,
      session: { id },
      model: {
        current: () => ({ ...selection }),
        select: (next) => { selection = { ...next } },
      },
      ctx: {
        tools: {
          register(definition) {
            registeredTools.push({ agentId: id, name: definition.name, definition })
            return () => {}
          },
        },
        systemPrompt: {
          getSectionOrder: () => 600,
          getContextOrder: () => 601,
          section: () => () => {},
          context: () => () => {},
        },
        on: () => () => {},
      },
    }
    liveAgents.push(agent)
    members.push({ id, name, role, status: 'running' })
    return agent
  }

  const lead = makeAgent('session-lead', 'lead', 'lead')

  const emit = (event, payload) => {
    for (const fn of handlers.get(event) ?? []) fn(payload)
  }

  const agentTeams = {
    tryMembership(agent) {
      const row = members.find((m) => m.id === agent.id)
      if (!row) return undefined
      return { root: lead, id: agent.id, name: row.name, role: row.role }
    },
    membership(agent) {
      const found = agentTeams.tryMembership(agent)
      if (!found) throw new Error('not a team member')
      return found
    },
    listMembers() {
      return members.map((m) => ({ ...m, diagnostics: [] }))
    },
    async sendMessage(caller, request) {
      messages.push({ from: caller.id, target: request.target, text: request.content[0]?.text ?? '' })
      return { messageId: `msg-${messages.length}` }
    },
    async spawnTeammate(caller, request) {
      spawnSeq += 1
      const id = `session-${request.name}-${spawnSeq}`
      const child = makeAgent(id, request.name, 'teammate')
      emit('agent/created', { agent: child })
      return { id, name: request.name }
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
      return { ...task }
    },
    getTask(caller, taskId) {
      const task = tasks.find((t) => t.id === taskId)
      if (!task) throw new Error(`Task ${taskId} not found`)
      return { ...task }
    },
    async updateTask(caller, request) {
      const task = tasks.find((t) => t.id === request.taskId)
      if (!task) throw new Error(`Task ${request.taskId} not found`)
      task.revision += 1
      if (request.action === 'claim') task.status = 'in_progress'
      if (request.action === 'complete') task.status = 'completed'
      return { ...task }
    },
    listTasks: () => tasks.map((t) => ({ ...t })),
  }

  const rawCtx = {
    agentTeams,
    agents: {
      list: () => [...liveAgents],
      get: (id) => liveAgents.find((a) => a.id === id),
    },
    tools: { guard: () => () => {} },
    workingDirectory: { get: () => cwd, defaultDirectory: cwd },
    logger: { info: () => {}, warn: () => {}, debug: () => {} },
    on(event, fn) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    effect(factory) {
      const disposer = factory()
      if (typeof disposer === 'function') effects.push(disposer)
      return disposer
    },
    inject(deps, callback) {
      if (Array.isArray(deps) && deps.includes('sessionProjections')) {
        const scope = {
          sessionProjections: {
            stateOf(session, key) {
              if (key !== 'tokenUsage') return null
              const entry = tokenMap.get(session?.id)
              return entry ? { totals: { ...entry } } : null
            },
          },
          effect(factory) {
            const disposer = factory()
            if (typeof disposer === 'function') effects.push(disposer)
            return disposer
          },
        }
        callback(scope)
      }
    },
  }

  const ctx = bridgeTeam(rawCtx)
  const toolFor = (agentId, name) => registeredTools.find((t) => t.agentId === agentId && t.name === name)?.definition
  const disposeAll = () => {
    for (const fn of [...effects].reverse()) fn()
    effects.length = 0
  }

  return { ctx, lead, liveAgents, members, messages, emit, toolFor, disposeAll }
}

test('Wave-1 multi-item same-owner staffing marks only the delivered item and dispatches secondary item when idle', async () => {
  await withWorkspace(async (cwd) => {
    const harness = createOrchestratorHarness(cwd)
    const clock = { ms: 1_000_000 }
    const settings = resolveSettings({
      autoStaff: true,
      lazyStaffing: true,
      autoOrchestrate: true,
      autoWakeUnblocked: true,
      watchdogIntervalSeconds: 0,
      stallNudgeDelaySeconds: 45,
      maxStallNudges: 2,
    })
    const timeline = createTimelineRecorder({ now: () => clock.ms })
    const store = createStore({
      ctx: harness.ctx,
      settings,
      decorate: (agent, prev, next) => timeline.apply(store.teamIdOf(agent), prev, next),
    })
    const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings, timeline, now: () => clock.ms })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: '2.0.0', orchestrator, timeline })
    const planTool = tools.find((tool) => tool.name === 'team_flow_plan')

    await planTool.execute({
      objective: 'Multi-item same owner in Wave 1',
      acceptance_criteria: ['Both Wave-1 items owned by core-worker get dispatched'],
      items: [
        {
          id: 'I1',
          subject: 'First core item',
          owner: 'core-worker',
          reviewers: ['verifier'],
          write_scopes: ['a.py'],
          definition_of_done: ['Fix a.py'],
        },
        {
          id: 'I4',
          subject: 'Second core item',
          owner: 'core-worker',
          reviewers: ['verifier'],
          write_scopes: ['b.py'],
          definition_of_done: ['Fix b.py'],
        },
      ],
    }, { agent: harness.lead })
    await orchestrator.whenIdle()

    // core-worker was spawned once with I1's brief, NOT I4's.
    assert.equal(harness.spawned.length, 1)
    assert.equal(harness.spawned[0].name, 'core-worker')
    assert.match(harness.spawned[0].prompt, /I1/)

    // Now core-worker goes idle at the SAME board rev without changing state.
    const workerRow = harness.members.find((m) => m.name === 'core-worker')
    workerRow.status = 'inactive'
    clock.ms += 10_000

    const pass = await orchestrator.reconcile(harness.lead)
    // I4 must be dispatched immediately with [AUTO_DISPATCH] (never falsely treated as already notified).
    assert.ok(pass.actionsTaken.some((a) => a.type === 'wake-worker' && a.target === 'core-worker' && a.itemId === 'I4'))
    assert.ok(harness.messages.some((m) => m.target === 'core-worker' && m.text.includes('[AUTO_DISPATCH]') && m.text.includes('I4')))
    // I1 was already notified at this rev and stall delay (45s) has not elapsed, so no duplicate wake or stall nudge.
    assert.ok(!pass.actionsTaken.some((a) => a.itemId === 'I1' && (a.type === 'wake-worker' || a.type === 'stall-nudge')))
  })
})

test('activeStallTimeoutSeconds warns Lead once when a running worker or reviewer makes no board progress, and 0 disables it', async () => {
  await withWorkspace(async (cwd) => {
    const harness = createOrchestratorHarness(cwd)
    const clock = { ms: 2_000_000 }
    const settings = resolveSettings({
      autoStaff: true,
      lazyStaffing: true,
      autoOrchestrate: true,
      autoWakeUnblocked: true,
      autoWakeReviewers: true,
      watchdogIntervalSeconds: 0,
      activeStallTimeoutSeconds: 300,
      stallNudgeDelaySeconds: 45,
      maxStallNudges: 2,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings, now: () => clock.ms })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: '2.0.0', orchestrator })
    const planTool = tools.find((tool) => tool.name === 'team_flow_plan')

    await planTool.execute({
      objective: 'Active stall detection',
      acceptance_criteria: ['Hung running worker alerts Lead once'],
      items: [{
        id: 'W1',
        subject: 'Potentially slow command',
        owner: 'worker-1',
        reviewers: ['rev-1'],
        write_scopes: ['src/'],
        definition_of_done: ['Complete W1'],
      }],
    }, { agent: harness.lead })
    await orchestrator.whenIdle()

    // First pass sees worker-1 running -> initializes runningSince = 2_000_000.
    let pass = await orchestrator.reconcile(harness.lead, { watchdog: true })
    assert.equal(pass.actionsTaken.filter((a) => a.type === 'active-stall-warning').length, 0)

    // At +299s: still below 300s threshold -> no warning.
    clock.ms += 299_000
    pass = await orchestrator.reconcile(harness.lead, { watchdog: true })
    assert.equal(pass.actionsTaken.filter((a) => a.type === 'active-stall-warning').length, 0)

    // At +301s: threshold crossed -> Lead receives ONE arbitration warning & event is persisted.
    clock.ms += 2_000
    pass = await orchestrator.reconcile(harness.lead, { watchdog: true })
    const warnActions = pass.actionsTaken.filter((a) => a.type === 'active-stall-warning')
    assert.equal(warnActions.length, 1)
    assert.equal(warnActions[0].stalledMember, 'worker-1')
    assert.equal(warnActions[0].itemId, 'W1')
    assert.ok(harness.messages.some((m) => m.target === 'lead' && m.text.includes('LEAD_ARBITRATION_REQUIRED') && m.text.includes('team_flow_stop')))

    const state = await store.readState(harness.lead)
    assert.ok(state.events.some((e) => e.type === 'member/active-stall-warning' && e.detail.includes('worker-1 on W1')))

    // Subsequent pass at +600s: deduplicated (no duplicate alert).
    clock.ms += 300_000
    const beforeLeadMsgs = harness.messages.filter((m) => m.target === 'lead').length
    pass = await orchestrator.reconcile(harness.lead, { watchdog: true })
    assert.equal(pass.actionsTaken.filter((a) => a.type === 'active-stall-warning').length, 0)
    assert.equal(harness.messages.filter((m) => m.target === 'lead').length, beforeLeadMsgs)

    // Reviewer stuck in running on W1 also triggers one active-stall warning.
    const reportTool = tools.find((tool) => tool.name === 'team_flow_report')
    const workerAgent = { id: harness.members.find((m) => m.name === 'worker-1').id }
    await reportTool.execute({
      item_id: 'W1',
      summary: 'Implemented W1',
      files: ['src/a.js'],
      commands: [{ command: 'node -v', exit_code: 0 }],
      evidence: ['ok'],
    }, { agent: workerAgent })
    await orchestrator.whenIdle()
    // Reconcile once so lazy-spawned rev-1 (status: running) starts tracking runningSince.
    await orchestrator.reconcile(harness.lead, { watchdog: true })
    clock.ms += 301_000
    pass = await orchestrator.reconcile(harness.lead, { watchdog: true })
    assert.ok(pass.actionsTaken.some((a) => a.type === 'active-stall-warning' && a.stalledMember === 'rev-1' && a.itemId === 'W1'))
  })

  // Rollback switch: activeStallTimeoutSeconds: 0 disables active-stall alerts completely.
  await withWorkspace(async (cwd) => {
    const harness = createOrchestratorHarness(cwd)
    const clock = { ms: 3_000_000 }
    const settings = resolveSettings({
      autoStaff: true,
      autoOrchestrate: true,
      watchdogIntervalSeconds: 0,
      activeStallTimeoutSeconds: 0,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings, now: () => clock.ms })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: '2.0.0', orchestrator })
    await tools.find((tool) => tool.name === 'team_flow_plan').execute({
      objective: 'Disabled active stall',
      acceptance_criteria: ['No alert when 0'],
      items: [{ id: 'W1', subject: 'Work', owner: 'worker-1', reviewers: ['rev-1'], write_scopes: ['a.js'], definition_of_done: ['Done'] }],
    }, { agent: harness.lead })
    await orchestrator.whenIdle()
    await orchestrator.reconcile(harness.lead, { watchdog: true })
    clock.ms += 1_000_000
    const pass = await orchestrator.reconcile(harness.lead, { watchdog: true })
    assert.equal(pass.actionsTaken.filter((a) => a.type === 'active-stall-warning').length, 0)
  })
})

test('team_flow_staff explains skipped running members in warnings', async () => {
  await withWorkspace(async (cwd) => {
    const harness = createOrchestratorHarness(cwd)
    const settings = resolveSettings({ autoStaff: true, lazyStaffing: true, watchdogIntervalSeconds: 0 })
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: '2.0.0' })

    await tools.find((t) => t.name === 'team_flow_plan').execute({
      objective: 'Staff clarity test',
      acceptance_criteria: ['Skipped active member is explained'],
      items: [{ id: 'W1', subject: 'Work', owner: 'worker-1', reviewers: ['rev-1'], write_scopes: ['a.js'], definition_of_done: ['Done'] }],
    }, { agent: harness.lead })

    const res = await tools.find((t) => t.name === 'team_flow_staff').execute({ items: ['W1'] }, { agent: harness.lead })
    assert.ok(res.staffed.skipped.includes('worker-1'))
    assert.ok(res.warnings.some((w) => w.includes('already active (running): worker-1')))
  })
})

test('persistLiveUsage folds usage on commit and flushes final usage to state.json on Lead disposal / teardown', async () => {
  await withWorkspace(async (cwd) => {
    const tokenMap = new Map()
    tokenMap.set('session-lead', { uncachedInputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 0 })
    const h = createPluginHarness(cwd, tokenMap)
    apply(h.ctx, {
      writeArtifacts: true,
      persistLiveUsage: true,
      autoStaff: true,
      lazyStaffing: true,
      watchdogIntervalSeconds: 0,
    })

    const planTool = h.toolFor('session-lead', 'team_flow_plan')
    assert.ok(planTool, 'team_flow_plan registered on Lead')
    await planTool.execute({
      objective: 'Usage persistence on timeout',
      acceptance_criteria: ['Usage survives SIGTERM before finalize'],
      items: [{
        id: 'I1',
        subject: 'Implement fix',
        owner: 'worker-1',
        reviewers: ['rev-1'],
        write_scopes: ['a.js'],
        definition_of_done: ['Done'],
      }],
    }, { agent: h.lead })

    const statePath = join(cwd, '.agentteam', 'teams', 'session-lead', 'state.json')
    const afterPlan = JSON.parse(await readFile(statePath, 'utf8'))
    assert.equal(afterPlan.phase, 'planned')
    // Commit-time folding already recorded Lead usage during plan commit.
    assert.ok(afterPlan.usage?.members?.lead, 'Lead usage folded on plan commit')
    assert.equal(afterPlan.usage.members.lead.uncachedInputTokens, 1000)
    assert.equal(afterPlan.usage.coverage.complete, false)
    assert.deepEqual(afterPlan.usage.coverage.missing, ['worker-1', 'rev-1'])
    const revAfterPlan = afterPlan.rev

    // Worker runs and accumulates tokens WITHOUT making any board commit (like sympy-13091).
    const workerAgent = h.liveAgents.find((a) => a.id.startsWith('session-worker-1'))
    assert.ok(workerAgent)
    tokenMap.set(workerAgent.id, { uncachedInputTokens: 4000, outputTokens: 800, cacheReadTokens: 20000, cacheWriteTokens: 0 })
    tokenMap.set('session-lead', { uncachedInputTokens: 1500, outputTokens: 300, cacheReadTokens: 6000, cacheWriteTokens: 0 })

    // Simulate SIGTERM graceful disposal: child disposes, then Lead disposes.
    h.emit('agent/disposed', { agent: workerAgent })
    h.emit('agent/disposed', { agent: h.lead })

    const afterDispose = JSON.parse(await readFile(statePath, 'utf8'))
    assert.equal(afterDispose.phase, 'planned', 'disposal flush does not alter run phase')
    assert.equal(afterDispose.rev, revAfterPlan, 'disposal flush does not bump rev')
    assert.equal(afterDispose.usage.members.lead.uncachedInputTokens, 1500)
    assert.equal(afterDispose.usage.members['worker-1'].uncachedInputTokens, 4000)
    assert.equal(afterDispose.usage.totals.outputTokens, 1100)
    // rev-1 was deferred and never spawned -> coverage honestly reports missing: ['rev-1'] (ADR-026).
    assert.equal(afterDispose.usage.coverage.complete, false)
    assert.deepEqual(afterDispose.usage.coverage.missing, ['rev-1'])

    h.disposeAll()
  })

  // Reverse disposal order (Lead disposes before child) + full coverage when all expected members ran.
  await withWorkspace(async (cwd) => {
    const tokenMap = new Map()
    tokenMap.set('session-lead', { uncachedInputTokens: 500, outputTokens: 100, cacheReadTokens: 1000, cacheWriteTokens: 0 })
    const h = createPluginHarness(cwd, tokenMap)
    apply(h.ctx, {
      writeArtifacts: true,
      persistLiveUsage: true,
      autoStaff: true,
      lazyStaffing: true,
      watchdogIntervalSeconds: 0,
    })
    await h.toolFor('session-lead', 'team_flow_plan').execute({
      objective: 'Reverse disposal coverage',
      acceptance_criteria: ['All expected members captured even if Lead disposes first'],
      items: [{ id: 'I1', subject: 'Work', owner: 'worker-1', needs_review: false, reviewers: [], write_scopes: ['a.js'], definition_of_done: ['Done'] }],
    }, { agent: h.lead })
    const workerAgent = h.liveAgents.find((a) => a.id.startsWith('session-worker-1'))
    tokenMap.set(workerAgent.id, { uncachedInputTokens: 2000, outputTokens: 400, cacheReadTokens: 8000, cacheWriteTokens: 0 })

    // Lead disposes FIRST, then worker finishes/disposes with higher final tokens.
    h.emit('agent/disposed', { agent: h.lead })
    tokenMap.set(workerAgent.id, { uncachedInputTokens: 2500, outputTokens: 500, cacheReadTokens: 9000, cacheWriteTokens: 0 })
    h.emit('agent/disposed', { agent: workerAgent })

    const statePath = join(cwd, '.agentteam', 'teams', 'session-lead', 'state.json')
    const afterAll = JSON.parse(await readFile(statePath, 'utf8'))
    assert.equal(afterAll.usage.coverage.complete, true)
    assert.deepEqual(afterAll.usage.coverage.missing, [])
    assert.equal(afterAll.usage.members['worker-1'].uncachedInputTokens, 2500)
    assert.equal(afterAll.usage.totals.uncachedInputTokens, 3000)
    h.disposeAll()
  })

  // Rollback switch: persistLiveUsage: false keeps state.usage absent until gate/finalize.
  await withWorkspace(async (cwd) => {
    const tokenMap = new Map()
    tokenMap.set('session-lead', { uncachedInputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 0 })
    const h = createPluginHarness(cwd, tokenMap)
    apply(h.ctx, {
      writeArtifacts: true,
      persistLiveUsage: false,
      autoStaff: true,
      lazyStaffing: true,
      watchdogIntervalSeconds: 0,
    })

    await h.toolFor('session-lead', 'team_flow_plan').execute({
      objective: 'Live usage disabled',
      acceptance_criteria: ['No live usage written before finalize'],
      items: [{ id: 'I1', subject: 'Work', owner: 'worker-1', reviewers: ['rev-1'], write_scopes: ['a.js'], definition_of_done: ['Done'] }],
    }, { agent: h.lead })

    h.emit('agent/disposed', { agent: h.lead })
    const statePath = join(cwd, '.agentteam', 'teams', 'session-lead', 'state.json')
    const persisted = JSON.parse(await readFile(statePath, 'utf8'))
    assert.equal(persisted.usage, undefined)
    h.disposeAll()
  })
})

test('agent/status error schedules immediate reconcile pass', async () => {
  await withWorkspace(async (cwd) => {
    const tokenMap = new Map()
    const h = createPluginHarness(cwd, tokenMap)
    apply(h.ctx, {
      writeArtifacts: true,
      autoStaff: true,
      lazyStaffing: true,
      autoOrchestrate: true,
      autoWakeUnblocked: true,
      watchdogIntervalSeconds: 0,
    })

    await h.toolFor('session-lead', 'team_flow_plan').execute({
      objective: 'Error status recovery',
      acceptance_criteria: ['Error status triggers reconcile'],
      items: [
        { id: 'I1', subject: 'First', owner: 'worker-1', reviewers: ['rev-1'], write_scopes: ['a.js'], definition_of_done: ['Done'] },
        { id: 'I2', subject: 'Second', owner: 'worker-1', reviewers: ['rev-1'], write_scopes: ['b.js'], definition_of_done: ['Done'] },
      ],
    }, { agent: h.lead })

    const workerAgent = h.liveAgents.find((a) => a.id.startsWith('session-worker-1'))
    const workerRow = h.members.find((m) => m.name === 'worker-1')
    workerRow.status = 'inactive'
    h.emit('agent/status', { agent: workerAgent, status: 'error' })

    // Debounce is 200ms; wait briefly and confirm I2 was dispatched automatically.
    await new Promise((resolve) => setTimeout(resolve, 350))
    assert.ok(h.messages.some((m) => m.target === 'worker-1' && m.text.includes('I2')))
    h.disposeAll()
  })
})
