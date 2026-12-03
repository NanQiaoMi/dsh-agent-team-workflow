/**
 * P2: Lead quiescence. While the orchestrator drives dispatch, the Lead is
 * steered to end its turn instead of polling, its turn ends after a fully
 * auto-staffed plan and after finalization, and a finalized run is immutable
 * to a repeated gate call. `concludeTurn` is observed through a spy.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveSettings } from '../lib/config.js'
import { buildPolicy } from '../lib/protocol.js'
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
  const cwd = await mkdtemp(join(tmpdir(), 'atw-p2-'))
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
  return { plan: find('team_flow_plan'), report: find('team_flow_report'), review: find('team_flow_review_submit'), gate: find('team_flow_gate') }
}

async function planOne(harness, store, tools, owners = ['impl'], settings = resolveSettings({}), leadSpy = { calls: 0 }) {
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
    execWith(leadSpy, agents.lead),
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


test('isLeadQuiescent follows the switch and requires orchestration', () => {
  assert.equal(W.isLeadQuiescent({}), true, 'older run states without the key count as on')
  assert.equal(W.isLeadQuiescent({ leadQuiescence: true, autoOrchestrate: true }), true)
  assert.equal(W.isLeadQuiescent({ leadQuiescence: false }), false)
  assert.equal(W.isLeadQuiescent({ leadQuiescence: true, autoOrchestrate: false }), false)
  assert.equal(resolveSettings({}).leadQuiescence, true)
  assert.equal(resolveSettings({ leadQuiescence: false }).leadQuiescence, false)
})

test('the Lead policy tells it to stay idle only in quiet mode', () => {
  assert.match(buildPolicy(resolveSettings({})), /Stay idle between decisions/)
  assert.doesNotMatch(buildPolicy(resolveSettings({ leadQuiescence: false })), /Stay idle between decisions/)
  assert.doesNotMatch(buildPolicy(resolveSettings({ autoOrchestrate: false })), /Stay idle between decisions/)
})

test('next actions: quiet Lead ends its turn; auto-finalize needs no gate call', () => {
  const state = {
    runId: 'r',
    phase: W.RUN_PHASE.EXECUTING,
    settings: {},
    items: [{ id: 'A', owner: 'impl', status: W.ITEM_STATUS.APPROVED, reviewers: ['rev'], reviews: [], report: {} }],
    escalations: [],
    proposals: [],
    channel: [],
  }
  const lead = (settings) => W.nextActions(state, { me: 'lead', role: 'lead', settings, members: [] }).join(' ')
  assert.match(lead({ autoFinalize: true }), /auto-finalize runs the gates.*End your turn/)
  assert.match(lead({ autoFinalize: false }), /run team_flow_gate \{finalize:true\}/)
  assert.match(lead({ autoFinalize: true, leadQuiescence: false }), /run team_flow_gate \{finalize:true\}/)
})

test('an auto-staffed plan ends the Lead turn; manual staffing does not', () => {
  return withWorkspace(async (cwd) => {
    for (const [overrides, expected] of [[{}, 1], [{ autoStaff: false }, 0], [{ leadQuiescence: false }, 0]]) {
      const harness = createHarness(cwd)
      const settings = resolveSettings(overrides)
      const store = createStore({ ctx: harness.ctx, settings })
      const tools = toolsFor(harness.ctx, settings, store)
      const spy = { calls: 0 }
      const result = await tools.plan.execute(
        {
          objective: 'Quiet lead',
          acceptance_criteria: ['works'],
          items: [{ id: 'W1', subject: 'Item', owner: 'impl', write_scopes: ['src/'], definition_of_done: ['done'], reviewers: ['rev'] }],
          replace: true,
        },
        execWith(spy, agents.lead),
      )
      assert.equal(spy.calls, expected, `concludeTurn calls for ${JSON.stringify(overrides)}`)
      const guidance = result.next_actions.join(' ')
      if (overrides.leadQuiescence === false) assert.match(guidance, /call wait_agent/)
      else assert.match(guidance, /end your turn/)
      if (expected === 1) assert.doesNotMatch(guidance, /Spawn wave 1 owners now|Spawn reviewers upfront/, 'auto-staffed members are not spawned twice')
      else assert.match(guidance, /Spawn wave 1 owners now/)
    }
  })
})

test('finalize ends the Lead turn and a repeated gate call leaves the finalized run untouched', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const settings = resolveSettings({})
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = toolsFor(harness.ctx, settings, store)
    await planOne(harness, store, tools)
    await reportItem(tools, 'W1', { calls: 0 })
    await approve(tools, 'W1', { calls: 0 })

    const finalizeSpy = { calls: 0 }
    const finalized = await tools.gate.execute({ finalize: true }, execWith(finalizeSpy, agents.lead))
    assert.equal(finalized.finalized, true)
    assert.equal(finalizeSpy.calls, 1, 'a successful finalize ends the Lead turn')

    const before = await store.readState(agents.lead)
    const againSpy = { calls: 0 }
    const again = await tools.gate.execute({}, execWith(againSpy, agents.lead))
    const after = await store.readState(agents.lead)
    assert.equal(again.finalized, true)
    assert.equal(again.pass, true)
    assert.match(again.next_actions.join(' '), /already finalized/)
    assert.equal(after.events.length, before.events.length, 'no gate/failed event after run/finalized')
    assert.equal(after.rev, before.rev, 'the finalized state is not rewritten')
    assert.equal(againSpy.calls, 1)
  })
})
