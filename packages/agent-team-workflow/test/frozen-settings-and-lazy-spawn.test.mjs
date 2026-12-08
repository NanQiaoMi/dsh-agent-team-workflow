import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveSettings, runSettings } from '../lib/config.js'
import { createOrchestrator } from '../lib/orchestrator.js'
import { checkLiveBudgetBreaker } from '../lib/orchestrator/pass-guards.js'
import { createStore } from '../lib/store.js'
import { buildTools } from '../lib/tools.js'
import * as W from '../lib/workflow.js'
import { bridgeTeam } from './support/team-bridge.mjs'

const NOW = '2026-12-08T00:00:00.000Z'

async function withWorkspace(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'atw-frozen-lazy-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

function createHarness(cwd, { addSpawnedToRoster = false, extraMembers = [] } = {}) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const members = [
    { name: 'lead', role: 'lead', id: lead.id, status: 'running' },
    ...extraMembers,
  ]
  const messages = []
  const spawns = []

  const agentTeams = {
    tryMembership(agent) {
      const found = members.find((m) => m.id === agent?.id)
      return found ? { root: lead, id: agent.id, name: found.name, role: found.role } : undefined
    },
    membership(agent) {
      const m = this.tryMembership(agent)
      if (!m) throw new Error(`unknown member ${agent?.id}`)
      return m
    },
    listMembers() {
      return members.map((m) => ({ ...m, diagnostics: [] }))
    },
    async sendMessage(_caller, request) {
      messages.push({ target: request.target, text: request.content?.[0]?.text ?? '' })
      return { messageId: `msg-${messages.length}` }
    },
    async spawnTeammate(_caller, request) {
      const record = {
        name: request.name,
        description: request.description,
        prompt: request.prompt?.[0]?.text ?? '',
        context: request.context,
        provider: request.provider,
      }
      spawns.push(record)
      if (addSpawnedToRoster && !members.some((m) => m.name === request.name)) {
        members.push({ name: request.name, role: 'teammate', id: `session-${request.name}`, status: 'inactive' })
      }
      return { memberId: `session-${request.name}` }
    },
    listTasks() {
      return []
    },
  }

  const ctx = {
    agentTeams,
    agents: {
      list: () => [lead],
      get: (id) => (id === lead.id ? lead : undefined),
    },
    workingDirectory: { get: () => cwd },
    logger: { warn: () => {}, debug: () => {}, info: () => {} },
  }

  return { ctx: bridgeTeam(ctx), lead, members, messages, spawns }
}

function makeItem(id, owner, overrides = {}) {
  return {
    id,
    subject: `Task ${id}`,
    owner,
    role: 'implementer',
    writeScopes: [`src/${id}/`],
    blockedBy: [],
    definitionOfDone: [`${id} passes`],
    needsReview: true,
    reviewers: ['rev-1'],
    evidenceOptional: false,
    status: W.ITEM_STATUS.PENDING,
    taskId: null,
    report: null,
    reportSeq: 0,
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

function makeRunState({ runId = 'run-1', settings, frozenOverrides = {}, items = [] }) {
  const baseRun = runSettings(settings)
  return W.createRun({
    workflowVersion: W.WORKFLOW_VERSION,
    runId,
    teamId: 'session-lead',
    objective: 'Frozen settings and lazy spawn recovery test',
    acceptanceCriteria: ['verified'],
    constraints: [],
    settings: { ...baseRun, ...frozenOverrides },
    items,
    actor: 'lead',
    now: NOW,
  })
}

// ---------------------------------------------------------------------------
// 1. Frozen state.settings precedence: checkLiveBudgetBreaker
// ---------------------------------------------------------------------------

test('checkLiveBudgetBreaker prefers frozen state.settings token budgets over global settings', async () => {
  const lead = { id: 'session-lead' }
  const members = [{ name: 'lead', role: 'lead', id: lead.id }]
  const usage = {
    totals: { uncachedInputTokens: 1200, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 },
    members: {
      'worker-1': { uncachedInputTokens: 1200, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
  }

  // Case A: global budgets disabled (0), frozen state.settings enforces run budget = 1000
  const noticesA = []
  const resA = await checkLiveBudgetBreaker({
    root: lead,
    teamId: 'team-a',
    state: { settings: { tokenBudgetPerRun: 1000, tokenBudgetPerMember: 0 } },
    stateRev: 1,
    settings: resolveSettings({ tokenBudgetPerRun: 0, tokenBudgetPerMember: 0 }),
    members,
    readUsage: () => usage,
    alreadySentForRev: () => false,
    markNotified: () => {},
    sendNotice: async (_root, target, msg) => {
      noticesA.push({ target, msg })
      return true
    },
  })
  assert.equal(resA?.budgetExceeded, true, 'frozen tokenBudgetPerRun must trigger breaker when global is 0')
  assert.equal(noticesA.length, 1)
  assert.match(noticesA[0].msg, /budget 1000/)

  // Case B: global budget strict (1000), frozen state.settings raises run & member budget to 5000
  const noticesB = []
  const resB = await checkLiveBudgetBreaker({
    root: lead,
    teamId: 'team-b',
    state: { settings: { tokenBudgetPerRun: 5000, tokenBudgetPerMember: 5000 } },
    stateRev: 1,
    settings: resolveSettings({ tokenBudgetPerRun: 1000, tokenBudgetPerMember: 1000 }),
    members,
    readUsage: () => usage,
    alreadySentForRev: () => false,
    markNotified: () => {},
    sendNotice: async (_root, target, msg) => {
      noticesB.push({ target, msg })
      return true
    },
  })
  assert.equal(resB, null, 'higher frozen budget must take precedence over stricter global budget')
  assert.equal(noticesB.length, 0)

  // Case C: global member budget disabled (0), frozen state.settings enforces member budget = 1000
  const noticesC = []
  const resC = await checkLiveBudgetBreaker({
    root: lead,
    teamId: 'team-c',
    state: { settings: { tokenBudgetPerRun: 0, tokenBudgetPerMember: 1000 } },
    stateRev: 1,
    settings: resolveSettings({ tokenBudgetPerRun: 0, tokenBudgetPerMember: 0 }),
    members,
    readUsage: () => usage,
    alreadySentForRev: () => false,
    markNotified: () => {},
    sendNotice: async (_root, target, msg) => {
      noticesC.push({ target, msg })
      return true
    },
  })
  assert.equal(resC?.budgetExceeded, true, 'frozen tokenBudgetPerMember must trigger breaker when global is 0')
  assert.match(noticesC[0].msg, /member "worker-1" used 1500 tokens \(budget 1000\)/)
})

// ---------------------------------------------------------------------------
// 2. Frozen state.settings precedence: report-tool.js
// ---------------------------------------------------------------------------

test('report-tool honors frozen state.settings overrides (strictScopes, preReportCheck, hostVerifyOnReport, lazyStaffing)', () => {
  return withWorkspace(async (cwd) => {
    const worker1 = { id: 'session-w1', session: { id: 'session-w1' } }
    const harness = createHarness(cwd, {
      extraMembers: [{ name: 'worker-1', role: 'teammate', id: worker1.id, status: 'running' }],
    })
    const globalSettings = resolveSettings({
      writeArtifacts: false,
      autoOrchestrate: true,
      autoNotify: true,
      preReportCheck: true,
      strictScopes: false,
      lazyStaffing: false,
      hostVerifyOnReport: true,
      gitVerifyCommands: ['exit 1'],
    })
    const store = createStore({ ctx: harness.ctx, settings: globalSettings })
    const tools = buildTools({ ctx: harness.ctx, settings: globalSettings, store, version: 'test' })
    const reportTool = tools.find((t) => t.name === 'team_flow_report')

    // Subcase 1: frozen strictScopes=true blocks out-of-scope file even though global strictScopes=false;
    // frozen hostVerifyOnReport=false skips the global failing gitVerifyCommands.
    await store.writeState(
      harness.lead,
      makeRunState({
        runId: 'run-strict',
        settings: globalSettings,
        frozenOverrides: { strictScopes: true, hostVerifyOnReport: false, lazyStaffing: true },
        items: [makeItem('W1', 'worker-1', { writeScopes: ['src/W1/'] })],
      }),
    )

    await assert.rejects(
      () =>
        reportTool.execute(
          {
            item_id: 'W1',
            summary: 'Touched outside scope',
            files: ['src/other/file.js'],
            commands: [{ command: 'npm test', exit_code: 0 }],
            evidence: ['ok'],
          },
          { agent: worker1, signal: new AbortController().signal },
        ),
      /outside declared writeScopes/,
      'frozen strictScopes=true must reject out-of-scope report even when global strictScopes=false',
    )

    // In-scope report succeeds (frozen hostVerifyOnReport=false bypassed global failing verify command)
    // and emits lazyReviewerHint because frozen lazyStaffing=true overrides global lazyStaffing=false.
    const reported = await reportTool.execute(
      {
        item_id: 'W1',
        summary: 'Implemented W1',
        files: ['src/W1/index.js'],
        commands: [{ command: 'npm test', exit_code: 0 }],
        evidence: ['tests pass'],
      },
      { agent: worker1, signal: new AbortController().signal },
    )
    assert.equal(reported.status, W.ITEM_STATUS.IN_REVIEW)
    assert.equal(reported.host_verified, null, 'frozen hostVerifyOnReport=false must skip host verification')
    assert.ok(
      reported.sync_warnings.some((w) => w.includes('lazyStaffing is on')),
      `frozen lazyStaffing=true must emit lazyReviewerHint, got: ${JSON.stringify(reported.sync_warnings)}`,
    )

    // Subcase 2: frozen preReportCheck=false allows non-zero command exit code without deviation
    // even when global preReportCheck=true.
    await store.writeState(
      harness.lead,
      makeRunState({
        runId: 'run-no-prereport',
        settings: globalSettings,
        frozenOverrides: { preReportCheck: false, hostVerifyOnReport: false },
        items: [makeItem('W2', 'worker-1', { writeScopes: ['src/W2/'] })],
      }),
    )
    const reported2 = await reportTool.execute(
      {
        item_id: 'W2',
        summary: 'Reported with preReportCheck disabled in state.settings',
        files: ['src/W2/index.js'],
        commands: [{ command: 'npm test', exit_code: 1 }],
        evidence: ['known flaky'],
      },
      { agent: worker1, signal: new AbortController().signal },
    )
    assert.equal(reported2.status, W.ITEM_STATUS.IN_REVIEW)
  })
})

// ---------------------------------------------------------------------------
// 3. Frozen state.settings precedence: review-tools.js
// ---------------------------------------------------------------------------

test('review-tools honors frozen state.settings overrides (nitTolerance, lazyStaffing, gitEnabled)', () => {
  return withWorkspace(async (cwd) => {
    const worker1 = { id: 'session-w1', session: { id: 'session-w1' } }
    const rev1 = { id: 'session-r1', session: { id: 'session-r1' } }
    const harness = createHarness(cwd, {
      extraMembers: [
        { name: 'worker-1', role: 'teammate', id: worker1.id, status: 'inactive' },
        { name: 'rev-1', role: 'teammate', id: rev1.id, status: 'running' },
      ],
    })

    // Case A: global nitTolerance=true, frozen state.settings.nitTolerance=false -> pure-nit request_changes allowed
    const globalStrictNit = resolveSettings({
      writeArtifacts: false,
      autoOrchestrate: true,
      autoNotify: true,
      nitTolerance: true,
      lazyStaffing: false,
      gitEnabled: true,
      worktreeIsolation: 'parallel',
      autoMergeWorktree: true,
    })
    const storeA = createStore({ ctx: harness.ctx, settings: globalStrictNit })
    const toolsA = buildTools({ ctx: harness.ctx, settings: globalStrictNit, store: storeA, version: 'test' })
    const submitA = toolsA.find((t) => t.name === 'team_flow_review_submit')
    const respondA = toolsA.find((t) => t.name === 'team_flow_review_respond')

    const stateA = makeRunState({
      runId: 'run-nit-off',
      settings: globalStrictNit,
      frozenOverrides: { nitTolerance: false, lazyStaffing: true, gitEnabled: false, autoMergeWorktree: false, hostVerifyOnReport: false },
      items: [makeItem('W1', 'worker-1', { reviewers: ['rev-1', 'rev-2'] })],
    })
    W.applyReport(stateA, {
      itemId: 'W1',
      caller: 'worker-1',
      report: { summary: 'done', files: ['src/W1/a.js'], commands: [{ command: 'npm test', exitCode: 0 }], evidence: ['ok'] },
      now: NOW,
      settings: stateA.settings,
    })
    await storeA.writeState(harness.lead, stateA)

    const nitAllowed = await submitA.execute(
      {
        item_id: 'W1',
        verdict: 'request_changes',
        summary: 'Style nit requested because frozen nitTolerance=false',
        findings: [{ severity: 'nit', claim: 'Rename variable foo to bar' }],
        evidence_checked: ['read src/W1/a.js'],
      },
      { agent: rev1, signal: new AbortController().signal },
    )
    assert.equal(nitAllowed.item_status, W.ITEM_STATUS.CHANGES_REQUESTED)

    // Respond with rev-2 absent from roster -> frozen lazyStaffing=true yields lazyReviewerHint
    // (remove rev-1 from roster first to verify respond's absent-reviewer hint reads frozen state.settings)
    harness.members.splice(harness.members.findIndex((m) => m.name === 'rev-1'), 1)
    const responded = await respondA.execute(
      {
        item_id: 'W1',
        responses: [{ finding_id: 'F1', state: 'fixed', evidence: 'renamed' }],
      },
      { agent: worker1, signal: new AbortController().signal },
    )
    assert.ok(
      responded.sync_warnings.some((w) => w.includes('lazyStaffing is on')),
      `team_flow_review_respond must use frozen lazyStaffing=true, got: ${JSON.stringify(responded.sync_warnings)}`,
    )

    // Case B: global nitTolerance=false, frozen state.settings.nitTolerance=true -> pure-nit request_changes rejected
    harness.members.push({ name: 'rev-1', role: 'teammate', id: rev1.id, status: 'running' })
    const globalLooseNit = resolveSettings({
      writeArtifacts: false,
      autoOrchestrate: true,
      nitTolerance: false,
      lazyStaffing: false,
    })
    const storeB = createStore({ ctx: harness.ctx, settings: globalLooseNit })
    const toolsB = buildTools({ ctx: harness.ctx, settings: globalLooseNit, store: storeB, version: 'test' })
    const submitB = toolsB.find((t) => t.name === 'team_flow_review_submit')

    const stateB = makeRunState({
      runId: 'run-nit-on',
      settings: globalLooseNit,
      frozenOverrides: { nitTolerance: true, lazyStaffing: true, parallelReviews: false },
      items: [makeItem('W1', 'worker-1', { reviewers: ['rev-1', 'rev-2'] })],
    })
    W.applyReport(stateB, {
      itemId: 'W1',
      caller: 'worker-1',
      report: { summary: 'done', files: ['src/W1/a.js'], commands: [{ command: 'npm test', exitCode: 0 }], evidence: ['ok'] },
      now: NOW,
      settings: stateB.settings,
    })
    await storeB.writeState(harness.lead, stateB)

    await assert.rejects(
      () =>
        submitB.execute(
          {
            item_id: 'W1',
            verdict: 'request_changes',
            summary: 'Only a nit',
            findings: [{ severity: 'nit', claim: 'Add trailing newline' }],
            evidence_checked: ['read src/W1/a.js'],
          },
          { agent: rev1, signal: new AbortController().signal },
        ),
      /all findings have "nit" severity.*approve_with_nits/,
      'frozen nitTolerance=true must reject pure-nit request_changes even when global nitTolerance=false',
    )

    // Approving rev-1 opens sequential review for absent rev-2 -> frozen lazyStaffing=true produces lazyReviewerHint
    const approved = await submitB.execute(
      {
        item_id: 'W1',
        verdict: 'approve',
        summary: 'LGTM',
        findings: [],
        evidence_checked: ['read src/W1/a.js'],
      },
      { agent: rev1, signal: new AbortController().signal },
    )
    assert.equal(approved.next_reviewer, 'rev-2')
    assert.ok(
      approved.sync_warnings.some((w) => w.includes('lazyStaffing is on')),
      `team_flow_review_submit must use frozen lazyStaffing=true, got: ${JSON.stringify(approved.sync_warnings)}`,
    )
  })
})

// ---------------------------------------------------------------------------
// 4. Lazy-spawn disappearance recovery (Track S1)
// ---------------------------------------------------------------------------

test('lazyStaffing vanished-spawn retries once on first timeout and escalates once on second timeout without spamming', () => {
  return withWorkspace(async (cwd) => {
    // addSpawnedToRoster: false simulates a spawn that never joins the roster
    const harness = createHarness(cwd, { addSpawnedToRoster: false })
    const settings = resolveSettings({
      writeArtifacts: false,
      autoOrchestrate: true,
      autoStaff: false,
      lazyStaffing: false, // verify frozen state.settings.lazyStaffing=true takes precedence too
      watchdogIntervalSeconds: 0,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    let fakeNow = 1_000_000
    const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings, now: () => fakeNow })

    await store.writeState(
      harness.lead,
      makeRunState({
        runId: 'run-lazy-vanish',
        settings,
        frozenOverrides: { lazyStaffing: true, lazySpawnTimeoutSeconds: 60 },
        items: [makeItem('W1', 'worker-1')],
      }),
    )

    // Pass 1 (t=0): initial lazy spawn
    const p1 = await orchestrator.reconcile(harness.lead)
    assert.equal(harness.spawns.length, 1, 'initial pass spawns worker-1 once')
    assert.equal(p1.actionsTaken.filter((a) => a.type === 'lazy-spawn-worker').length, 1)
    assert.equal(harness.messages.length, 0)

    // Pass 2 (t=+30s, before timeout): no retry, no escalation
    fakeNow += 30_000
    await orchestrator.reconcile(harness.lead)
    assert.equal(harness.spawns.length, 1, 'no retry before lazySpawnTimeoutSeconds')
    assert.equal(harness.messages.length, 0)

    // Pass 3 (t=+61s, first timeout): clears stale sentForRev/cooldown and retries spawn ONCE
    fakeNow += 31_000
    const p3 = await orchestrator.reconcile(harness.lead)
    assert.equal(harness.spawns.length, 2, 'first timeout must retry lazy spawn once')
    assert.ok(p3.actionsTaken.some((a) => a.type === 'lazy-spawn-retry' && a.target === 'worker-1'))
    assert.equal(harness.messages.length, 0, 'first timeout retries instead of escalating immediately')
    const afterRetryState = await store.readState(harness.lead)
    assert.ok(
      afterRetryState.events.some((e) => e.type === 'member/lazy-spawn-retry'),
      'first timeout must record member/lazy-spawn-retry audit event',
    )

    // Pass 4 (t=+90s, 29s after retry): still waiting on retry, no extra spawn or escalation
    fakeNow += 29_000
    await orchestrator.reconcile(harness.lead)
    assert.equal(harness.spawns.length, 2)
    assert.equal(harness.messages.length, 0)

    // Pass 5 (t=+122s, 61s after retry = second timeout): escalate ONCE to Lead
    fakeNow += 32_000
    const p5 = await orchestrator.reconcile(harness.lead)
    assert.equal(harness.spawns.length, 2, 'second timeout must not spawn a 3rd time')
    assert.equal(harness.messages.length, 1, 'second timeout must send one escalation notice to Lead')
    assert.equal(harness.messages[0].target, 'lead')
    assert.match(harness.messages[0].text, /\[LEAD_ARBITRATION_REQUIRED\]/)
    assert.match(harness.messages[0].text, /worker-1/)
    assert.ok(p5.actionsTaken.some((a) => a.type === 'lazy-spawn-timeout' && a.missingMember === 'worker-1'))

    const escalatedState = await store.readState(harness.lead)
    const timeoutEvents = escalatedState.events.filter((e) => e.type === 'member/lazy-spawn-timeout')
    assert.equal(timeoutEvents.length, 1, 'must record exactly one member/lazy-spawn-timeout event')

    // Pass 6 & 7 (much later, even after an unrelated rev bump): zero spam
    fakeNow += 120_000
    await orchestrator.reconcile(harness.lead)
    await store.mutateState(harness.lead, (s) => {
      s.updatedAt = new Date(fakeNow).toISOString()
      return s
    })
    fakeNow += 120_000
    await orchestrator.reconcile(harness.lead)
    assert.equal(harness.spawns.length, 2, 'must never spawn again after escalation')
    assert.equal(harness.messages.length, 1, 'must never spam Lead after escalation')
    const finalState = await store.readState(harness.lead)
    assert.equal(
      finalState.events.filter((e) => e.type === 'member/lazy-spawn-timeout').length,
      1,
      'must not duplicate member/lazy-spawn-timeout event',
    )
  })
})

test('lazy-spawn timeout clears cooldowns (<30s timeout) for reviewers and stops escalating if member joins after retry', () => {
  return withWorkspace(async (cwd) => {
    const worker1 = { id: 'session-w1', session: { id: 'session-w1' } }
    const harness = createHarness(cwd, {
      addSpawnedToRoster: false,
      extraMembers: [{ name: 'worker-1', role: 'teammate', id: worker1.id, status: 'inactive' }],
    })
    const settings = resolveSettings({
      writeArtifacts: false,
      autoOrchestrate: true,
      autoStaff: false,
      lazyStaffing: true,
      watchdogIntervalSeconds: 0,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    let fakeNow = 2_000_000
    const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings, now: () => fakeNow })

    const state = makeRunState({
      runId: 'run-lazy-rev',
      settings,
      frozenOverrides: { lazyStaffing: true, lazySpawnTimeoutSeconds: 15 },
      items: [makeItem('W1', 'worker-1', { reviewers: ['rev-1'] })],
    })
    W.applyReport(state, {
      itemId: 'W1',
      caller: 'worker-1',
      report: { summary: 'done', files: ['src/W1/a.js'], commands: [{ command: 'npm test', exitCode: 0 }], evidence: ['ok'] },
      now: NOW,
      settings: state.settings,
    })
    await store.writeState(harness.lead, state)

    // Initial reviewer spawn
    await orchestrator.reconcile(harness.lead)
    assert.equal(harness.spawns.length, 1)
    assert.equal(harness.spawns[0].name, 'rev-1')

    // After 16s (< 30s COOLDOWN_MS, > 15s lazySpawnTimeoutSeconds): retry succeeds even inside 30s cooldown
    fakeNow += 16_000
    await orchestrator.reconcile(harness.lead)
    assert.equal(harness.spawns.length, 2, 'retry must proceed even when lazySpawnTimeoutSeconds < COOLDOWN_MS')

    // Now rev-1 joins the roster!
    harness.members.push({ name: 'rev-1', role: 'teammate', id: 'session-rev-1', status: 'running' })
    fakeNow += 20_000
    await orchestrator.reconcile(harness.lead)
    assert.equal(harness.messages.length, 0, 'no timeout escalation once reviewer joins roster')
    assert.equal(orchestrator.trackedSizes().lazySpawns, 0, 'lazySpawnTracker cleared once reviewer joins roster')
  })
})

test('lazySpawnTimeoutSeconds: 0 disables vanished-spawn retry and Lead escalation', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd, { addSpawnedToRoster: false })
    const settings = resolveSettings({
      writeArtifacts: false,
      autoOrchestrate: true,
      autoStaff: false,
      lazyStaffing: true,
      watchdogIntervalSeconds: 0,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    let fakeNow = 3_000_000
    const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings, now: () => fakeNow })

    await store.writeState(
      harness.lead,
      makeRunState({
        runId: 'run-lazy-disabled',
        settings,
        frozenOverrides: { lazyStaffing: true, lazySpawnTimeoutSeconds: 0 },
        items: [makeItem('W1', 'worker-1')],
      }),
    )

    await orchestrator.reconcile(harness.lead)
    assert.equal(harness.spawns.length, 1)

    fakeNow += 600_000
    await orchestrator.reconcile(harness.lead)
    fakeNow += 600_000
    await orchestrator.reconcile(harness.lead)

    assert.equal(harness.spawns.length, 1, 'lazySpawnTimeoutSeconds=0 must not retry')
    assert.equal(harness.messages.length, 0, 'lazySpawnTimeoutSeconds=0 must not escalate')
    const finalState = await store.readState(harness.lead)
    assert.equal(finalState.events.filter((e) => e.type.startsWith('member/lazy-spawn-')).length, 0)
  })
})

// ---------------------------------------------------------------------------
// 5. readArchivedItem() clone safety (#9)
// ---------------------------------------------------------------------------

test('readArchivedItem returns an isolated clone so caller mutations never corrupt memoryArchives', () => {
  return withWorkspace(async (cwd) => {
    // Subcase A: disk-backed (writeArtifacts: true)
    const harnessDisk = createHarness(cwd)
    const diskSettings = resolveSettings({ writeArtifacts: true })
    const diskStore = createStore({ ctx: harnessDisk.ctx, settings: diskSettings })
    const item = {
      id: 'W1',
      subject: 'Archive safety item',
      owner: 'worker-1',
      status: W.ITEM_STATUS.APPROVED,
      report: { summary: 'Original summary', files: ['src/a.js'], evidence: ['test passed'] },
      reviews: [{ round: 1, reviewer: 'rev-1', verdict: 'approve', findings: [] }],
    }
    const archivedPath = await diskStore.archiveItem(harnessDisk.lead, item)

    const first = await diskStore.readArchivedItem(harnessDisk.lead, 'W1')
    assert.equal(first.report.summary, 'Original summary')
    first.report.summary = 'MUTATED_IN_CALLER'
    first.report.files.push('src/corrupted.js')
    first.reviews.push({ round: 99, verdict: 'block' })

    // Remove file on disk so the next read serves straight from memoryArchives cache
    await rm(archivedPath)
    const second = await diskStore.readArchivedItem(harnessDisk.lead, 'W1')
    assert.equal(second.report.summary, 'Original summary', 'cached archive must remain uncorrupted')
    assert.deepEqual(second.report.files, ['src/a.js'])
    assert.equal(second.reviews.length, 1)

    // Subcase B: memory-only (writeArtifacts: false)
    const memSettings = resolveSettings({ writeArtifacts: false })
    const memStore = createStore({ ctx: harnessDisk.ctx, settings: memSettings })
    await memStore.archiveItem(harnessDisk.lead, item)
    const memFirst = await memStore.readArchivedItem(harnessDisk.lead, 'W1')
    memFirst.report.summary = 'MUTATED_MEM'
    const memSecond = await memStore.readArchivedItem(harnessDisk.lead, 'W1')
    assert.equal(memSecond.report.summary, 'Original summary')
  })
})

// ---------------------------------------------------------------------------
// 6. Pruning earlyStarted & lazySpawnTracker on terminal run end / reset (#9)
// ---------------------------------------------------------------------------

test('orchestrator prunes earlyStarted and lazySpawnTracker on finalize, abort, and run reset', () => {
  return withWorkspace(async (cwd) => {
    const worker1 = { id: 'session-w1', session: { id: 'session-w1' } }
    const worker2 = { id: 'session-w2', session: { id: 'session-w2' } }
    const harness = createHarness(cwd, {
      addSpawnedToRoster: false,
      extraMembers: [
        { name: 'worker-1', role: 'teammate', id: worker1.id, status: 'inactive' },
        { name: 'worker-2', role: 'teammate', id: worker2.id, status: 'inactive' },
      ],
    })
    const settings = resolveSettings({
      writeArtifacts: false,
      autoOrchestrate: true,
      autoStaff: false,
      lazyStaffing: true,
      earlyDownstreamStart: true,
      watchdogIntervalSeconds: 0,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    let fakeNow = 4_000_000
    const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings, now: () => fakeNow })

    const makeEarlyRun = (runId) => {
      const s = makeRunState({
        runId,
        settings,
        frozenOverrides: { earlyDownstreamStart: true, lazyStaffing: true, autoApproveLowRisk: false },
        items: [
          makeItem('W1', 'worker-1', { reviewers: ['rev-1'] }),
          makeItem('W2', 'worker-2', { blockedBy: ['W1'], reviewers: ['rev-1'] }),
        ],
      })
      W.applyReport(s, {
        itemId: 'W1',
        caller: 'worker-1',
        report: {
          summary: 'W1 ready',
          files: ['src/W1/a.js'],
          commands: [{ command: 'npm test', exitCode: 0 }],
          evidence: ['ok'],
          hostVerified: { ok: true, commands: [{ command: 'npm test', exitCode: 0 }] },
        },
        now: NOW,
        settings: s.settings,
      })
      return s
    }

    // Run 1: W2 early-starts (populates earlyStarted) and absent rev-1 lazy-spawns (populates lazySpawnTracker)
    await store.writeState(harness.lead, makeEarlyRun('run-prune-1'))
    await orchestrator.reconcile(harness.lead)
    assert.equal(orchestrator.trackedSizes().earlyStarted, 1, 'W2 should be recorded in earlyStarted')
    assert.equal(orchestrator.trackedSizes().lazySpawns, 1, 'absent rev-1 should be recorded in lazySpawnTracker')

    // Transition Run 1 to FINALIZED -> store.subscribe prunes per-team sets immediately
    await store.mutateState(harness.lead, (s) => {
      s.phase = W.RUN_PHASE.FINALIZED
      return s
    })
    assert.deepEqual(orchestrator.trackedSizes(), {
      earlyStarted: 0,
      lazySpawns: 0,
      stalls: 0,
      sentForRev: 0,
      cooldowns: 0,
    })

    // Run 2 with the SAME item IDs: W2 must be dispatched early again (not suppressed by leaked earlyStarted)
    harness.messages.length = 0
    harness.spawns.length = 0
    await store.writeState(harness.lead, makeEarlyRun('run-prune-2'))
    await orchestrator.reconcile(harness.lead)
    assert.equal(orchestrator.trackedSizes().earlyStarted, 1)
    assert.ok(
      harness.messages.some((m) => m.target === 'worker-2' && m.text.includes('Early start')),
      'W2 in new run must receive early-start dispatch without stale suppression',
    )

    // Transition Run 2 to ABORTED -> prunes everything
    await store.mutateState(harness.lead, (s) => {
      s.phase = W.RUN_PHASE.ABORTED
      return s
    })
    assert.equal(orchestrator.trackedSizes().earlyStarted, 0)
    assert.equal(orchestrator.trackedSizes().lazySpawns, 0)

    // Run 3 -> replaced directly by Run 4 (new runId without terminal phase) -> prunes Run 3 entries
    await store.writeState(harness.lead, makeEarlyRun('run-prune-3'))
    await orchestrator.reconcile(harness.lead)
    assert.equal(orchestrator.trackedSizes().earlyStarted, 1)

    await store.writeState(harness.lead, makeEarlyRun('run-prune-4'))
    assert.equal(orchestrator.trackedSizes().earlyStarted, 0, 'new runId must prune prior run tracking state')
    assert.equal(orchestrator.trackedSizes().lazySpawns, 0)
  })
})

test('lazy-spawn timeout does not spin-loop when retry spawn throws and still escalates on second timeout', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd, { addSpawnedToRoster: false })
    let spawnAttempt = 0
    const origSpawn = harness.ctx.subagents.startActivation
    harness.ctx.subagents.startActivation = async (...args) => {
      spawnAttempt += 1
      if (spawnAttempt === 2) throw new Error('transient spawn error')
      return origSpawn(...args)
    }

    const settings = resolveSettings({
      writeArtifacts: false,
      autoOrchestrate: true,
      autoStaff: false,
      lazyStaffing: true,
      watchdogIntervalSeconds: 0,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    let fakeNow = 5_000_000
    const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings, now: () => fakeNow })

    await store.writeState(
      harness.lead,
      makeRunState({
        runId: 'run-lazy-retry-throw',
        settings,
        frozenOverrides: { lazyStaffing: true, lazySpawnTimeoutSeconds: 30 },
        items: [makeItem('W1', 'worker-1')],
      }),
    )

    // Initial spawn succeeds (attempt 1)
    await orchestrator.reconcile(harness.lead)
    assert.equal(spawnAttempt, 1)

    // First timeout at +31s: retry throws (attempt 2), must not spin-loop at +35s
    fakeNow += 31_000
    await orchestrator.reconcile(harness.lead)
    assert.equal(spawnAttempt, 2)
    fakeNow += 4_000
    await orchestrator.reconcile(harness.lead)
    assert.equal(spawnAttempt, 2, 'failed retry must not spin-loop before second timeout')
    assert.equal(harness.messages.length, 0)

    // Second timeout at +31s after retry: escalates once to Lead
    fakeNow += 27_000
    await orchestrator.reconcile(harness.lead)
    assert.equal(spawnAttempt, 2)
    assert.equal(harness.messages.length, 1)
    assert.match(harness.messages[0].text, /\[LEAD_ARBITRATION_REQUIRED\]/)
  })
})

