/**
 * PR-6 tests: worker dispatch concurrency governor, opt-in standard-review
 * host-snapshot reuse, and the dispatch-suppressed reliability counter.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveSettings, runSettings } from '../lib/config.js'
import { countActiveWorkers, createWorkerDispatchGovernor } from '../lib/dispatch-governor.js'
import { createOrchestrator } from '../lib/orchestrator.js'
import { hostVerifyReuseHint, renderReportMarkdown, reviewRequestMessageWithHead } from '../lib/protocol.js'
import { createStore } from '../lib/store.js'
import { buildTools } from '../lib/tools.js'
import * as W from '../lib/workflow.js'
import { bridgeTeam } from './support/team-bridge.mjs'

function createHarness(cwd, workers) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const members = [
    { name: 'lead', role: 'lead', id: lead.id, status: 'running' },
    ...workers.map((name) => ({ name, role: 'teammate', id: `session-${name}`, status: 'inactive' })),
    { name: 'rev-1', role: 'teammate', id: 'session-rev-1', status: 'inactive' },
  ]
  const messages = []
  const tasks = []
  let taskNumber = 0
  const agentTeams = {
    tryMembership(agent) {
      const member = members.find((candidate) => candidate.id === agent.id)
      return member ? { root: lead, id: agent.id, name: member.name, role: member.role } : undefined
    },
    membership(agent) {
      const found = agentTeams.tryMembership(agent)
      if (!found) throw new Error('not a team member')
      return found
    },
    listMembers: () => members.map((member) => ({ ...member, diagnostics: [] })),
    async spawnTeammate(caller, request) {
      const member = { name: request.name, role: 'teammate', id: `session-${request.name}`, status: 'inactive' }
      members.push(member)
      return { member: { ...member, diagnostics: [] } }
    },
    async sendMessage(caller, request) {
      messages.push({ target: request.target, text: request.content[0]?.text ?? '' })
      return { messageId: `msg-${messages.length}` }
    },
    async createTask(caller, request) {
      taskNumber += 1
      const task = { id: `task-${taskNumber}`, revision: 1, status: 'pending', subject: request.subject, blockedBy: [], writeScopes: request.writeScopes ?? [] }
      tasks.push(task)
      return { ...task, ready: true, writeScopeWarnings: [] }
    },
    getTask(caller, id) {
      return tasks.find((candidate) => candidate.id === id)
    },
    async updateTask(caller, request) {
      const task = tasks.find((candidate) => candidate.id === request.taskId)
      task.revision = request.expectedRevision + 1
      if (request.action === 'claim') task.status = 'in_progress'
      return { ...task, ready: true, writeScopeWarnings: [] }
    },
  }
  const ctx = {
    agentTeams,
    agents: { list: () => [lead], get: (id) => (id === lead.id ? lead : undefined) },
    workingDirectory: { get: () => cwd },
    logger: { warn: () => {}, debug: () => {} },
  }
  return { ctx: bridgeTeam(ctx), lead, members, messages }
}

function workerItems(workers) {
  return workers.map((name, index) => ({
    id: `W${index + 1}`,
    subject: `Task ${index + 1}`,
    owner: name,
    reviewers: ['rev-1'],
    write_scopes: [`src/w${index + 1}/`],
    definition_of_done: [`Do W${index + 1}`],
  }))
}

function dispatchesTo(messages, owner) {
  return messages.filter((message) => message.target === owner && message.text.includes('[AUTO_DISPATCH]'))
}

async function withWorkspace(run) {
  const dir = await mkdtemp(join(tmpdir(), 'pr6-dispatch-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

test('countActiveWorkers counts only awake non-Lead owners of unfinished items', () => {
  const items = [
    { id: 'W1', owner: 'worker-1', status: W.ITEM_STATUS.PENDING },
    { id: 'W2', owner: 'worker-2', status: W.ITEM_STATUS.IN_REVIEW },
    { id: 'W3', owner: 'worker-3', status: W.ITEM_STATUS.APPROVED },
    { id: 'W4', owner: 'lead', status: W.ITEM_STATUS.PENDING },
  ]
  const members = [
    { name: 'lead', role: 'lead', status: 'running' },
    { name: 'worker-1', role: 'teammate', status: 'running' },
    { name: 'worker-2', role: 'teammate', status: 'inactive' },
    { name: 'worker-3', role: 'teammate', status: 'running' },
    { name: 'worker-4', role: 'teammate', status: 'provisioning' },
  ]
  assert.deepEqual([...countActiveWorkers({ items, members })], ['worker-1'])
  assert.equal(countActiveWorkers({ items: [], members }).size, 0)
})

test('dispatch governor enforces the cap per worker name and reports suppression', () => {
  const seen = []
  const governor = createWorkerDispatchGovernor({
    items: [],
    members: [],
    maxActiveWorkers: 2,
    onSuppressed: () => seen.push('suppressed'),
  })
  assert.equal(governor.limit, 2)
  assert.equal(governor.acquire('worker-1'), true)
  assert.equal(governor.acquire('worker-1'), true)
  assert.equal(governor.acquire('worker-2'), true)
  assert.equal(governor.acquire('worker-3'), false)
  assert.equal(governor.acquire('worker-4'), false)
  assert.equal(governor.activeCount(), 2)
  assert.deepEqual(seen, ['suppressed', 'suppressed'])

  let unlimitedSuppressed = 0
  const unlimited = createWorkerDispatchGovernor({ maxActiveWorkers: 0, onSuppressed: () => { unlimitedSuppressed += 1 } })
  for (let index = 0; index < 10; index += 1) assert.equal(unlimited.acquire(`worker-${index}`), true)
  assert.equal(unlimitedSuppressed, 0)
  assert.equal(unlimited.activeCount(), 0)
})

test('maxActiveWorkers caps dispatches and refills a slot when a worker finishes', () => withWorkspace(async (cwd) => {
  const workers = ['worker-1', 'worker-2', 'worker-3', 'worker-4', 'worker-5', 'worker-6']
  const harness = createHarness(cwd, workers)
  const settings = resolveSettings({ autoOrchestrate: true, maxActiveWorkers: 2, maxParallelItems: 6 })
  assert.equal(settings.maxActiveWorkers, 2)
  assert.equal(runSettings(settings).maxActiveWorkers, 2)
  const store = createStore({ ctx: harness.ctx, settings })
  const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings })
  const tools = buildTools({ ctx: harness.ctx, settings, store, version: 'test', orchestrator })
  const planTool = tools.find((tool) => tool.name === 'team_flow_plan')
  await planTool.execute(
    { objective: 'Govern six workers', acceptance_criteria: ['All done'], items: workerItems(workers) },
    { agent: harness.lead, signal: new AbortController().signal },
  )

  await orchestrator.reconcile(harness.lead, { force: true })
  assert.equal(dispatchesTo(harness.messages, 'worker-1').length, 1)
  assert.equal(dispatchesTo(harness.messages, 'worker-2').length, 1)
  for (const owner of workers.slice(2)) assert.equal(dispatchesTo(harness.messages, owner).length, 0, `${owner} must wait for a slot`)
  assert.equal(orchestrator.metricsSnapshot().dispatchSuppressed, 4)

  // Worker-1 finishes W1 and worker-2 is still busy: exactly one slot frees up.
  await store.mutateState(harness.lead, (state) => {
    W.findItem(state, 'W1').status = W.ITEM_STATUS.APPROVED
    return state
  })
  harness.members.find((member) => member.name === 'worker-2').status = 'running'
  await orchestrator.reconcile(harness.lead, { force: true })
  assert.equal(dispatchesTo(harness.messages, 'worker-3').length, 1)
  assert.equal(dispatchesTo(harness.messages, 'worker-4').length, 0)
  assert.equal(orchestrator.metricsSnapshot().dispatchSuppressed, 7)
}))

test('maxActiveWorkers 0 keeps the ungated dispatch behavior', () => withWorkspace(async (cwd) => {
  const workers = ['worker-1', 'worker-2', 'worker-3', 'worker-4', 'worker-5', 'worker-6']
  const harness = createHarness(cwd, workers)
  const settings = resolveSettings({ autoOrchestrate: true, maxParallelItems: 6 })
  assert.equal(settings.maxActiveWorkers, 0)
  const store = createStore({ ctx: harness.ctx, settings })
  const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings })
  const tools = buildTools({ ctx: harness.ctx, settings, store, version: 'test', orchestrator })
  const planTool = tools.find((tool) => tool.name === 'team_flow_plan')
  await planTool.execute(
    { objective: 'Gateless six workers', acceptance_criteria: ['All done'], items: workerItems(workers) },
    { agent: harness.lead, signal: new AbortController().signal },
  )

  await orchestrator.reconcile(harness.lead, { force: true })
  for (const owner of workers) assert.equal(dispatchesTo(harness.messages, owner).length, 1)
  assert.equal(orchestrator.metricsSnapshot().dispatchSuppressed, 0)
}))

function reuseState({ enabled = true, depth = 'standard', sha = 'a'.repeat(40), commands = [{ command: 'npm test', exitCode: 0 }], expected = ['npm test'] } = {}) {
  return {
    settings: { reviewReuseHostVerify: enabled, gitVerifyCommands: expected },
    item: {
      id: 'W1',
      subject: 'Reuse snapshot',
      owner: 'worker-1',
      definitionOfDone: ['Tests pass'],
      resolvedReview: { depth, profile: 'code', reasons: [] },
      report: {
        summary: 'done',
        files: ['src/a.js'],
        commands: [{ command: 'npm test', exitCode: 0 }],
        hostVerified: { ok: true, sha, commands, cacheHits: 0 },
      },
      reviews: [],
    },
  }
}

test('standard-review reuse hint requires the flag, matching HEAD, and full command coverage', () => {
  const sha = 'a'.repeat(40)
  const base = reuseState({ sha })
  assert.match(hostVerifyReuseHint({ state: { settings: base.settings }, item: base.item, depth: 'standard', headSha: sha }), /sample-check at least one command or one key file/)
  assert.equal(hostVerifyReuseHint({ state: { settings: { ...base.settings, reviewReuseHostVerify: false } }, item: base.item, depth: 'standard', headSha: sha }), '')
  assert.equal(hostVerifyReuseHint({ state: { settings: base.settings }, item: base.item, depth: 'deep', headSha: sha }), '')
  assert.equal(hostVerifyReuseHint({ state: { settings: base.settings }, item: base.item, depth: 'light', headSha: sha }), '')
  assert.equal(hostVerifyReuseHint({ state: { settings: base.settings }, item: base.item, depth: 'standard', headSha: 'b'.repeat(40) }), '')
  const uncovered = reuseState({ sha, expected: ['npm test', 'npm run lint'] })
  assert.equal(hostVerifyReuseHint({ state: { settings: uncovered.settings }, item: uncovered.item, depth: 'standard', headSha: sha }), '')
  const failed = reuseState({ sha, commands: [{ command: 'npm test', exitCode: 1 }] })
  assert.equal(hostVerifyReuseHint({ state: { settings: failed.settings }, item: failed.item, depth: 'standard', headSha: sha }), '')
  const allowed = reuseState({ sha, commands: [{ command: 'npm test', exitCode: 1, allowedFailure: true }] })
  assert.match(hostVerifyReuseHint({ state: { settings: allowed.settings }, item: allowed.item, depth: 'standard', headSha: sha }), /Standard-review reuse/)
})

test('reviewRequestMessageWithHead probes HEAD only when reuse can apply', async () => {
  const sha = 'a'.repeat(40)
  const base = reuseState({ sha })
  let reads = 0
  const readHead = async () => { reads += 1; return sha }

  const off = await reviewRequestMessageWithHead({ settings: { ...base.settings, reviewReuseHostVerify: false } }, base.item, null, base.item.resolvedReview, { readHead })
  assert.equal(reads, 0)
  assert.doesNotMatch(off, /Standard-review reuse/)

  const deep = await reviewRequestMessageWithHead({ settings: base.settings }, { ...base.item, resolvedReview: { depth: 'deep', profile: 'code' } }, null, { depth: 'deep', profile: 'code' }, { readHead })
  assert.equal(reads, 0)
  assert.doesNotMatch(deep, /Standard-review reuse/)

  const on = await reviewRequestMessageWithHead({ settings: base.settings }, base.item, null, base.item.resolvedReview, { readHead })
  assert.equal(reads, 1)
  assert.match(on, /Standard-review reuse/)
  assert.match(on, /hostVerified:aaaaaaa\b/)
})

test('run report surfaces dispatchSuppressed from orchestrator metrics', () => {
  const state = {
    runId: 'run-pr6',
    phase: 'finalized',
    objective: 'PR-6 report',
    acceptanceCriteria: [],
    constraints: [],
    items: [],
    escalations: [],
    events: [],
    orchestratorMetrics: { reconcilePasses: 2, reconcileDurationMs: 5, dispatchSuppressed: 3 },
  }
  const markdown = renderReportMarkdown(state, { pass: true, itemGates: [], teamFailures: [] })
  assert.match(markdown, /Dispatches suppressed by the concurrency governor: 3/)
})
