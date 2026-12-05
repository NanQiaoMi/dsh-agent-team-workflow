/**
 * P3 review critical path (ADR-029): host-verify reuse on by default, early
 * downstream start, low-risk auto-approval, and plan-time reviewer fan-out.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { actionableWorkFor } from '../lib/actionable.js'
import { DEFAULT_SETTINGS, resolveSettings, runSettings } from '../lib/config.js'
import { createOrchestrator } from '../lib/orchestrator.js'
import { reviewRequestMessage } from '../lib/protocol.js'
import { createStore } from '../lib/store.js'
import { buildTools } from '../lib/tools.js'
import * as W from '../lib/workflow.js'
import { provisionWorktrees } from '../lib/worktree-manager.js'
import { bridgeTeam } from './support/team-bridge.mjs'

const NOW = '2026-12-02T00:00:00.000Z'
const VERIFY = 'node --test test/*.test.mjs'

function item(overrides = {}) {
  return {
    id: 'W1',
    subject: 'Implement the core module',
    owner: 'impl',
    role: 'implementer',
    complexity: 'normal',
    writeScopes: ['src/core/'],
    blockedBy: [],
    definitionOfDone: ['module exports run()'],
    needsReview: true,
    reviewers: ['rev'],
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
    runId: 'run-p3',
    teamId: 'session-lead',
    objective: 'P3',
    acceptanceCriteria: ['done'],
    constraints: [],
    settings,
    items,
    actor: 'lead',
    now: NOW,
  })
}

function hostVerified(ok = true, sha = 'a'.repeat(40)) {
  return { ok, sha, commands: [{ command: VERIFY, exitCode: ok ? 0 : 1 }] }
}

function report(overrides = {}) {
  return {
    summary: 'Did the work.',
    files: ['src/core/run.js'],
    commands: [{ command: VERIFY, exitCode: 0, note: 'pass' }],
    evidence: ['4 passing'],
    openQuestions: [],
    risks: [],
    deviation: null,
    hostVerified: hostVerified(),
    ...overrides,
  }
}

test('P3 switches: all default on since P6-d (ADR-048), stay reversible and are frozen into the run', () => {
  assert.equal(DEFAULT_SETTINGS.reviewReuseHostVerify, true)
  assert.equal(DEFAULT_SETTINGS.earlyDownstreamStart, true)
  assert.equal(DEFAULT_SETTINGS.autoApproveLowRisk, true)
  assert.equal(DEFAULT_SETTINGS.reviewerFanout, 2)
  const defaults = runSettings(resolveSettings({}))
  assert.deepEqual(
    [defaults.earlyDownstreamStart, defaults.autoApproveLowRisk, defaults.reviewerFanout],
    [true, true, 2],
  )
  const resolved = resolveSettings({ reviewReuseHostVerify: false, earlyDownstreamStart: true, autoApproveLowRisk: true, reviewerFanout: 9 })
  assert.equal(resolved.reviewReuseHostVerify, false)
  assert.equal(resolved.reviewerFanout, 4, 'fan-out is clamped to 1..4')
  const frozen = runSettings(resolved)
  assert.deepEqual(
    [frozen.reviewReuseHostVerify, frozen.earlyDownstreamStart, frozen.autoApproveLowRisk, frozen.reviewerFanout],
    [false, true, true, 4],
  )
  const rolledBack = runSettings(resolveSettings({ earlyDownstreamStart: false, autoApproveLowRisk: false, reviewerFanout: 1 }))
  assert.deepEqual(
    [rolledBack.earlyDownstreamStart, rolledBack.autoApproveLowRisk, rolledBack.reviewerFanout],
    [false, false, 1],
    'the pre-P6-d review flow stays reachable',
  )
})

test('standard reviews get the host-verify reuse hint by default when the snapshot matches HEAD', () => {
  const settings = { ...runSettings(resolveSettings({})), gitVerifyCommands: [VERIFY] }
  const state = run([item()], settings)
  const target = state.items[0]
  W.applyReport(state, { itemId: 'W1', caller: 'impl', report: report(), now: NOW, settings })
  const risk = { depth: 'standard', profile: 'code', reasons: ['default-standard'] }
  const matching = reviewRequestMessage(state, target, null, risk, { headSha: 'a'.repeat(40) })
  assert.match(matching, /Standard-review reuse: host snapshot aaaaaaa matches the current HEAD/)
  const moved = reviewRequestMessage(state, target, null, risk, { headSha: 'b'.repeat(40) })
  assert.doesNotMatch(moved, /Standard-review reuse/, 'a moved HEAD must not reuse the snapshot')
  const off = run([item()], { ...settings, reviewReuseHostVerify: false })
  W.applyReport(off, { itemId: 'W1', caller: 'impl', report: report(), now: NOW, settings: off.settings })
  assert.doesNotMatch(reviewRequestMessage(off, off.items[0], null, risk, { headSha: 'a'.repeat(40) }), /Standard-review reuse/)
})

test('earlyDownstreamStart unlocks a downstream item only while upstream is in review with a passing host verify', () => {
  for (const early of [false, true]) {
    const settings = { earlyDownstreamStart: early }
    const state = run([
      item({ id: 'U1', owner: 'a', writeScopes: ['src/u/'] }),
      item({ id: 'D1', owner: 'b', writeScopes: ['docs/'], blockedBy: ['U1'] }),
    ], settings)
    const [upstream, downstream] = state.items
    assert.equal(W.dependenciesAllowStart(state, downstream), false, 'a pending upstream never unlocks')

    upstream.status = W.ITEM_STATUS.IN_REVIEW
    upstream.report = report({ hostVerified: hostVerified(false) })
    assert.equal(W.dependenciesAllowStart(state, downstream), false, 'a failing host verify never unlocks')

    upstream.report = report()
    assert.equal(W.dependenciesAllowStart(state, downstream), early)
    assert.deepEqual(W.earlyStartDependencies(state, downstream).map((entry) => entry.id), early ? ['U1'] : [])
    assert.deepEqual(actionableWorkFor(state, 'b').owned, early ? ['D1'] : [])

    // Reporting still waits for approval, with guidance that matches the mode.
    assert.throws(
      () => W.applyReport(state, { itemId: 'D1', caller: 'b', report: report({ files: ['docs/api.md'] }), now: NOW, settings }),
      (error) => error.code === 'WORKFLOW_DEPENDENCY_NOT_APPROVED' && (early ? /DEPENDENCY_APPROVED/ : /not approved yet/).test(error.message),
    )

    upstream.status = W.ITEM_STATUS.APPROVED
    assert.equal(W.dependenciesAllowStart(state, downstream), true)
    assert.deepEqual(W.earlyStartDependencies(state, downstream), [], 'approved upstreams are not early-start sources')
  }
})

test('autoApproveLowRisk approves a light, host-verified first report and the gate accepts it', () => {
  const settings = { autoApproveLowRisk: true, defaultReviewDepth: 'auto' }
  const state = run([item({ id: 'D1', complexity: 'trivial', writeScopes: ['README.md'] })], settings)
  const outcome = W.applyReport(state, { itemId: 'D1', caller: 'impl', report: report({ files: ['README.md'] }), now: NOW, settings })
  assert.equal(outcome.item.status, W.ITEM_STATUS.APPROVED)
  assert.equal(outcome.item.approvedBy, 'host:low-risk')
  assert.equal(outcome.review, null, 'no peer review is opened')
  assert.equal(W.isAutoApproved(outcome.item), true)
  assert.equal(state.events.some((event) => event.type === 'item/auto-approved'), true)
  const gates = W.evaluateGates(state, { settings: { ...settings, requireReviewEvidence: true } })
  const itemGate = JSON.stringify(gates)
  assert.doesNotMatch(itemGate, /review not approved by/)
  assert.match(itemGate, /approved without peer review by the low-risk host path/)
})

test('autoApproveLowRisk keeps peer review for risky, unverified, re-reviewed or opted-out reports', () => {
  const cases = [
    { name: 'switch off', settings: { autoApproveLowRisk: false }, item: { complexity: 'trivial' }, report: { files: ['README.md'] } },
    { name: 'normal code item', settings: { autoApproveLowRisk: true }, item: {}, report: { files: ['src/core/run.js'] } },
    { name: 'high-risk file', settings: { autoApproveLowRisk: true }, item: { complexity: 'trivial', writeScopes: ['src/auth/'] }, report: { files: ['src/auth/token.js'] } },
    { name: 'host verify failed', settings: { autoApproveLowRisk: true }, item: { complexity: 'trivial' }, report: { files: ['README.md'], hostVerified: hostVerified(false) } },
    { name: 'no host verify', settings: { autoApproveLowRisk: true }, item: { complexity: 'trivial' }, report: { files: ['README.md'], hostVerified: undefined } },
    { name: 'explicit light depth', settings: { autoApproveLowRisk: true }, item: { reviewDepth: 'light' }, report: { files: ['src/core/run.js'] } },
  ]
  for (const entry of cases) {
    const state = run([item({ id: 'X1', writeScopes: ['README.md', 'src/'], ...entry.item })], entry.settings)
    const outcome = W.applyReport(state, { itemId: 'X1', caller: 'impl', report: report(entry.report), now: NOW, settings: entry.settings })
    assert.equal(outcome.item.status, W.ITEM_STATUS.IN_REVIEW, entry.name)
    assert.equal(W.isAutoApproved(outcome.item), false, entry.name)
  }

  // A rework report never skips the reviewer who already looked at it.
  const settings = { autoApproveLowRisk: true }
  const state = run([item({ id: 'R1', complexity: 'trivial', writeScopes: ['README.md'] })], settings)
  const target = state.items[0]
  target.reviews.push({ id: 'rv-1', round: 1, reviewer: 'rev', status: 'submitted', verdict: 'request_changes', findings: [], reportSeq: 0 })
  const outcome = W.applyReport(state, { itemId: 'R1', caller: 'impl', report: report({ files: ['README.md'] }), now: NOW, settings })
  assert.equal(outcome.item.status, W.ITEM_STATUS.IN_REVIEW)
})

test('reviewerFanout splits one reviewer’s same-wave items and keeps later waves on the original reviewer', () => {
  const items = [
    item({ id: 'fix-normalize', owner: 'worker-a', reviewers: ['reviewer'], writeScopes: ['src/normalize.js'] }),
    item({ id: 'add-summarize', owner: 'worker-b', reviewers: ['reviewer'], writeScopes: ['src/summarize.js'] }),
    item({ id: 'docs-api', owner: 'worker-a', reviewers: ['reviewer'], writeScopes: ['README.md'], blockedBy: ['fix-normalize', 'add-summarize'] }),
  ]
  assert.deepEqual(W.fanOutReviewers(items, 1), { items, added: [] })
  const split = W.fanOutReviewers(items, 2)
  const byId = Object.fromEntries(split.items.map((entry) => [entry.id, entry.reviewers]))
  assert.deepEqual(byId, { 'add-summarize': ['reviewer'], 'fix-normalize': ['reviewer-2'], 'docs-api': ['reviewer'] })
  assert.deepEqual(split.added, [{ name: 'reviewer-2', from: 'reviewer' }])
  assert.deepEqual(items[1].reviewers, ['reviewer'], 'input items are not mutated')

  // An existing member name is never taken over.
  const taken = W.fanOutReviewers([
    item({ id: 'A', owner: 'reviewer-2', reviewers: ['reviewer'], writeScopes: ['a/'] }),
    item({ id: 'B', owner: 'x', reviewers: ['reviewer'], writeScopes: ['b/'] }),
  ], 2)
  assert.deepEqual(taken.added, [])
  assert.equal(W.validatePlan({ objective: 'o', acceptanceCriteria: ['a'], constraints: [], items: split.items }, { maxParallelItems: 4 }).errors.length, 0)
})

// ---------------------------------------------------------------------------
// Orchestrator and worktree integration
// ---------------------------------------------------------------------------

function createHarness(cwd, extraMembers = []) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const members = [{ name: 'lead', role: 'lead', id: lead.id, status: 'running' }, ...extraMembers]
  const messages = []
  const tasks = []
  let taskNumber = 0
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
    async sendMessage(caller, request) {
      messages.push({ from: caller.id, target: request.target, text: request.content[0]?.text ?? '' })
      return { messageId: `msg-${messages.length}` }
    },
    async createTask(caller, request) {
      taskNumber += 1
      const task = { id: `task-${taskNumber}`, revision: 1, subject: request.subject, status: 'pending', blockedBy: [...(request.blockedBy ?? [])], writeScopes: [...(request.writeScopes ?? [])] }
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
      if (!task) throw new Error(`task ${request.taskId} not found`)
      task.revision += 1
      if (request.action === 'claim') task.status = 'in_progress'
      if (request.action === 'complete') task.status = 'completed'
      return { ...task, ready: true, writeScopeWarnings: [] }
    },
  }
  const ctx = {
    agentTeams,
    agents: { list: () => [lead], get: (id) => (id === lead.id ? lead : { id }) },
    workingDirectory: { get: () => cwd },
    logger: { warn: () => {}, debug: () => {} },
  }
  return { ctx: bridgeTeam(ctx), lead, members, messages }
}

async function withDir(prefix, fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

test('orchestrator dispatches an early start once, stays quiet while upstream is in review, then releases the worker', () => {
  return withDir('p3-orch-', async (cwd) => {
    const harness = createHarness(cwd, [
      { name: 'worker-1', role: 'teammate', id: 'session-w1', status: 'running' },
      { name: 'worker-2', role: 'teammate', id: 'session-w2', status: 'inactive' },
      { name: 'rev-1', role: 'teammate', id: 'session-rev', status: 'running' },
    ])
    const settings = resolveSettings({ autoOrchestrate: true, earlyDownstreamStart: true })
    const store = createStore({ ctx: harness.ctx, settings })
    const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: 'test', orchestrator })
    await tools.find((tool) => tool.name === 'team_flow_plan').execute({
      objective: 'Early start',
      acceptance_criteria: ['Done'],
      items: [
        { id: 'W1', subject: 'Upstream', owner: 'worker-1', reviewers: ['rev-1'], write_scopes: ['src/a/'], definition_of_done: ['W1'] },
        { id: 'W2', subject: 'Downstream', owner: 'worker-2', reviewers: ['rev-1'], blocked_by: ['W1'], write_scopes: ['src/b/'], definition_of_done: ['W2'] },
      ],
    }, { agent: harness.lead, signal: new AbortController().signal })

    // The plan itself sends staffing briefs; count only orchestrator dispatches.
    const afterPlan = harness.messages.length
    const toWorker2 = () => harness.messages.slice(afterPlan).filter((message) => message.target === 'worker-2')
    await orchestrator.reconcile(harness.lead, { force: true })
    assert.equal(toWorker2().length, 0, 'a pending upstream never unlocks the downstream')

    await store.mutateState(harness.lead, (current) => {
      const upstream = W.findItem(current, 'W1')
      upstream.status = W.ITEM_STATUS.IN_REVIEW
      upstream.report = report({ files: ['src/a/x.js'] })
      return current
    })
    await orchestrator.reconcile(harness.lead, { force: true })
    assert.equal(toWorker2().length, 1)
    assert.match(toWorker2()[0].text, /AUTO_DISPATCH.*W2/)
    assert.match(toWorker2()[0].text, /Early start: upstream W1 is still in review/)

    await store.mutateState(harness.lead, (current) => {
      current.events.push({ at: NOW, type: 'test/noise', actor: 'test', detail: 'unrelated revision' })
      return current
    })
    await orchestrator.reconcile(harness.lead, { force: true })
    assert.equal(toWorker2().length, 1, 'the waiting worker is not re-woken on unrelated revisions')

    await store.mutateState(harness.lead, (current) => {
      W.findItem(current, 'W1').status = W.ITEM_STATUS.APPROVED
      return current
    })
    await orchestrator.reconcile(harness.lead, { force: true })
    assert.equal(toWorker2().length, 2)
    assert.match(toWorker2()[1].text, /\[DEPENDENCY_APPROVED\].*W2/)
  })
})

function gitExec(cwd, args) {
  return new Promise((resolvePromise) => {
    execFile('git', args, { cwd, timeout: 60_000, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolvePromise({ exitCode: error ? (Number.isInteger(error.code) ? error.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

async function git(cwd, args) {
  const result = await gitExec(cwd, args)
  assert.equal(result.exitCode, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

async function initRepo(dir) {
  const repo = join(dir, 'repo')
  await mkdir(repo)
  await git(dir, ['init', '-q', '-b', 'main', 'repo'])
  await git(repo, ['config', 'user.email', 'agentteam@example.test'])
  await git(repo, ['config', 'user.name', 'Agent Team'])
  await git(repo, ['config', 'commit.gpgsign', 'false'])
  await writeFile(join(repo, 'README.md'), '# demo\n')
  await writeFile(join(repo, '.gitignore'), '.agentteam/\n')
  await git(repo, ['add', '-A'])
  await git(repo, ['commit', '-q', '-m', 'initial'])
  return repo
}

for (const early of [true, false]) {
  test(`provisionWorktrees ${early ? 'merges an in-review upstream branch into an early-started' : 'does not provision a blocked'} downstream worktree`, () => {
    return withDir('p3-wt-', async (dir) => {
      const repo = await initRepo(dir)
      const harness = createHarness(repo, [
        { name: 'worker1', role: 'teammate', id: 'session-w1', status: 'running' },
        { name: 'worker2', role: 'teammate', id: 'session-w2', status: 'running' },
      ])
      const settings = resolveSettings({ gitEnabled: true, gitBaseBranch: 'main', worktreeIsolation: 'parallel', autoWorktree: true, earlyDownstreamStart: early, artifactsDir: '.agentteam' })
      const store = createStore({ ctx: harness.ctx, settings })
      const state = run([
        item({ id: 'U1', owner: 'worker1', reviewers: ['reviewer1'], writeScopes: ['src/U1/'] }),
        item({ id: 'D1', owner: 'worker2', reviewers: ['reviewer1'], writeScopes: ['src/D1/'], blockedBy: ['U1'] }),
      ], settings)
      state.git = { ...(state.git ?? {}), branch: 'agentteam/p3-early', base: 'main', remote: 'origin' }
      await store.writeState(harness.lead, state)
      await git(repo, ['branch', 'agentteam/p3-early'])

      const first = await provisionWorktrees({ cwd: repo, state: await store.readState(harness.lead), itemIds: ['U1'], agent: harness.lead, store })
      assert.equal(first.provisioned.length, 1, JSON.stringify(first.failures))
      const upstreamPath = first.provisioned[0].absolute
      await mkdir(join(upstreamPath, 'src', 'U1'), { recursive: true })
      await writeFile(join(upstreamPath, 'src', 'U1', 'api.js'), 'export const api = 1\n')
      await git(upstreamPath, ['add', '-A'])
      await git(upstreamPath, ['commit', '-q', '-m', 'U1 work'])
      await store.mutateState(harness.lead, (current) => {
        const upstream = W.findItem(current, 'U1')
        upstream.status = W.ITEM_STATUS.IN_REVIEW
        upstream.report = report({ files: ['src/U1/api.js'] })
        return current
      })

      const second = await provisionWorktrees({ cwd: repo, state: await store.readState(harness.lead), agent: harness.lead, store })
      assert.deepEqual(second.failures, [])
      const persisted = W.findItem(await store.readState(harness.lead), 'D1')
      if (!early) {
        assert.equal(second.provisioned.length, 0)
        assert.equal(persisted.git?.worktreePath, undefined)
        return
      }
      assert.deepEqual(second.provisioned.map((entry) => entry.id), ['D1'])
      await access(join(persisted.git.worktreePath, 'src', 'U1', 'api.js'))
      assert.deepEqual(persisted.git.earlyStartFrom, ['U1'])
      assert.equal(persisted.git.worktreeBaseSha, null, 'an early-started worktree must always presync before merging')
    })
  })
}

test('team_flow_plan applies reviewerFanout to the persisted run and reports it', () => {
  return withDir('p3-plan-', async (cwd) => {
    const harness = createHarness(cwd)
    const settings = resolveSettings({ reviewerFanout: 2 })
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: 'test' })
    const result = await tools.find((tool) => tool.name === 'team_flow_plan').execute({
      objective: 'Fan out',
      acceptance_criteria: ['Done'],
      items: [
        { id: 'A1', subject: 'A', owner: 'worker-a', reviewers: ['reviewer'], write_scopes: ['src/a/'], definition_of_done: ['A'] },
        { id: 'B1', subject: 'B', owner: 'worker-b', reviewers: ['reviewer'], write_scopes: ['src/b/'], definition_of_done: ['B'] },
      ],
    }, { agent: harness.lead, signal: new AbortController().signal })
    const state = await store.readState(harness.lead)
    assert.deepEqual(state.items.map((entry) => entry.reviewers), [['reviewer'], ['reviewer-2']])
    assert.equal(state.settings.reviewerFanout, 2)
    assert.equal(result.warnings.some((warning) => warning.includes('reviewerFanout: added reviewer-2')), true)
  })
})
