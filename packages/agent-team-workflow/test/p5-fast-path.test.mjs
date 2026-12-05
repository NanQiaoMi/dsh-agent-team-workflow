/**
 * P5 single-worker fast path (ADR-031): preset "fast-path" gives every item to
 * one worker, schedules no reviewer, and approves a report only when the host
 * verify passed.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { applyWorkflowPreset, DEFAULT_SETTINGS, resolveSettings, runSettings, WORKFLOW_PRESET_NAMES } from '../lib/config.js'
import { createStore } from '../lib/store.js'
import { resolveAllowedToolNames } from '../lib/tool-matrix.js'
import { buildTools } from '../lib/tools.js'
import * as W from '../lib/workflow.js'
import { bridgeTeam } from './support/team-bridge.mjs'

const NOW = '2026-12-03T00:00:00.000Z'
const VERIFY = 'node --test test/*.test.mjs'

function item(overrides = {}) {
  return {
    id: 'W1',
    subject: 'Fix normalize',
    owner: 'worker-a',
    role: 'implementer',
    complexity: 'normal',
    writeScopes: ['src/normalize.js'],
    blockedBy: [],
    definitionOfDone: ['average([]) returns 0'],
    needsReview: false,
    reviewers: [],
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

function run(items, settings) {
  return W.createRun({
    workflowVersion: W.WORKFLOW_VERSION,
    runId: 'run-p5',
    teamId: 'session-lead',
    objective: 'P5',
    acceptanceCriteria: ['done'],
    constraints: [],
    settings,
    items,
    actor: 'lead',
    now: NOW,
  })
}

function report(overrides = {}) {
  return {
    summary: 'Fixed the divide-by-zero.',
    files: ['src/normalize.js'],
    commands: [{ command: VERIFY, exitCode: 0, note: 'pass' }],
    evidence: ['5 passing'],
    openQuestions: [],
    risks: [],
    deviation: null,
    hostVerified: { ok: true, sha: 'c'.repeat(40), commands: [{ command: VERIFY, exitCode: 0 }] },
    ...overrides,
  }
}

test('fastPath defaults off; preset "fast-path" turns it on and it is frozen into the run', () => {
  assert.equal(DEFAULT_SETTINGS.fastPath, false)
  assert.equal(WORKFLOW_PRESET_NAMES.includes('fast-path'), true)
  assert.equal(resolveSettings({ fastPath: true }).fastPath, true)
  const applied = applyWorkflowPreset(runSettings(resolveSettings({})), [item()], [{}], 'fast-path')
  assert.equal(applied.preset, 'fast-path')
  assert.equal(applied.settings.fastPath, true)
  assert.equal(applied.settings.maxReviewRounds, 1)
  assert.equal(runSettings({ ...resolveSettings({}), fastPath: true }).fastPath, true)
})

test('a fast-path report is approved by the host only when the host verify passed', () => {
  const settings = { fastPath: true }
  const state = run([item()], settings)
  const outcome = W.applyReport(state, { itemId: 'W1', caller: 'worker-a', report: report(), now: NOW, settings })
  assert.equal(outcome.item.status, W.ITEM_STATUS.APPROVED)
  assert.equal(outcome.item.approvedBy, 'host:fast-path')
  assert.equal(outcome.review, null)
  const gates = JSON.stringify(W.evaluateGates(state, { settings: { ...settings, requireReviewEvidence: true } }))
  assert.doesNotMatch(gates, /review not approved by|no peer reviewer/)
})

test('a fast-path report without a passing host verify is rejected and leaves the item untouched', () => {
  const settings = { fastPath: true }
  const failing = { ok: false, sha: 'd'.repeat(40), commands: [{ command: VERIFY, exitCode: 1 }] }
  for (const hostVerified of [failing, undefined]) {
    const state = run([item()], settings)
    const eventsBefore = state.events.length
    assert.throws(
      () => W.applyReport(state, { itemId: 'W1', caller: 'worker-a', report: report({ hostVerified, deviation: 'flaky test' }), now: NOW, settings }),
      (error) => error.code === 'WORKFLOW_FAST_PATH_UNVERIFIED',
    )
    const target = state.items[0]
    assert.equal(target.status, W.ITEM_STATUS.PENDING)
    assert.equal(target.report, null)
    assert.equal(W.currentReportSeq(target), 0)
    assert.equal(state.events.length, eventsBefore)
  }
})

test('outside the fast path an opted-out item keeps self-approval without a host verify', () => {
  const state = run([item()], {})
  const outcome = W.applyReport(state, { itemId: 'W1', caller: 'worker-a', report: report({ hostVerified: undefined }), now: NOW, settings: {} })
  assert.equal(outcome.item.status, W.ITEM_STATUS.APPROVED)
  assert.equal(outcome.item.approvedBy, 'self')
})

test('workers get the pruned tool surface under the fast-path preset', () => {
  const settings = resolveSettings({})
  const pruned = resolveAllowedToolNames({ role: 'implementer', settings, preset: 'fast-path', state: { items: [], proposals: [] } })
  const full = resolveAllowedToolNames({ role: 'implementer', settings, preset: 'deep-audit', state: { items: [], proposals: [] } })
  assert.equal(pruned.has('team_flow_report'), true)
  assert.ok(pruned.size < full.size, 'fast-path prunes unused collaboration tools')
})

function createHarness(cwd) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const members = [{ name: 'lead', role: 'lead', id: lead.id, status: 'running' }]
  const tasks = []
  const agentTeams = {
    tryMembership(agent) {
      const member = members.find((candidate) => candidate.id === agent.id)
      return member ? { root: lead, id: agent.id, name: member.name, role: member.role } : undefined
    },
    membership(agent) {
      const result = agentTeams.tryMembership(agent)
      if (!result) throw new Error('not a team member')
      return result
    },
    listMembers: () => members.map((member) => ({ ...member, diagnostics: [] })),
    async sendMessage() {
      return { messageId: 'msg' }
    },
    async createTask(caller, request) {
      const task = { id: `task-${tasks.length + 1}`, revision: 1, subject: request.subject, status: 'pending', blockedBy: [...(request.blockedBy ?? [])], writeScopes: [...(request.writeScopes ?? [])] }
      tasks.push(task)
      return { ...task, ready: true, writeScopeWarnings: [] }
    },
    getTask(caller, id) {
      const task = tasks.find((candidate) => candidate.id === id)
      if (!task) throw new Error(`task ${id} not found`)
      return { ...task, ready: true, writeScopeWarnings: [] }
    },
    async updateTask(caller, request) {
      const task = tasks.find((candidate) => candidate.id === request.taskId)
      task.revision += 1
      return { ...task, ready: true, writeScopeWarnings: [] }
    },
  }
  const ctx = {
    agentTeams,
    agents: { list: () => [lead], get: (id) => (id === lead.id ? lead : { id }) },
    workingDirectory: { get: () => cwd },
    logger: { warn: () => {}, debug: () => {} },
  }
  return { ctx: bridgeTeam(ctx), lead }
}

const FIXTURE_ITEMS = [
  { id: 'fix-normalize', subject: 'Fix normalize', owner: 'worker-a', reviewers: ['reviewer'], write_scopes: ['src/normalize.js'], definition_of_done: ['fixed'] },
  { id: 'add-summarize', subject: 'Add summarize', owner: 'worker-b', reviewers: ['reviewer'], write_scopes: ['src/summarize.js'], definition_of_done: ['added'] },
  { id: 'docs-api', subject: 'Docs', owner: 'worker-a', reviewers: ['reviewer'], write_scopes: ['README.md'], blocked_by: ['fix-normalize', 'add-summarize'], definition_of_done: ['documented'] },
]

async function planWith(settingsInput, args) {
  const dir = await mkdtemp(join(tmpdir(), 'p5-plan-'))
  try {
    const harness = createHarness(dir)
    const settings = resolveSettings(settingsInput)
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: 'test' })
    const plan = tools.find((tool) => tool.name === 'team_flow_plan')
    const result = await plan.execute({ objective: 'Fast path', acceptance_criteria: ['Done'], items: FIXTURE_ITEMS, ...args }, { agent: harness.lead, signal: new AbortController().signal })
    return { result, state: await store.readState(harness.lead) }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

test('team_flow_plan with preset "fast-path" gives every item to one worker and schedules no reviewer', async () => {
  const { result, state } = await planWith({ gitVerifyCommands: [VERIFY] }, { preset: 'fast-path' })
  assert.equal(state.preset, 'fast-path')
  assert.equal(state.settings.fastPath, true)
  assert.deepEqual(state.items.map((entry) => [entry.owner, entry.reviewers, entry.needsReview]), [
    ['worker-a', [], false],
    ['worker-a', [], false],
    ['worker-a', [], false],
  ])
  assert.deepEqual(state.items.find((entry) => entry.id === 'docs-api').blockedBy, ['fix-normalize', 'add-summarize'])
  assert.deepEqual(result.reviewer_spawn, [])
  assert.equal(result.warnings.some((warning) => warning.startsWith('fast path: 3 item(s) assigned to worker-a')), true)
})

test('team_flow_plan refuses the fast path when no host verification is configured', async () => {
  await assert.rejects(planWith({}, { preset: 'fast-path' }), /fast path needs host verification/)
  await assert.rejects(planWith({ gitVerifyCommands: [VERIFY], hostVerifyOnReport: false }, { preset: 'fast-path' }), /fast path needs host verification/)
})

test('without the fast path the plan keeps its owners and reviewers', async () => {
  const { state } = await planWith({ gitVerifyCommands: [VERIFY], reviewerFanout: 1 }, {})
  assert.deepEqual(state.items.map((entry) => [entry.owner, entry.reviewers]), [
    ['worker-a', ['reviewer']],
    ['worker-b', ['reviewer']],
    ['worker-a', ['reviewer']],
  ])
})
