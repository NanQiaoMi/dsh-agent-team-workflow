/**
 * PR-6: no-op wakeup suppression and opt-in terminal turns.
 *
 * Pins the two deterministic behaviors: an approval never wakes an idle owner
 * who has nothing left to do, and `autoConcludeTerminalTools` marks the turn
 * terminal exactly on the success paths. `concludeTurn` itself is a Host API
 * (Probe-5, host-side pass); these tests use a spy, they do not claim a live
 * round saving.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { actionableWorkFor } from '../lib/actionable.js'
import { resolveSettings } from '../lib/config.js'
import { createStore } from '../lib/store.js'
import { buildTools } from '../lib/tools.js'
import * as W from '../lib/workflow.js'
import { bridgeTeam } from './support/team-bridge.mjs'

function createHarness(cwd) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const members = [
    { name: 'lead', role: 'lead', id: lead.id, status: 'running' },
    { name: 'impl', role: 'teammate', id: 'session-impl', status: 'inactive' },
    { name: 'rev', role: 'teammate', id: 'session-rev', status: 'inactive' },
  ]
  const messages = []
  let taskNumber = 0
  const tasks = []
  const agentTeams = {
    tryMembership(agent) {
      const found = members.find((candidate) => candidate.id === agent.id)
      return found ? { root: lead, id: agent.id, name: found.name, role: found.role } : undefined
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
      messages.push({ from: caller.id, target: request.target, text: request.content?.[0]?.text ?? '' })
      return { messageId: `msg-${messages.length}` }
    },
    async createTask(caller, request) {
      taskNumber += 1
      const task = { id: `task-${taskNumber}`, revision: 1, subject: request.subject, status: 'pending', blockedBy: [...(request.blockedBy ?? [])] }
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
    logger: { warn() {}, info() {}, debug() {} },
  }
  return { lead, members, messages, tasks, ctx: bridgeTeam(ctx) }
}

async function withWorkspace(fn) {
  const cwd = await mkdtemp(join(tmpdir(), 'atw-pr6-'))
  try {
    return await fn(cwd)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

const agents = {
  lead: { id: 'session-lead', session: { id: 'session-lead' } },
  impl: { id: 'session-impl', session: { id: 'session-impl' } },
  rev: { id: 'session-rev', session: { id: 'session-rev' } },
}

function execWith(spy, agent) {
  return {
    agent,
    signal: new AbortController().signal,
    concludeTurn: () => spy.calls += 1,
  }
}

function toolsFor(ctx, settings, store) {
  const tools = buildTools({ ctx, settings, store, version: 'test', tokenUsage: () => null, orchestrator: null })
  const find = (name) => tools.find((tool) => tool.name === name)
  return { plan: find('team_flow_plan'), report: find('team_flow_report'), review: find('team_flow_review_submit') }
}

async function planOne(harness, store, tools, owners = ['impl'], settings = resolveSettings({})) {
  return tools.plan.execute(
    {
      objective: 'Terminal turns',
      acceptance_criteria: ['works'],
      items: owners.map((owner, index) => ({
        id: `W${index + 1}`,
        subject: `Item ${index + 1}`,
        owner,
        write_scopes: [`src/item${index + 1}/`],
        definition_of_done: ['done'],
        reviewers: ['rev'],
      })),
    },
    execWith({ calls: 0 }, agents.lead),
  )
}

async function reportItem(tools, itemId, spy) {
  return tools.report.execute(
    {
      item_id: itemId,
      summary: 'Implemented',
      files: [`src/${itemId.toLowerCase()}/index.js`],
      commands: [{ command: 'node --test', exit_code: 0 }],
      evidence: ['tests pass'],
    },
    execWith(spy, agents.impl),
  )
}

async function approve(tools, itemId, spy) {
  return tools.review.execute(
    {
      item_id: itemId,
      verdict: 'approve',
      summary: 'Looks good',
      findings: [],
      evidence_checked: ['read src/index.js and ran node --test'],
    },
    execWith(spy, agents.rev),
  )
}

test('actionableWorkFor only counts unlocked owned work and pending reviews', () => {
  const state = {
    items: [
      { id: 'A', owner: 'impl', status: W.ITEM_STATUS.PENDING, blockedBy: [], reviews: [] },
      { id: 'B', owner: 'impl', status: W.ITEM_STATUS.PENDING, blockedBy: ['C'], reviews: [] },
      { id: 'C', owner: 'other', status: W.ITEM_STATUS.PENDING, blockedBy: [], reviews: [] },
      { id: 'D', owner: 'impl', status: W.ITEM_STATUS.APPROVED, blockedBy: [], reviews: [{ status: 'pending', reviewer: 'rev' }] },
    ],
  }
  assert.deepEqual(actionableWorkFor(state, 'impl'), { owned: ['A'], pendingReviews: 0, total: 1 })
  assert.deepEqual(actionableWorkFor(state, 'rev'), { owned: [], pendingReviews: 1, total: 1 })
  assert.equal(actionableWorkFor(state, 'impl', { exceptItemId: 'A' }).total, 0)
  assert.equal(actionableWorkFor(null, 'impl').total, 0)
})

test('approving the last item does not wake the idle owner', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const settings = resolveSettings({ autoNotify: true, suppressNoOpWakeups: true })
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = toolsFor(harness.ctx, settings, store)
    await planOne(harness, store, tools)
    await reportItem(tools, 'W1', { calls: 0 })
    const before = harness.messages.length
    const result = await approve(tools, 'W1', { calls: 0 })
    assert.deepEqual(result.notified, [])
    assert.deepEqual(result.wake_suppressed, ['impl'])
    const after = harness.messages.slice(before)
    assert.equal(after.filter((message) => message.target === 'impl').length, 0, 'no approval wake for an owner with no further work')
  })
})

test('suppressNoOpWakeups=false restores the approval message', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const settings = resolveSettings({ autoNotify: true, suppressNoOpWakeups: false })
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = toolsFor(harness.ctx, settings, store)
    await planOne(harness, store, tools)
    await reportItem(tools, 'W1', { calls: 0 })
    const before = harness.messages.length
    const result = await approve(tools, 'W1', { calls: 0 })
    assert.deepEqual(result.notified, ['impl'])
    const after = harness.messages.slice(before)
    assert.equal(after.filter((message) => message.target === 'impl').length, 1)
  })
})

test('an owner with follow-up work is left to the coalesced dispatch, not woken twice', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const settings = resolveSettings({ autoNotify: true, suppressNoOpWakeups: true, autoOrchestrate: true })
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = toolsFor(harness.ctx, settings, store)
    await planOne(harness, store, tools, ['impl', 'impl'])
    await reportItem(tools, 'W1', { calls: 0 })
    const before = harness.messages.length
    const result = await approve(tools, 'W1', { calls: 0 })
    assert.deepEqual(result.notified, [])
    assert.deepEqual(result.wake_suppressed, [])
    const after = harness.messages.slice(before)
    assert.equal(after.filter((message) => message.target === 'impl').length, 0, 'the orchestrator owns the single follow-up wake')
  })
})

test('autoConcludeTerminalTools marks a clean report terminal exactly once', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const settings = resolveSettings({ autoConcludeTerminalTools: true, autoNotify: false })
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = toolsFor(harness.ctx, settings, store)
    await planOne(harness, store, tools)
    const spy = { calls: 0 }
    await reportItem(tools, 'W1', spy)
    assert.equal(spy.calls, 1)
  })
})

test('a report with another owned item does not conclude the turn', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const settings = resolveSettings({ autoConcludeTerminalTools: true, autoNotify: false })
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = toolsFor(harness.ctx, settings, store)
    await planOne(harness, store, tools, ['impl', 'impl'])
    const spy = { calls: 0 }
    await reportItem(tools, 'W1', spy)
    assert.equal(spy.calls, 0)
  })
})

test('autoConcludeTerminalTools is off by default and never runs on a failed report', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const settings = resolveSettings({})
    assert.equal(settings.autoConcludeTerminalTools, false)
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = toolsFor(harness.ctx, settings, store)
    await planOne(harness, store, tools)
    const spy = { calls: 0 }
    await assert.rejects(reportItem(tools, 'W404', spy))
    assert.equal(spy.calls, 0)
  })
})

test('autoConcludeTerminalTools marks a final approval terminal once', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const settings = resolveSettings({ autoConcludeTerminalTools: true, autoNotify: false })
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = toolsFor(harness.ctx, settings, store)
    await planOne(harness, store, tools)
    await reportItem(tools, 'W1', { calls: 0 })
    const spy = { calls: 0 }
    await approve(tools, 'W1', spy)
    assert.equal(spy.calls, 1)
  })
})
