/**
 * PR-4 regressions: the watchdog schedules the next tick at the earliest
 * pending stall deadline instead of waiting through the full idle backoff.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveSettings } from '../lib/config.js'
import { createOrchestrator } from '../lib/orchestrator.js'
import { createStore } from '../lib/store.js'
import { buildTools } from '../lib/tools.js'
import { computeWatchdogDelayMs, WATCHDOG_MIN_DELAY_MS } from '../lib/watchdog-scheduler.js'
import { bridgeTeam } from './support/team-bridge.mjs'

function createHarness(cwd) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const members = [{ name: 'lead', role: 'lead', id: lead.id, status: 'running' }]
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
    agents: { list: () => [lead] },
    workingDirectory: { get: () => cwd },
    logger: { warn: () => {}, debug: () => {} },
  }
  return { ctx: bridgeTeam(ctx), lead, members, messages, tasks }
}

async function withWorkspace(run) {
  const dir = await mkdtemp(join(tmpdir(), 'atw-watchdog-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function planOneItem(harness, settings, clock) {
  const store = createStore({ ctx: harness.ctx, settings })
  const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings, now: () => clock.ms })
  const tools = buildTools({ ctx: harness.ctx, settings, store, version: '2.4.0', orchestrator })
  const planTool = tools.find((tool) => tool.name === 'team_flow_plan')
  await planTool.execute({
    objective: 'Watchdog deadline',
    acceptance_criteria: ['A stalled member is nudged on time'],
    items: [{
      id: 'W1',
      subject: 'Implement watchdog',
      owner: 'worker-1',
      reviewers: ['rev-1'],
      write_scopes: ['src/'],
      definition_of_done: ['Watchdog schedules the deadline'],
    }],
  }, { agent: harness.lead })
  await orchestrator.whenIdle()
  return { store, orchestrator }
}

test('watchdog delay stays adaptive without a pending stall', () => {
  const nowMs = 5_000_000
  assert.equal(computeWatchdogDelayMs({ baseSec: 30, maxSec: 180, idleStreak: 0, nowMs }), 30_000)
  assert.equal(computeWatchdogDelayMs({ baseSec: 30, maxSec: 180, idleStreak: 1, nowMs }), 60_000)
  assert.equal(computeWatchdogDelayMs({ baseSec: 30, maxSec: 180, idleStreak: 2, nowMs }), 120_000)
  assert.equal(computeWatchdogDelayMs({ baseSec: 30, maxSec: 180, idleStreak: 3, nowMs }), 180_000)
  assert.equal(computeWatchdogDelayMs({ baseSec: 30, maxSec: 180, idleStreak: 9, nowMs }), 180_000)
  // An escalated stall is already with the Lead and must not hold the tick back.
  const escalated = [{ lastSentAt: nowMs, delayMs: 45_000, escalated: true }]
  assert.equal(computeWatchdogDelayMs({ baseSec: 30, maxSec: 180, idleStreak: 3, stallEntries: escalated, nowMs }), 180_000)
  // A deadline in the past wakes immediately, with a small floor against spinning.
  const overdue = [{ lastSentAt: nowMs - 60_000, delayMs: 45_000 }]
  assert.equal(computeWatchdogDelayMs({ baseSec: 30, maxSec: 180, idleStreak: 3, stallEntries: overdue, nowMs }), WATCHDOG_MIN_DELAY_MS)
})

test('pending stall deadline caps the idle backoff and clears after progress', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    harness.members.push(
      { name: 'worker-1', role: 'teammate', id: 'session-w1', status: 'inactive' },
      { name: 'rev-1', role: 'teammate', id: 'session-rev', status: 'inactive' },
    )
    const clock = { ms: 1_000_000 }
    const settings = resolveSettings({
      autoOrchestrate: true,
      autoStaff: false,
      watchdogIntervalSeconds: 60,
      watchdogMaxIntervalSeconds: 180,
      stallNudgeDelaySeconds: 45,
    })
    const { store, orchestrator } = await planOneItem(harness, settings, clock)

    assert.equal(orchestrator.nextWatchdogDelayMs(), 45_000, 'base interval 60s must be capped by the 45s nudge deadline')
    assert.equal(harness.messages.filter((message) => message.target === 'worker-1').length, 1)

    clock.ms += 30_000
    assert.equal(orchestrator.nextWatchdogDelayMs(), 15_000, 'the watchdog must wake when the deadline is 15s away')

    clock.ms += 20_000
    assert.equal(orchestrator.nextWatchdogDelayMs(), WATCHDOG_MIN_DELAY_MS, 'an overdue stall wakes immediately')

    // Once the item leaves the stall (here: approved), the deadline no longer
    // holds the watchdog and the normal interval returns.
    await store.mutateState(harness.lead, (state) => {
      state.items[0].status = 'approved'
      return state
    })
    await orchestrator.reconcile(harness.lead)
    assert.equal(orchestrator.nextWatchdogDelayMs(), 60_000)
  })
})

test('run-level stallNudgeDelaySeconds moves the scheduled deadline', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    harness.members.push(
      { name: 'worker-1', role: 'teammate', id: 'session-w1', status: 'inactive' },
      { name: 'rev-1', role: 'teammate', id: 'session-rev', status: 'inactive' },
    )
    const clock = { ms: 2_000_000 }
    const settings = resolveSettings({
      autoOrchestrate: true,
      autoStaff: false,
      watchdogIntervalSeconds: 60,
      watchdogMaxIntervalSeconds: 180,
      stallNudgeDelaySeconds: 45,
    })
    const { store, orchestrator } = await planOneItem(harness, settings, clock)
    assert.equal(orchestrator.nextWatchdogDelayMs(), 45_000)

    await store.mutateState(harness.lead, (state) => {
      state.settings = { ...(state.settings ?? {}), stallNudgeDelaySeconds: 10 }
      return state
    })
    await orchestrator.reconcile(harness.lead)
    assert.equal(orchestrator.nextWatchdogDelayMs(), 10_000, 'the run override must feed the next tick')
  })
})
