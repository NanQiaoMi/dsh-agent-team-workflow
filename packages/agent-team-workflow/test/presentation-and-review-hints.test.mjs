/**
 * Unit & integration coverage for:
 *  1. `lib/presentation.js` — Host-local `presentCall` / `presentResult` cards,
 *     switch gating, defensive error boundaries, and 80-char title truncation.
 *  2. `lib/tools/review-tools.js` — ADR-047 lazy-reviewer hints on both
 *     `team_flow_review_submit` (sequential handoff to an absent next reviewer)
 *     and `team_flow_review_respond` (re-review handoff to an absent reviewer).
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveSettings } from '../lib/config.js'
import { presenterFor, withPresentation } from '../lib/presentation.js'
import { createStore } from '../lib/store.js'
import { buildTools } from '../lib/tools.js'
import * as W from '../lib/workflow.js'

const PRESENTATION_TOOLS = [
  'team_flow_plan',
  'team_flow_status',
  'team_flow_report',
  'team_flow_review_submit',
  'team_flow_gate',
  'team_flow_git',
]

// ── 1. lib/presentation.js ──────────────────────────────────────────────────

test('presenterFor returns a presenter pair for supported tools and null otherwise', () => {
  for (const name of PRESENTATION_TOOLS) {
    const presenter = presenterFor(name)
    assert.ok(presenter !== null, `${name} must have a presenter`)
    assert.equal(typeof presenter.call, 'function')
    assert.equal(typeof presenter.result, 'function')
  }
  assert.equal(presenterFor('team_flow_work'), null)
  assert.equal(presenterFor('team_flow_review_respond'), null)
  assert.equal(presenterFor('unknown_tool'), null)
  assert.equal(presenterFor(''), null)
})

test('withPresentation honors the enabled flag, preserves custom presenters, and catches throws', () => {
  const base = { name: 'team_flow_report', description: 'Report work' }
  assert.equal(withPresentation(base, false), base)
  assert.equal(withPresentation(base, undefined), base)
  assert.equal(withPresentation(base, 1), base)
  assert.equal(withPresentation(base, 'true'), base)

  const unknown = { name: 'team_flow_unknown' }
  assert.equal(withPresentation(unknown, true), unknown)

  const wrapped = withPresentation(base, true)
  assert.notEqual(wrapped, base)
  assert.equal(base.presentCall, undefined, 'must not mutate the original definition')
  assert.equal(typeof wrapped.presentCall, 'function')
  assert.equal(typeof wrapped.presentResult, 'function')

  // Pre-existing custom presenters are preserved intact.
  const customCall = () => ({ card: 'generic', title: 'custom call' })
  const customResult = () => ({ card: 'generic', title: 'custom result' })
  const withCustomCall = withPresentation({ name: 'team_flow_report', presentCall: customCall }, true)
  assert.equal(withCustomCall.presentCall, customCall)
  assert.equal(typeof withCustomCall.presentResult, 'function')

  const withCustomResult = withPresentation({ name: 'team_flow_report', presentResult: customResult }, true)
  assert.equal(typeof withCustomResult.presentCall, 'function')
  assert.equal(withCustomResult.presentResult, customResult)

  // Throwing getters in args or result degrade to undefined instead of throwing.
  const throwingArgs = {}
  Object.defineProperty(throwingArgs, 'item_id', {
    get() {
      throw new Error('bad args')
    },
  })
  const throwingResult = {}
  Object.defineProperty(throwingResult, 'value', {
    get() {
      throw new Error('bad result')
    },
  })
  assert.equal(wrapped.presentCall(throwingArgs), undefined)
  assert.equal(wrapped.presentResult({}, throwingResult), undefined)
})

test('presentation cards format team_flow_plan, team_flow_status, and team_flow_report', () => {
  const plan = withPresentation({ name: 'team_flow_plan' }, true)
  assert.deepEqual(plan.presentCall({}), { card: 'generic', title: 'Plan', kind: 'other' })
  assert.deepEqual(plan.presentCall({ items: [{}] }), { card: 'generic', title: 'Plan · 1 item', kind: 'other' })
  assert.deepEqual(plan.presentCall({ items: [{}, {}, {}] }), { card: 'generic', title: 'Plan · 3 items', kind: 'other' })
  assert.deepEqual(plan.presentCall({ items: [] }), { card: 'generic', title: 'Plan · 0 items', kind: 'other' })
  assert.deepEqual(plan.presentCall({ items: 'invalid' }), { card: 'generic', title: 'Plan', kind: 'other' })
  assert.deepEqual(plan.presentResult({}, { run_id: 'run-42' }), { card: 'generic', title: 'Plan · run-42' })
  assert.deepEqual(plan.presentResult({}, { value: { runId: 'run-99' } }), { card: 'generic', title: 'Plan · run-99' })
  assert.deepEqual(plan.presentResult({}, {}), { card: 'generic', title: 'Plan created' })
  assert.deepEqual(plan.presentResult({}, null), { card: 'generic', title: 'Plan created' })

  const status = withPresentation({ name: 'team_flow_status' }, true)
  assert.deepEqual(status.presentCall({}), { card: 'generic', title: 'Status', kind: 'read' })
  assert.deepEqual(status.presentCall({ scope: '  full  ' }), { card: 'generic', title: 'Status · full', kind: 'read' })
  assert.deepEqual(status.presentCall({ scope: 42 }), { card: 'generic', title: 'Status · 42', kind: 'read' })
  assert.deepEqual(status.presentCall({ scope: true }), { card: 'generic', title: 'Status · true', kind: 'read' })
  assert.deepEqual(status.presentCall({ scope: { nested: true } }), { card: 'generic', title: 'Status', kind: 'read' })
  assert.deepEqual(status.presentResult({}, { rev: 7, items: [{}, {}] }), { card: 'generic', title: 'Status · rev 7 · 2 items' })
  assert.deepEqual(status.presentResult({}, { value: { rev: 0, items: [{}] } }), { card: 'generic', title: 'Status · rev 0 · 1 item' })
  assert.deepEqual(status.presentResult({}, { rev: 1.5, items: 'not-array' }), { card: 'generic', title: 'Status' })

  const report = withPresentation({ name: 'team_flow_report' }, true)
  assert.deepEqual(report.presentCall({ item_id: 'W1', files: ['a.js'] }), { card: 'generic', title: 'Report W1 · 1 item', kind: 'edit' })
  assert.deepEqual(report.presentCall({ itemId: 'W2', files: ['a.js', 'b.js'] }), { card: 'generic', title: 'Report W2 · 2 items', kind: 'edit' })
  assert.deepEqual(report.presentCall({ id: 'W3' }), { card: 'generic', title: 'Report W3', kind: 'edit' })
  assert.deepEqual(report.presentCall(null), { card: 'generic', title: 'Report', kind: 'edit' })
  assert.deepEqual(report.presentResult({ item_id: 'W1' }, { status: 'in_review' }), { card: 'generic', title: 'Report W1 · in_review' })
  assert.deepEqual(report.presentResult({}, { value: { id: 'W4', status: 'approved' } }), { card: 'generic', title: 'Report W4 · approved' })
  assert.deepEqual(report.presentResult({}, {}), { card: 'generic', title: 'Report' })
})

test('presentation cards format team_flow_review_submit, team_flow_gate, and team_flow_git', () => {
  const review = withPresentation({ name: 'team_flow_review_submit' }, true)
  assert.deepEqual(review.presentCall({ item_id: 'W1', verdict: 'approve' }), { card: 'generic', title: 'Review W1 · approve', kind: 'read' })
  assert.deepEqual(review.presentCall({ item_id: 'W1' }), { card: 'generic', title: 'Review W1', kind: 'read' })
  assert.deepEqual(review.presentCall({}), { card: 'generic', title: 'Review', kind: 'read' })
  assert.deepEqual(review.presentResult({}, { verdict: 'approve' }), { card: 'generic', title: 'Review · approve' })
  assert.deepEqual(review.presentResult({}, { value: { verdict: 'request_changes', rework_required: true } }), {
    card: 'generic',
    title: 'Review · request_changes · changes requested',
  })
  assert.deepEqual(review.presentResult({}, { verdict: 'approve_with_nits', rework_required: false }), {
    card: 'generic',
    title: 'Review · approve_with_nits',
  })
  assert.deepEqual(review.presentResult({}, {}), { card: 'generic', title: 'Review' })

  const gate = withPresentation({ name: 'team_flow_gate' }, true)
  assert.deepEqual(gate.presentCall({ item_id: 'W1' }), { card: 'generic', title: 'Gate W1', kind: 'other' })
  assert.deepEqual(gate.presentCall({}), { card: 'generic', title: 'Gate', kind: 'other' })
  assert.deepEqual(gate.presentResult({ item_id: 'W1' }, { ok: true }), { card: 'generic', title: 'Gate W1 · pass' })
  assert.deepEqual(gate.presentResult({ item_id: 'W1' }, { value: { gate: { ok: true } } }), { card: 'generic', title: 'Gate W1 · pass' })
  assert.deepEqual(gate.presentResult({ item_id: 'W1' }, { ok: false }), { card: 'generic', title: 'Gate W1 · blocked' })
  assert.deepEqual(gate.presentResult({}, null), { card: 'generic', title: 'Gate · blocked' })

  const git = withPresentation({ name: 'team_flow_git' }, true)
  assert.deepEqual(git.presentCall({ action: 'verify' }), { card: 'generic', title: 'Git · verify', kind: 'execute' })
  assert.deepEqual(git.presentCall({}), { card: 'generic', title: 'Git', kind: 'execute' })
  assert.deepEqual(git.presentResult({}, { ok: true }), { card: 'generic', title: 'Git · done' })
  assert.deepEqual(git.presentResult({}, { ok: false }), { card: 'generic', title: 'Git · failed' })
  assert.deepEqual(git.presentResult({}, { value: { ok: false } }), { card: 'generic', title: 'Git · failed' })
  assert.deepEqual(git.presentResult({}, {}), { card: 'generic', title: 'Git · done' })
})

test('presentation truncates long titles and fragments at the 80-character boundary', () => {
  const status = withPresentation({ name: 'team_flow_status' }, true)
  const exactScope = 'a'.repeat(80 - 'Status · '.length) // total title === 80
  const exactCard = status.presentCall({ scope: exactScope })
  assert.equal(exactCard.title.length, 80)
  assert.equal(exactCard.title.endsWith('…'), false)

  const overScope = 'b'.repeat(80 - 'Status · '.length + 1) // total title === 81 -> clipped to 80
  const overCard = status.presentCall({ scope: overScope })
  assert.equal(overCard.title.length, 80)
  assert.equal(overCard.title.endsWith('…'), true)

  const hugeId = 'W'.repeat(150)
  const report = withPresentation({ name: 'team_flow_report' }, true)
  const longCall = report.presentCall({ item_id: hugeId, files: ['a.js', 'b.js'] })
  assert.equal(longCall.title.length, 80)
  assert.equal(longCall.title.endsWith('…'), true)

  const plan = withPresentation({ name: 'team_flow_plan' }, true)
  const longResult = plan.presentResult({}, { run_id: 'r'.repeat(120) })
  assert.equal(longResult.title.length, 80)
  assert.equal(longResult.title.endsWith('…'), true)
})

// ── 2. lib/tools/review-tools.js lazy-reviewer hints (ADR-047) ──────────────

/**
 * Minimal DSH >= 0.2.1-rc.2 subagents + agentTeams harness for review-tools tests.
 * Allows adding/removing live roster members dynamically between tool calls.
 */
function createReviewHarness(cwd, initialMembers = ['worker-1', 'rev-1']) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const agents = new Map([['lead', lead]])
  const liveNames = new Set(initialMembers)
  const messages = []
  const tasks = []

  function agentFor(name) {
    if (!agents.has(name)) {
      agents.set(name, { id: `session-${name}`, session: { id: `session-${name}` } })
    }
    return agents.get(name)
  }

  for (const name of initialMembers) agentFor(name)

  function nameForAgent(agent) {
    for (const [name, candidate] of agents) {
      if (candidate.id === agent?.id) return name
    }
    return null
  }

  const ctx = {
    workingDirectory: { get: () => cwd, defaultDirectory: cwd },
    agentTeams: {
      isEnabled: (agent) => nameForAgent(agent) !== null,
      setEnabled: () => {},
      async createTask(_caller, request) {
        const task = {
          id: `task-${tasks.length + 1}`,
          revision: 1,
          subject: request.subject,
          description: request.description,
          status: 'pending',
          blockedBy: [...(request.blockedBy ?? [])],
          writeScopes: [...(request.writeScopes ?? [])],
        }
        tasks.push(task)
        return { ...task, ready: true, writeScopeWarnings: [] }
      },
      getTask(_caller, id) {
        const found = tasks.find((t) => t.id === id)
        if (!found) throw new Error(`task ${id} not found`)
        return { ...found, ready: true, writeScopeWarnings: [] }
      },
      async updateTask(_caller, request) {
        const found = tasks.find((t) => t.id === request.taskId)
        if (!found) throw new Error(`task ${request.taskId} not found`)
        found.revision = request.expectedRevision + 1
        if (request.status !== undefined) found.status = request.status
        return { ...found, ready: true, writeScopeWarnings: [] }
      },
      listTasks: () => tasks.map((t) => ({ ...t, ready: true, writeScopeWarnings: [] })),
    },
    subagents: {
      rootOf(agent) {
        if (nameForAgent(agent) === null) throw new Error('not a team member')
        return lead
      },
      namesOf(agent) {
        const name = nameForAgent(agent)
        if (name === null) throw new Error('not resident')
        return name === 'lead' ? { self: 'lead' } : { self: name, parent: 'lead' }
      },
      async listDescendants() {
        return [...liveNames].map((name) => ({
          kind: 'child',
          id: agentFor(name).id,
          name,
          path: name,
          depth: 1,
          parentId: lead.id,
          activity: 'running',
        }))
      },
      async sendMessage(sender, targetId, content) {
        const targetName = targetId === lead.id ? 'lead' : [...agents.entries()].find(([, a]) => a.id === targetId)?.[0] ?? targetId
        messages.push({ from: sender.id, target: targetName, text: content?.[0]?.text ?? '' })
        return { messageId: `msg-${messages.length}` }
      },
      async startActivation(spec) {
        liveNames.add(spec.name)
        const child = agentFor(spec.name)
        return { childId: child.id, name: spec.name, messageId: `act-${liveNames.size}` }
      },
      interrupt: () => {},
      getProvider: (name) => ({ name }),
    },
  }

  return {
    ctx,
    lead,
    agentFor,
    liveNames,
    messages,
  }
}

async function withTempWorkspace(fn) {
  const cwd = await mkdtemp(join(tmpdir(), 'atw-review-hints-'))
  try {
    return await fn(cwd)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

async function runSequentialSubmitScenario(settingOverrides, { rev2Live = false } = {}) {
  return withTempWorkspace(async (cwd) => {
    const initialMembers = rev2Live ? ['worker-1', 'rev-1', 'rev-2'] : ['worker-1', 'rev-1']
    const harness = createReviewHarness(cwd, initialMembers)
    const settings = resolveSettings({
      gitEnabled: false,
      parallelReviews: false,
      autoApproveLowRisk: false,
      reviewerFanout: 1,
      ...settingOverrides,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: 'test' })
    const byName = (name) => tools.find((t) => t.name === name)
    const signal = new AbortController().signal

    await byName('team_flow_plan').execute(
      {
        objective: 'Sequential review handoff',
        acceptance_criteria: ['Both reviewers approve'],
        auto_spawn: false,
        items: [
          {
            id: 'W1',
            subject: 'Implement feature',
            owner: 'worker-1',
            reviewers: ['rev-1', 'rev-2'],
            write_scopes: ['src/a/'],
            definition_of_done: ['Tests pass'],
          },
        ],
      },
      { agent: harness.lead, signal },
    )

    await byName('team_flow_report').execute(
      {
        item_id: 'W1',
        summary: 'Implemented W1',
        files: ['src/a/index.js'],
        commands: [{ command: 'npm test', exit_code: 0 }],
        evidence: ['unit tests pass'],
      },
      { agent: harness.agentFor('worker-1'), signal },
    )

    const result = await byName('team_flow_review_submit').execute(
      {
        item_id: 'W1',
        verdict: 'approve',
        summary: 'LGTM from rev-1',
        findings: [],
        evidence_checked: ['reviewed diff and tests'],
      },
      { agent: harness.agentFor('rev-1'), signal },
    )

    return { result, messages: harness.messages }
  })
}

async function runReviewRespondScenario(settingOverrides, { keepRev1Live = false } = {}) {
  return withTempWorkspace(async (cwd) => {
    const harness = createReviewHarness(cwd, ['worker-1', 'rev-1'])
    const settings = resolveSettings({
      gitEnabled: false,
      autoApproveLowRisk: false,
      reviewerFanout: 1,
      ...settingOverrides,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: 'test' })
    const byName = (name) => tools.find((t) => t.name === name)
    const signal = new AbortController().signal

    await byName('team_flow_plan').execute(
      {
        objective: 'Re-review handoff after rework',
        acceptance_criteria: ['Reviewer approves after fix'],
        auto_spawn: false,
        items: [
          {
            id: 'W1',
            subject: 'Implement feature',
            owner: 'worker-1',
            reviewers: ['rev-1'],
            write_scopes: ['src/a/'],
            definition_of_done: ['Tests pass'],
          },
        ],
      },
      { agent: harness.lead, signal },
    )

    await byName('team_flow_report').execute(
      {
        item_id: 'W1',
        summary: 'Initial implementation',
        files: ['src/a/index.js'],
        commands: [{ command: 'npm test', exit_code: 0 }],
        evidence: ['tests pass'],
      },
      { agent: harness.agentFor('worker-1'), signal },
    )

    await byName('team_flow_review_submit').execute(
      {
        item_id: 'W1',
        verdict: 'request_changes',
        summary: 'Needs edge-case handling',
        findings: [{ severity: 'major', file: 'src/a/index.js', line: 10, claim: 'Handle null input' }],
        evidence_checked: ['read src/a/index.js'],
      },
      { agent: harness.agentFor('rev-1'), signal },
    )

    if (!keepRev1Live) {
      harness.liveNames.delete('rev-1')
    }

    const result = await byName('team_flow_review_respond').execute(
      {
        item_id: 'W1',
        responses: [{ finding_id: 'F1', state: 'fixed', evidence: 'added null guard and unit test' }],
      },
      { agent: harness.agentFor('worker-1'), signal },
    )

    return { result, messages: harness.messages }
  })
}

test('team_flow_review_submit emits lazyReviewerHint when lazyStaffing auto-spawns an absent next reviewer', async () => {
  const { result } = await runSequentialSubmitScenario({
    lazyStaffing: true,
    autoOrchestrate: true,
    autoWakeReviewers: true,
  })
  assert.equal(result.item_status, W.ITEM_STATUS.IN_REVIEW)
  assert.equal(result.next_reviewer, 'rev-2')
  assert.equal(result.notified.includes('rev-2'), false)
  assert.equal(result.sync_warnings.includes(W.lazyReviewerHint('rev-2')), true)
  assert.match(result.sync_warnings.join('\n'), /do not team_flow_repair reset_review/)
})

test('team_flow_review_submit falls back to plain not-in-roster warning when lazy auto-spawn is disabled', async () => {
  const off = await runSequentialSubmitScenario({ lazyStaffing: false })
  assert.equal(off.result.next_reviewer, 'rev-2')
  assert.equal(off.result.sync_warnings.includes('next reviewer "rev-2" is not in the roster'), true)
  assert.equal(off.result.sync_warnings.includes(W.lazyReviewerHint('rev-2')), false)

  const noOrch = await runSequentialSubmitScenario({ lazyStaffing: true, autoOrchestrate: false })
  assert.equal(noOrch.result.sync_warnings.includes('next reviewer "rev-2" is not in the roster'), true)

  const noWake = await runSequentialSubmitScenario({ lazyStaffing: true, autoWakeReviewers: false })
  assert.equal(noWake.result.sync_warnings.includes('next reviewer "rev-2" is not in the roster'), true)
})

test('team_flow_review_submit notifies a live next reviewer with no lazy/absent warning', async () => {
  const { result, messages } = await runSequentialSubmitScenario(
    { lazyStaffing: true, autoNotify: true },
    { rev2Live: true },
  )
  assert.equal(result.next_reviewer, 'rev-2')
  assert.equal(result.notified.includes('rev-2'), true)
  assert.deepEqual(result.sync_warnings, [])
  assert.ok(messages.some((m) => m.target === 'rev-2'), 'expected review request message to rev-2')
})

test('team_flow_review_respond emits lazyReviewerHint when lazyStaffing auto-spawns an absent reviewer', async () => {
  const { result } = await runReviewRespondScenario({
    lazyStaffing: true,
    autoOrchestrate: true,
    autoWakeReviewers: true,
  })
  assert.equal(result.item_status, W.ITEM_STATUS.IN_REVIEW)
  assert.equal(result.next_round, 2)
  assert.equal(result.next_reviewer, 'rev-1')
  assert.equal(result.notified.includes('rev-1'), false)
  assert.equal(result.sync_warnings.includes(W.lazyReviewerHint('rev-1')), true)
  assert.match(result.sync_warnings.join('\n'), /do not team_flow_repair reset_review/)
})

test('team_flow_review_respond falls back to plain not-in-roster warning when lazy auto-spawn is disabled', async () => {
  const off = await runReviewRespondScenario({ lazyStaffing: false })
  assert.equal(off.result.next_reviewer, 'rev-1')
  assert.equal(off.result.sync_warnings.includes('reviewer "rev-1" is not in the roster'), true)
  assert.equal(off.result.sync_warnings.includes(W.lazyReviewerHint('rev-1')), false)

  const noOrch = await runReviewRespondScenario({ lazyStaffing: true, autoOrchestrate: false })
  assert.equal(noOrch.result.sync_warnings.includes('reviewer "rev-1" is not in the roster'), true)

  const noWake = await runReviewRespondScenario({ lazyStaffing: true, autoWakeReviewers: false })
  assert.equal(noWake.result.sync_warnings.includes('reviewer "rev-1" is not in the roster'), true)
})

test('team_flow_review_respond notifies a live reviewer directly with no lazy/absent warning', async () => {
  const { result, messages } = await runReviewRespondScenario(
    { lazyStaffing: true, autoNotify: true },
    { keepRev1Live: true },
  )
  assert.equal(result.next_round, 2)
  assert.equal(result.next_reviewer, 'rev-1')
  assert.equal(result.notified.includes('rev-1'), true)
  assert.deepEqual(result.sync_warnings, [])
  assert.ok(messages.some((m) => m.target === 'rev-1'), 'expected re-review request message to rev-1')
})
