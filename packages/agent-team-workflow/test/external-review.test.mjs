import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveSettings, runSettings } from '../lib/config.js'
import * as W from '../lib/workflow.js'
import { createOrchestrator } from '../lib/orchestrator.js'
import { buildPolicy } from '../lib/protocol.js'
import { classifyDiffRisk } from '../lib/review-policy.js'
import { createStore } from '../lib/store.js'
import { buildTools } from '../lib/tools.js'
import { bridgeTeam } from './support/team-bridge.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'external-review.mjs')
const NOW = '2026-12-01T12:00:00.000Z'

function makeItem(overrides = {}) {
  return {
    id: 'I1',
    subject: 'Implement module',
    owner: 'impl',
    role: 'implementer',
    writeScopes: ['src/'],
    blockedBy: [],
    definitionOfDone: ['works'],
    needsReview: true,
    reviewers: ['rev'],
    evidenceOptional: false,
    status: W.ITEM_STATUS.PENDING,
    taskId: 't1',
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

function makeApprovedItem(id, extra = {}) {
  return makeItem({
    id,
    status: W.ITEM_STATUS.APPROVED,
    reportSeq: 1,
    report: {
      seq: 1,
      summary: `done ${id}`,
      files: [`src/${id.toLowerCase()}.js`],
      commands: [{ command: 'node --test', exitCode: 0, note: null }],
      evidence: ['ok'],
      openQuestions: [],
      risks: [],
      deviation: null,
    },
    reviews: [{
      round: 1,
      reportSeq: 1,
      reviewer: 'rev',
      requestedBy: 'impl',
      requestedAt: NOW,
      submittedAt: NOW,
      status: 'submitted',
      verdict: 'approve',
      summary: 'lgtm',
      findings: [],
      evidenceChecked: ['ran test'],
    }],
    reviewSeq: 1,
    reportedAt: NOW,
    approvedAt: NOW,
    approvedBy: 'rev',
    ...extra,
  })
}

function makeTwoWaveRun(externalReviewGate = 'wave') {
  const settings = resolveSettings({ externalReviewGate, autoOrchestrate: true, autoFinalize: true })
  return {
    settings,
    state: W.createRun({
      workflowVersion: W.WORKFLOW_VERSION,
      runId: 'run-ext-1',
      teamId: 'team-ext-1',
      objective: 'Test external review checkpoint',
      acceptanceCriteria: ['all waves verified'],
      constraints: [],
      settings: runSettings(settings),
      items: [
        makeApprovedItem('W0A', { owner: 'dev1' }),
        makeItem({ id: 'W1A', owner: 'dev2', blockedBy: ['W0A'], taskId: 't2' }),
      ],
      actor: 'lead',
      now: NOW,
      artifacts: { statePath: '/tmp/state.json', reportPath: null, root: '/tmp' },
    }),
  }
}

describe('external review checkpoint config & state machine', () => {
  it('defaults externalReviewGate to off and preserves valid modes', () => {
    assert.equal(resolveSettings({}).externalReviewGate, 'off')
    assert.equal(resolveSettings({ externalReviewGate: 'wave' }).externalReviewGate, 'wave')
    assert.equal(resolveSettings({ externalReviewGate: 'pre_finalize' }).externalReviewGate, 'pre_finalize')
    assert.equal(resolveSettings({ externalReviewGate: 'invalid' }).externalReviewGate, 'off')
  })

  it('off mode never requires an external checkpoint', () => {
    const { state, settings } = makeTwoWaveRun('off')
    const check = W.evaluateExternalCheckpoint(state, { settings })
    assert.equal(check.required, false)
    assert.equal(check.mode, 'off')
  })

  it('wave mode triggers checkpoint after wave 0 approves, approves cleanly without repeat, and pauses again before finalize', () => {
    const { state, settings } = makeTwoWaveRun('wave')
    const first = W.evaluateExternalCheckpoint(state, { settings })
    assert.equal(first.required, true)
    assert.equal(first.checkpoint.scope, 'wave')
    assert.equal(first.checkpoint.wave, 0)
    assert.deepEqual(first.checkpoint.itemIds, ['W0A'])

    W.requestExternalCheckpoint(state, first.checkpoint, { now: NOW })
    assert.equal(state.externalReview.status, W.EXTERNAL_REVIEW_STATUS.AWAITING)
    assert.equal(W.isItemBlockedByExternalReview(state, state.items[1], { settings }), true)
    assert.equal(W.isItemBlockedByExternalReview(state, state.items[0], { settings }), false)

    // Gate evaluation blocks finalization while external review is awaiting
    const gateBefore = W.evaluateGates(state, { settings, members: [], nativeTasks: [], overrides: [], now: NOW })
    assert.equal(gateBefore.pass, false)
    assert.ok(gateBefore.teamFailures.some((f) => f.includes('awaiting external review')))

    // Approving wave 0 unlocks wave 1 and prevents duplicate pause for wave 0
    W.approveExternalCheckpoint(state, { reviewer: 'antigravity', summary: 'wave 0 looks good', now: NOW })
    assert.equal(state.externalReview.status, W.EXTERNAL_REVIEW_STATUS.APPROVED)
    assert.equal(W.isItemBlockedByExternalReview(state, state.items[1], { settings }), false)
    assert.equal(W.evaluateExternalCheckpoint(state, { settings }).required, false)

    // Once wave 1 also approves, final wave pauses before finalize
    state.items[1] = makeApprovedItem('W1A', { owner: 'dev2', blockedBy: ['W0A'], taskId: 't2' })
    const second = W.evaluateExternalCheckpoint(state, { settings })
    assert.equal(second.required, true)
    assert.equal(second.checkpoint.scope, 'finalize')
    assert.equal(second.checkpoint.wave, 1)
    assert.deepEqual(second.checkpoint.itemIds, ['W1A'])

    W.requestExternalCheckpoint(state, second.checkpoint, { now: NOW })
    W.approveExternalCheckpoint(state, { reviewer: 'antigravity', summary: 'ship it', now: NOW })
    const gateAfter = W.evaluateGates(state, { settings, members: [], nativeTasks: [], overrides: [], now: NOW })
    assert.equal(gateAfter.pass, true)
  })

  it('pre_finalize mode ignores intermediate wave boundaries and pauses only when all items are approved', () => {
    const { state, settings } = makeTwoWaveRun('pre_finalize')
    // Wave 0 done, wave 1 still pending -> should NOT pause
    assert.equal(W.evaluateExternalCheckpoint(state, { settings }).required, false)

    // All items approved -> pauses once before finalize
    state.items[1] = makeApprovedItem('W1A', { owner: 'dev2', blockedBy: ['W0A'], taskId: 't2' })
    const check = W.evaluateExternalCheckpoint(state, { settings })
    assert.equal(check.required, true)
    assert.equal(check.checkpoint.scope, 'finalize')
    assert.deepEqual(check.checkpoint.itemIds, ['W0A', 'W1A'])
  })

  it('rejectExternalCheckpoint reopens target items with structured external findings and requires re-approval after rework', () => {
    const { state, settings } = makeTwoWaveRun('wave')
    const check = W.evaluateExternalCheckpoint(state, { settings })
    W.requestExternalCheckpoint(state, check.checkpoint, { now: NOW })

    const rejected = W.rejectExternalCheckpoint(state, {
      reviewer: 'antigravity',
      summary: 'NaN TTL bypasses validation',
      findings: [{ item_id: 'W0A', severity: 'blocker', file: 'src/w0a.js', line: 42, claim: 'missing math.isfinite check' }],
      now: NOW,
    })
    assert.deepEqual(rejected.reopenedItems, ['W0A'])
    assert.equal(state.phase, W.RUN_PHASE.EXECUTING)
    assert.equal(state.items[0].status, W.ITEM_STATUS.CHANGES_REQUESTED)
    assert.equal(state.items[0].approvedAt, null)
    const lastReview = state.items[0].reviews.at(-1)
    assert.equal(lastReview.external, true)
    assert.equal(lastReview.verdict, 'request_changes')
    assert.equal(lastReview.findings[0].claim, 'missing math.isfinite check')

    // After worker fixes and internal reviewer re-approves with a new timestamp/reportSeq, checkpoint triggers again
    state.items[0].status = W.ITEM_STATUS.APPROVED
    state.items[0].reportSeq = 2
    state.items[0].approvedAt = '2026-12-01T12:05:00.000Z'
    const recheck = W.evaluateExternalCheckpoint(state, { settings })
    assert.equal(recheck.required, true)
    assert.notEqual(recheck.checkpoint.checkpointKey, check.checkpoint.checkpointKey)
  })
})

describe('orchestrator integration with external review checkpoint', () => {
  function makeStubEnv(state, settings) {
    let current = structuredClone(state)
    const notices = []
    const root = { id: 'lead-1' }
    const store = {
      readState: async () => current,
      mutateState: async (_agent, fn) => {
        current = await fn(current)
        current.rev = (current.rev ?? 0) + 1
        return current
      },
      workingDir: () => os.tmpdir(),
      teamIdOf: () => current.teamId,
      writeArtifact: async () => '/tmp/report.md',
    }
    const roster = {
      listMembers: async () => [
        { id: 'lead-1', name: 'lead', role: 'lead', status: 'inactive' },
        { id: 'dev1-1', name: 'dev1', role: 'implementer', status: 'inactive' },
        { id: 'dev2-1', name: 'dev2', role: 'implementer', status: 'inactive' },
      ],
      sendMessage: async (_root, payload) => {
        notices.push({ target: payload.target, text: payload.content?.[0]?.text ?? '' })
      },
    }
    const ctx = {
      agents: { get: () => undefined },
      agentTeams: { listTasks: () => [] },
      logger: { warn: () => {} },
    }
    const orchestrator = createOrchestrator({ ctx, roster, store, settings })
    return { orchestrator, getState: () => current, setState: (s) => { current = s }, notices, root }
  }

  it('pauses wave 1 dispatch in wave mode until externally approved, then wakes wave 1 worker', async () => {
    const { state, settings } = makeTwoWaveRun('wave')
    const { orchestrator, getState, notices, root } = makeStubEnv(state, settings)

    const pass1 = await orchestrator.reconcile(root, state.teamId)
    assert.equal(pass1.awaitingExternalReview, true)
    assert.equal(getState().externalReview.status, W.EXTERNAL_REVIEW_STATUS.AWAITING)
    assert.equal(notices.filter((n) => n.target === 'dev2').length, 0)
    assert.ok(notices.some((n) => n.target === 'lead' && n.text.includes('[EXTERNAL_REVIEW_PAUSED]')))

    // Approve checkpoint and reconcile again -> dev2 is now woken!
    W.approveExternalCheckpoint(getState(), { reviewer: 'antigravity', summary: 'approved wave 0', now: NOW })
    const pass2 = await orchestrator.reconcile(root, state.teamId, { force: true })
    assert.equal(pass2.awaitingExternalReview, undefined)
    assert.ok(notices.some((n) => n.target === 'dev2'))
  })

  it('pauses before autoFinalize in pre_finalize mode and finalizes once approved', async () => {
    const { state, settings } = makeTwoWaveRun('pre_finalize')
    state.items[1] = makeApprovedItem('W1A', { owner: 'dev2', blockedBy: ['W0A'], taskId: 't2' })
    const { orchestrator, getState, notices, root } = makeStubEnv(state, settings)

    const pass1 = await orchestrator.reconcile(root, state.teamId)
    assert.equal(pass1.awaitingExternalReview, true)
    assert.equal(getState().phase !== W.RUN_PHASE.FINALIZED, true)
    assert.ok(notices.some((n) => n.target === 'lead' && n.text.includes('[EXTERNAL_REVIEW_PAUSED]')))

    W.approveExternalCheckpoint(getState(), { reviewer: 'antigravity', summary: 'approved finalize', now: NOW })
    const pass2 = await orchestrator.reconcile(root, state.teamId, { force: true })
    assert.equal(pass2.finalized, true)
    assert.equal(getState().phase, W.RUN_PHASE.FINALIZED)
  })
})

describe('external-review CLI helper', () => {
  it('supports status, reject, and approve atomically on state.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ext-cli-'))
    try {
      const stateDir = path.join(dir, '.agentteam', 'teams', 'team-cli')
      fs.mkdirSync(stateDir, { recursive: true })
      const statePath = path.join(stateDir, 'state.json')
      const { state, settings } = makeTwoWaveRun('wave')
      const check = W.evaluateExternalCheckpoint(state, { settings })
      W.requestExternalCheckpoint(state, check.checkpoint, { now: NOW })
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2))

      const statusOut = JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'status', '--cwd', dir], { encoding: 'utf8' }))
      assert.equal(statusOut.ok, true)
      assert.equal(statusOut.awaiting, true)
      assert.equal(statusOut.externalReview.wave, 0)

      const rejectOut = JSON.parse(execFileSync(process.execPath, [
        CLI_PATH, 'reject', '--state', statePath,
        '--reviewer', 'antigravity',
        '--summary', 'fix edge case',
        '--finding', JSON.stringify({ item_id: 'W0A', severity: 'major', claim: 'handle empty input' }),
      ], { encoding: 'utf8' }))
      assert.equal(rejectOut.ok, true)
      assert.deepEqual(rejectOut.reopenedItems, ['W0A'])

      const afterReject = JSON.parse(fs.readFileSync(statePath, 'utf8'))
      assert.equal(afterReject.items[0].status, W.ITEM_STATUS.CHANGES_REQUESTED)
      assert.equal(afterReject.rev, (state.rev ?? 0) + 1)

      // Re-approve item and test CLI approve
      afterReject.items[0].status = W.ITEM_STATUS.APPROVED
      afterReject.items[0].approvedAt = '2026-12-01T12:10:00.000Z'
      fs.writeFileSync(statePath, JSON.stringify(afterReject, null, 2))

      const approveOut = JSON.parse(execFileSync(process.execPath, [
        CLI_PATH, 'approve', '--state', statePath,
        '--reviewer', 'antigravity',
        '--summary', 'all good now',
      ], { encoding: 'utf8' }))
      assert.equal(approveOut.ok, true)
      assert.equal(approveOut.externalReview.status, W.EXTERNAL_REVIEW_STATUS.APPROVED)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('external review regression fixes & protocol injection', () => {
  it('buildBriefStatus unpacks unresolved finding fields accurately after external rejection', () => {
    const { state, settings } = makeTwoWaveRun('wave')
    const check = W.evaluateExternalCheckpoint(state, { settings })
    W.requestExternalCheckpoint(state, check.checkpoint, { now: NOW })
    W.rejectExternalCheckpoint(state, {
      reviewer: 'antigravity',
      summary: 'bad edge case',
      findings: [{ id: 'EXT-9', item_id: 'W0A', severity: 'blocker', file: 'src/w0a.js', line: 77, claim: 'stack overflow on 200k array' }],
      now: NOW,
    })

    const brief = W.buildBriefStatus(state, {
      me: { name: 'lead', role: 'lead' },
      role: 'lead',
      settings,
      members: [],
      now: NOW,
    })
    const w0a = brief.items.find((it) => it.id === 'W0A')
    assert.equal(w0a.open_findings, 1)
    assert.deepEqual(w0a.findings, [{
      id: 'EXT-9',
      severity: 'blocker',
      file: 'src/w0a.js',
      line: 77,
      claim: 'stack overflow on 200k array',
    }])
  })

  it('submittedRounds ignores external reviews and applyReviewRespond routes back to internal reviewers', () => {
    const { state, settings } = makeTwoWaveRun('wave')
    const check = W.evaluateExternalCheckpoint(state, { settings })
    W.requestExternalCheckpoint(state, check.checkpoint, { now: NOW })
    W.rejectExternalCheckpoint(state, {
      reviewer: 'antigravity',
      summary: 'fix edge case',
      findings: [{ id: 'EXT-1', item_id: 'W0A', severity: 'major', claim: 'missing guard' }],
      now: NOW,
    })

    const item = state.items[0]
    assert.equal(W.submittedRounds(item), 1)
    assert.equal(item.reviews.at(-1).external, true)

    const responded = W.applyReviewRespond(state, {
      itemId: 'W0A',
      author: 'dev1',
      responses: [{ findingId: 'EXT-1', state: 'fixed', evidence: 'added guard' }],
      settings: { ...settings, maxReviewRounds: 2 },
      now: NOW,
    })
    assert.equal(responded.escalated, false)
    assert.equal(responded.nextReviewer, 'rev')
    assert.deepEqual(responded.nextReviewers, ['rev'])
  })

  it('buildPolicy injects external review pause rule only when externalReviewGate is enabled', () => {
    const offPolicy = buildPolicy(resolveSettings({ externalReviewGate: 'off' }))
    assert.equal(offPolicy.includes('EXTERNAL_REVIEW_PAUSED'), false)

    const wavePolicy = buildPolicy(resolveSettings({ externalReviewGate: 'wave' }))
    assert.equal(wavePolicy.includes('EXTERNAL_REVIEW_PAUSED'), true)
    assert.equal(wavePolicy.includes('External review gate (wave)'), true)
  })

  it('team_flow_status with state===null strips Cordis proxy agents, team_flow_report blocks downstream items while awaiting, and team_flow_plan auto-defers Wave 1+ in wave mode', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ext-tools-'))
    try {
      const settings = resolveSettings({ externalReviewGate: 'wave', lazyStaffing: false, autoStaff: false, writeArtifacts: true })
      const lead = { id: 'lead-1', session: { id: 'lead-1' } }
      const dev1 = { id: 'dev1-1' }
      const dev2 = { id: 'dev2-1' }
      const proxyAgent = new Proxy({}, {
        get(_t, prop) {
          if (prop === 'toJSON') throw new Error('cannot get property "toJSON" without inject')
          return undefined
        },
      })
      let taskSeq = 0
      const tasks = new Map()
      const ctx = bridgeTeam({
        workingDirectory: { get: () => dir },
        agents: { get: () => proxyAgent },
        agentTeams: {
          tryMembership(agent) {
            if (agent === lead) return { id: 'lead-1', name: 'lead', role: 'lead', root: lead }
            if (agent === dev1) return { id: 'dev1-1', name: 'dev1', role: 'implementer', root: lead }
            if (agent === dev2) return { id: 'dev2-1', name: 'dev2', role: 'implementer', root: lead }
            return undefined
          },
          listMembers: () => [
            { id: 'lead-1', name: 'lead', role: 'lead', status: 'running' },
            { id: 'dev1-1', name: 'dev1', role: 'implementer', status: 'inactive' },
            { id: 'dev2-1', name: 'dev2', role: 'implementer', status: 'inactive' },
          ],
          listTasks: () => [...tasks.values()],
          createTask: async (_a, data) => {
            taskSeq += 1
            const t = { id: `task-${taskSeq}`, revision: 1, status: 'pending', ...data }
            tasks.set(t.id, t)
            return t
          },
          getTask: (_a, id) => tasks.get(id),
          updateTask: async (_a, data) => {
            const t = tasks.get(data.taskId)
            t.revision += 1
            if (data.action === 'complete') t.status = 'completed'
            return t
          },
        },
      })
      const store = createStore({ ctx, settings })
      const tools = new Map(buildTools({ ctx, settings, store, version: '2.0.0', tokenUsage: () => null, orchestrator: null }).map((t) => [t.name, t]))

      // 1. team_flow_status when state === null must serialize cleanly even with proxy agents
      const emptyStatus = await tools.get('team_flow_status').execute({ view: 'brief' }, { agent: lead })
      assert.doesNotThrow(() => JSON.stringify(emptyStatus))
      assert.equal(emptyStatus.team.every((m) => !('agent' in m)), true)

      // 2. team_flow_plan with externalReviewGate='wave' & lazyStaffing=false defers Wave 1 workers
      const planOut = await tools.get('team_flow_plan').execute({
        objective: 'Two-wave check',
        acceptance_criteria: ['both waves complete'],
        items: [
          { id: 'W0', subject: 'Wave 0', owner: 'dev1', reviewers: ['rev1'], write_scopes: ['a.js'], definition_of_done: ['ok'] },
          { id: 'W1', subject: 'Wave 1', owner: 'dev2', reviewers: ['rev1'], blocked_by: ['W0'], write_scopes: ['b.js'], definition_of_done: ['ok'] },
        ],
      }, { agent: lead })
      assert.ok(Array.isArray(planOut.staffed.deferred))
      assert.ok(planOut.staffed.deferred.some((d) => d.name === 'dev2' && d.kind === 'worker'))

      // 3. Approve W0 and set awaiting checkpoint -> team_flow_report on W1 must throw
      await store.mutateState(lead, (current) => {
        current.items[0].status = W.ITEM_STATUS.APPROVED
        current.items[0].approvedAt = NOW
        const c = W.evaluateExternalCheckpoint(current, { settings })
        W.requestExternalCheckpoint(current, c.checkpoint, { now: NOW })
        return current
      })
      await assert.rejects(
        () => tools.get('team_flow_report').execute({
          item_id: 'W1',
          summary: 'tried early report',
          files: ['b.js'],
          commands: [{ command: 'node --test', exit_code: 0 }],
          evidence: ['ok'],
        }, { agent: dev2 }),
        /team_flow_report blocked: external review checkpoint is awaiting/,
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('dual-system efficiency switches (maxReviewDepth & externalReviewReplacesInternalReview)', () => {
  it('resolveSettings validates maxReviewDepth and externalReviewReplacesInternalReview', () => {
    const defaults = resolveSettings({})
    assert.equal(defaults.maxReviewDepth, 'auto')
    assert.equal(defaults.externalReviewReplacesInternalReview, false)

    const custom = resolveSettings({
      maxReviewDepth: 'LIGHT',
      externalReviewReplacesInternalReview: true,
    })
    assert.equal(custom.maxReviewDepth, 'light')
    assert.equal(custom.externalReviewReplacesInternalReview, true)
    assert.equal(resolveSettings({ maxReviewDepth: 'bogus' }).maxReviewDepth, 'auto')
  })

  it('classifyDiffRisk caps explicit and auto-escalated review depths at maxReviewDepth', () => {
    const cappedExplicit = classifyDiffRisk({
      files: ['src/core.js'],
      item: { reviewDepth: 'deep', complexity: 'complex' },
      settings: { maxReviewDepth: 'light' },
    })
    assert.equal(cappedExplicit.depth, 'light')
    assert.ok(cappedExplicit.reasons.includes('capped-by-maxReviewDepth(light)'))

    const cappedAuto = classifyDiffRisk({
      files: ['src/auth/token.js'],
      item: { complexity: 'complex' },
      settings: { maxReviewDepth: 'standard' },
    })
    assert.equal(cappedAuto.depth, 'standard')
    assert.ok(cappedAuto.reasons.includes('capped-by-maxReviewDepth(standard)'))
  })

  it('team_flow_plan strips internal reviewers and completes full external-only rework loop without hanging in_review', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dual-sys-'))
    try {
      const settings = resolveSettings({
        externalReviewGate: 'wave',
        externalReviewReplacesInternalReview: true,
        autoStaff: false,
        writeArtifacts: true,
      })
      const lead = { id: 'lead-1', session: { id: 'lead-1' } }
      const dev1 = { id: 'dev1-1' }
      const dev2 = { id: 'dev2-1' }
      let taskSeq = 0
      const tasks = new Map()
      const ctx = bridgeTeam({
        workingDirectory: { get: () => dir },
        agents: { get: () => undefined },
        agentTeams: {
          tryMembership(agent) {
            if (agent === lead) return { id: 'lead-1', name: 'lead', role: 'lead', root: lead }
            if (agent === dev1) return { id: 'dev1-1', name: 'dev1', role: 'implementer', root: lead }
            if (agent === dev2) return { id: 'dev2-1', name: 'dev2', role: 'implementer', root: lead }
            return undefined
          },
          listMembers: () => [
            { id: 'lead-1', name: 'lead', role: 'lead', status: 'running' },
            { id: 'dev1-1', name: 'dev1', role: 'implementer', status: 'inactive' },
            { id: 'dev2-1', name: 'dev2', role: 'implementer', status: 'inactive' },
          ],
          listTasks: () => [...tasks.values()],
          createTask: async (_a, data) => {
            taskSeq += 1
            const t = { id: `task-${taskSeq}`, revision: 1, status: 'pending', ...data }
            tasks.set(t.id, t)
            return t
          },
          getTask: (_a, id) => tasks.get(id),
          updateTask: async (_a, data) => {
            const t = tasks.get(data.taskId)
            t.revision += 1
            if (data.action === 'complete') t.status = 'completed'
            return t
          },
        },
      })
      const store = createStore({ ctx, settings })
      const tools = new Map(buildTools({ ctx, settings, store, version: '2.0.0', tokenUsage: () => null, orchestrator: null }).map((t) => [t.name, t]))

      const planOut = await tools.get('team_flow_plan').execute({
        objective: 'External-only wave flow',
        acceptance_criteria: ['passes external review'],
        items: [
          { id: 'W0', subject: 'Wave 0', owner: 'dev1', reviewers: ['rev1'], write_scopes: ['a.js'], definition_of_done: ['ok'] },
          { id: 'W1', subject: 'Wave 1', owner: 'dev2', reviewers: ['rev1'], blocked_by: ['W0'], write_scopes: ['b.js'], definition_of_done: ['ok'] },
        ],
      }, { agent: lead })
      assert.deepEqual(planOut.reviewer_spawn, [])
      assert.deepEqual(planOut.items[0].reviewers, [])
      assert.deepEqual(planOut.items[1].reviewers, [])

      // Worker reports W0 -> immediately APPROVED (no internal rev1), triggering Wave 0 external checkpoint
      await tools.get('team_flow_report').execute({
        item_id: 'W0',
        summary: 'done W0',
        files: ['a.js'],
        commands: [{ command: 'node --test', exit_code: 0 }],
        evidence: ['1 pass'],
      }, { agent: dev1 })

      let state = await store.readState(lead)
      assert.equal(state.items[0].needsReview, false)
      assert.equal(state.items[0].status, W.ITEM_STATUS.APPROVED)

      const cp1 = W.evaluateExternalCheckpoint(state, { settings })
      assert.equal(cp1.required, true)
      assert.equal(cp1.checkpoint.scope, 'wave')
      assert.equal(cp1.checkpoint.wave, 0)
      W.requestExternalCheckpoint(state, cp1.checkpoint, { now: NOW })

      // External rejection reopens W0 to changes_requested
      W.rejectExternalCheckpoint(state, {
        reviewer: 'antigravity',
        summary: 'handle NaN',
        findings: [{ id: 'EXT-1', item_id: 'W0', severity: 'major', file: 'a.js', line: 5, claim: 'reject NaN' }],
        now: '2026-12-01T12:01:00.000Z',
      })
      assert.equal(state.items[0].status, W.ITEM_STATUS.CHANGES_REQUESTED)

      // Worker resolves external finding -> must return directly to APPROVED (not stuck in_review) with bumped reportSeq
      const res = W.applyReviewRespond(state, {
        itemId: 'W0',
        author: 'dev1',
        responses: [{ findingId: 'EXT-1', state: 'fixed', evidence: 'added math guard' }],
        settings,
        now: '2026-12-01T12:02:00.000Z',
      })
      assert.equal(res.escalated, false)
      assert.equal(res.nextReviewer, null)
      assert.equal(state.items[0].status, W.ITEM_STATUS.APPROVED)
      assert.equal(state.items[0].reportSeq, 2)

      // New checkpointKey triggers fresh external re-review
      const cp2 = W.evaluateExternalCheckpoint(state, { settings })
      assert.equal(cp2.required, true)
      assert.notEqual(cp2.checkpoint.checkpointKey, cp1.checkpoint.checkpointKey)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('buildPolicy adds slim Lead guidance and skip-internal-review hint only when externalReviewGate is active', () => {
    const offPolicy = buildPolicy(resolveSettings({ externalReviewGate: 'off', externalReviewReplacesInternalReview: true }))
    assert.equal(offPolicy.includes('External review gate'), false)
    assert.equal(offPolicy.includes('Internal peer reviewers are skipped'), false)

    const collabPolicy = buildPolicy(resolveSettings({ externalReviewGate: 'wave', externalReviewReplacesInternalReview: true }))
    assert.equal(collabPolicy.includes('view:"brief"'), true)
    assert.equal(collabPolicy.includes('Internal peer reviewers are skipped'), true)
  })
})
