/**
 * PR-5 regressions: tool schemas stay inside the Lead payload budget, and the
 * Lead only sees owner-only / plan-approval tools while the run needs them.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveSettings } from '../lib/config.js'
import { filterToolsByRole, resolveAllowedToolNames } from '../lib/tool-matrix.js'
import { buildTools } from '../lib/tools.js'

const SETTINGS = resolveSettings({})
const tools = buildTools({
  ctx: { agentTeams: {}, agents: {}, tools: {} },
  settings: SETTINGS,
  store: {},
  version: 'test',
  tokenUsage: () => null,
  orchestrator: {},
})
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8')
const schema = (name) => {
  const tool = tools.find((candidate) => candidate.name === name)
  assert.ok(tool !== undefined, `missing tool ${name}`)
  return { name: tool.name, description: tool.description, parameters: tool.parameters }
}
const leadAllowed = (state, settings = SETTINGS) =>
  resolveAllowedToolNames({ role: 'lead', memberName: 'lead', settings, state })

test('Lead tool schemas stay inside the PR-5 budgets', () => {
  assert.ok(bytes(schema('team_flow_plan')) <= 1600, 'team_flow_plan schema exceeds 1600 bytes')
  assert.ok(bytes(schema('team_flow_item')) <= 1000, 'team_flow_item schema exceeds 1000 bytes')
  assert.ok(bytes(schema('team_flow_report')) <= 950, 'team_flow_report schema exceeds 950 bytes')
  assert.ok(bytes(schema('team_flow_review_submit')) <= 850, 'team_flow_review_submit schema exceeds 850 bytes')

  const fullLead = filterToolsByRole(tools, resolveAllowedToolNames({
    role: 'lead',
    settings: { ...SETTINGS, leadStageToolPruning: false },
  }))
  assert.equal(fullLead.length, 19)
  assert.ok(bytes(fullLead.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))) <= 11_800)
})

test('Lead stage pruning follows item ownership and pending plan approvals', () => {
  const initial = leadAllowed(null)
  assert.equal(initial.size, 16)
  assert.ok(!initial.has('team_flow_report'))
  assert.ok(!initial.has('team_flow_review_respond'))
  assert.ok(!initial.has('team_flow_plan_approval'))

  const ownsWork = leadAllowed({ items: [{ owner: 'lead', status: 'pending' }] })
  assert.equal(ownsWork.size, 18)
  assert.ok(ownsWork.has('team_flow_report'))
  assert.ok(ownsWork.has('team_flow_review_respond'))
  assert.ok(!ownsWork.has('team_flow_plan_approval'))

  const ownsApprovedWork = leadAllowed({ items: [{ owner: 'lead', status: 'approved' }] })
  assert.ok(!ownsApprovedWork.has('team_flow_report'))
  assert.ok(!ownsApprovedWork.has('team_flow_review_respond'))

  const pendingPlan = leadAllowed({ items: [{ owner: 'impl', status: 'pending', plan: { status: 'pending' } }] })
  assert.equal(pendingPlan.size, 17)
  assert.ok(pendingPlan.has('team_flow_plan_approval'))

  const settledPlan = leadAllowed({ items: [{ owner: 'impl', status: 'pending', plan: { status: 'approved' } }] })
  assert.ok(!settledPlan.has('team_flow_plan_approval'))

  const both = leadAllowed({ items: [{ owner: 'lead', status: 'pending', plan: { status: 'pending' } }] })
  assert.equal(both.size, 19)
})

test('Lead stage pruning can be disabled by config or by the run', () => {
  const offByConfig = resolveAllowedToolNames({
    role: 'lead',
    memberName: 'lead',
    settings: resolveSettings({ leadStageToolPruning: false }),
    state: null,
  })
  assert.equal(offByConfig.size, 19)

  const offByRun = leadAllowed({ settings: { leadStageToolPruning: false }, items: [] })
  assert.equal(offByRun.size, 19)

  assert.equal(resolveAllowedToolNames({ role: 'lead', settings: resolveSettings({ legacyAllTools: true }) }), null)
  assert.equal(resolveAllowedToolNames({ role: 'lead', settings: resolveSettings({ roleToolScoping: false }) }), null)
})

test('worker and reviewer surfaces are unaffected by Lead stage pruning', () => {
  const implementer = resolveAllowedToolNames({ role: 'implementer', settings: SETTINGS, state: null })
  const reviewer = resolveAllowedToolNames({ role: 'reviewer', settings: SETTINGS, state: null })
  assert.equal(implementer.size, 12)
  assert.equal(reviewer.size, 8)
  assert.ok(implementer.has('team_flow_report'))
  assert.ok(implementer.has('team_flow_review_respond'))
  assert.ok(reviewer.has('team_flow_review_submit'))
})
