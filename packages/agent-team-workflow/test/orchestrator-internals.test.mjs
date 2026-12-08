/**
 * Direct unit tests for orchestrator internals:
 *   1. `lib/orchestrator/convergence.js`  (`runConvergencePhase`)
 *   2. `lib/orchestrator/pass-guards.js`  (`checkLiveBudgetBreaker`, `checkWaveExternalCheckpoint`,
 *                                          `provisionUnblockedWorktrees`, `notifyLeadAlerts`)
 *   3. `lib/orchestrator/scheduler.js`    (`createOrchestratorScheduler`)
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { runConvergencePhase } from '../lib/orchestrator/convergence.js'
import {
  checkLiveBudgetBreaker,
  checkWaveExternalCheckpoint,
  notifyLeadAlerts,
  provisionUnblockedWorktrees,
} from '../lib/orchestrator/pass-guards.js'
import { createOrchestratorScheduler } from '../lib/orchestrator/scheduler.js'
import { WATCHDOG_MIN_DELAY_MS } from '../lib/watchdog-scheduler.js'
import { ITEM_STATUS, RUN_PHASE } from '../lib/workflow.js'

const execFileAsync = promisify(execFile)

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function initGitRepo(cwd) {
  await execFileAsync('git', ['init', '-b', 'main'], { cwd })
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd })
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd })
  await writeFile(path.join(cwd, 'README.md'), '# test\n', 'utf8')
  await execFileAsync('git', ['add', '.'], { cwd })
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd })
}

function makeApprovedItem(overrides = {}) {
  const id = overrides.id ?? 'W1'
  return {
    id,
    subject: `Item ${id}`,
    owner: 'worker-1',
    role: 'implementer',
    reviewers: ['rev-1'],
    status: ITEM_STATUS.APPROVED,
    blockedBy: [],
    writeScopes: ['src/'],
    definitionOfDone: ['Pass tests'],
    needsReview: true,
    evidenceOptional: false,
    archived: false,
    overrideReason: null,
    taskId: null,
    approvedAt: '2026-01-01T00:05:00.000Z',
    reportSeq: 1,
    report: {
      summary: 'Implemented',
      files: ['src/a.js'],
      commands: [{ command: 'node --test', exitCode: 0 }],
      evidence: ['1 pass'],
      openQuestions: [],
      risks: [],
    },
    reviews: [
      {
        round: 1,
        reportSeq: 1,
        reviewer: 'rev-1',
        status: 'submitted',
        verdict: 'approve',
        evidenceChecked: ['src/a.js'],
        dodChecks: ['Pass tests'],
        findings: [],
      },
    ],
    git: null,
    ...overrides,
  }
}

function makeState(overrides = {}) {
  return {
    runId: 'run-1',
    teamId: 'team-1',
    rev: 1,
    phase: RUN_PHASE.EXECUTING,
    objective: 'Ship feature',
    acceptanceCriteria: ['All green'],
    constraints: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
    settings: {
      autoFinalize: true,
      autoNotifyConverged: true,
      gitEnabled: false,
      worktreeIsolation: 'off',
      autoMergeWorktree: true,
      autoWorktree: true,
      autoWakeUnblocked: true,
      externalReviewGate: 'off',
      leadQuiescence: true,
      requireReviewEvidence: true,
    },
    items: [makeApprovedItem()],
    escalations: [],
    events: [],
    collaboration: { proposals: [], decisions: [], notes: [] },
    convergedNotified: false,
    integrationGate: null,
    externalReview: null,
    git: null,
    artifacts: null,
    ...overrides,
  }
}

function makeFakeStore(initialState, { cwd = '', writeArtifactResult = '/tmp/report.md', mutateThrows = false } = {}) {
  let state = initialState
  const mutations = []
  const artifacts = []
  return {
    get state() { return state },
    mutations,
    artifacts,
    workingDir: () => cwd,
    teamIdOf: () => state?.teamId ?? 'team-1',
    verifyCachePath: () => (cwd ? path.join(cwd, '.agentteam', 'verify-cache.json') : null),
    readState: async () => state,
    mutateState: async (_root, mutator) => {
      if (mutateThrows) throw new Error('store write error')
      mutations.push(state)
      const next = await mutator(state)
      if (next !== null && next !== undefined) {
        next.rev = (Number.isInteger(next.rev) ? next.rev : 0) + 1
        state = next
      }
      return state
    },
    writeArtifact: async (_root, relPath, content) => {
      artifacts.push({ relPath, content })
      return writeArtifactResult
    },
  }
}

function makeNoticeHarness({ sendOk = true, throttled = () => false, alreadySent = () => false } = {}) {
  const notices = []
  const marked = []
  return {
    notices,
    marked,
    isThrottled: (...args) => throttled(...args),
    alreadySentForRev: (...args) => alreadySent(...args),
    markNotified: (teamId, kind, target, itemId, rev) => {
      marked.push({ teamId, kind, target, itemId, rev })
    },
    sendNotice: async (root, target, text) => {
      notices.push({ root, target, text })
      return typeof sendOk === 'function' ? sendOk(target, text) : sendOk
    },
  }
}

function makeConvergenceArgs(overrides = {}) {
  const root = { id: 'lead-1' }
  const state = overrides.state ?? makeState()
  const store = overrides.store ?? makeFakeStore(state)
  const nh = makeNoticeHarness(overrides.noticeOptions)
  const tasks = new Map()
  const taskUpdates = []
  const ctx = overrides.ctx ?? {
    agentTeams: {
      listTasks: () => [...tasks.values()],
      getTask: (_root, id) => {
        if (!tasks.has(id)) throw new Error(`missing task ${id}`)
        return tasks.get(id)
      },
      updateTask: async (_root, req) => {
        taskUpdates.push(req)
        const task = tasks.get(req.taskId)
        task.revision += 1
        if (req.action === 'claim') task.status = 'in_progress'
        if (req.action === 'complete') task.status = 'completed'
        return { ...task }
      },
    },
  }
  return {
    args: {
      ctx,
      store,
      settings: state.settings,
      now: () => 1_700_000_000_000,
      teamId: state.teamId,
      root,
      state,
      stateRev: state.rev,
      options: {},
      members: [
        { name: 'lead', role: 'lead', id: 'lead-1' },
        { name: 'worker-1', role: 'worker', id: 'w-1' },
      ],
      actionsTaken: [],
      readUsage: () => null,
      metricsSnapshot: () => ({ reconcilePasses: 1, reconcileDurationMs: 5, dispatchSuppressed: 0 }),
      thinkingRouter: null,
      isThrottled: nh.isThrottled,
      alreadySentForRev: nh.alreadySentForRev,
      markNotified: nh.markNotified,
      sendNotice: nh.sendNotice,
      ...overrides.argOverrides,
    },
    store,
    notices: nh.notices,
    marked: nh.marked,
    tasks,
    taskUpdates,
  }
}

// ============================================================================
// 1. convergence.js — runConvergencePhase
// ============================================================================

test('convergence: returns non-converged when items are empty or still pending', async () => {
  const empty = makeConvergenceArgs({ state: makeState({ items: [] }) })
  const resEmpty = await runConvergencePhase(empty.args)
  assert.deepEqual(resEmpty, { converged: false, terminal: null })
  assert.equal(empty.notices.length, 0)

  const partial = makeConvergenceArgs({
    state: makeState({
      items: [makeApprovedItem({ id: 'W1' }), makeApprovedItem({ id: 'W2', status: ITEM_STATUS.IN_PROGRESS })],
    }),
  })
  const resPartial = await runConvergencePhase(partial.args)
  assert.deepEqual(resPartial, { converged: false, terminal: null })
  assert.equal(partial.notices.length, 0)
})

test('convergence: already FINALIZED state short-circuits without re-finalizing or notifying', async () => {
  const h = makeConvergenceArgs({ state: makeState({ phase: RUN_PHASE.FINALIZED }) })
  const res = await runConvergencePhase(h.args)
  assert.deepEqual(res, { converged: true, terminal: null })
  assert.equal(h.store.mutations.length, 0)
  assert.equal(h.notices.length, 0)
})

test('convergence: pre_finalize external review pauses on first pass and deduplicates notice on awaiting pass', async () => {
  const state = makeState({
    settings: { ...makeState().settings, externalReviewGate: 'pre_finalize' },
  })
  const h = makeConvergenceArgs({ state })
  const first = await runConvergencePhase(h.args)
  assert.equal(first.converged, true)
  assert.equal(first.terminal.awaitingExternalReview, true)
  assert.equal(first.terminal.finalized, false)
  assert.equal(h.store.mutations.length, 1)
  assert.equal(h.notices.length, 1)
  assert.match(h.notices[0].text, /\[EXTERNAL_REVIEW_PAUSED\]/)
  assert.equal(h.marked.length, 1)
  assert.equal(h.marked[0].kind, 'external-review-pause')

  // Second pass: state is now awaiting external review and notice already sent at current rev
  const h2 = makeConvergenceArgs({
    state: h.store.state,
    noticeOptions: { alreadySent: () => true },
  })
  const second = await runConvergencePhase(h2.args)
  assert.equal(second.terminal.awaitingExternalReview, true)
  assert.equal(h2.store.mutations.length, 0)
  assert.equal(h2.notices.length, 0)
})

test('convergence: auto-finalize happy path finalizes state, closes tasks, attaches routing usage, and notifies Lead', async () => {
  const items = [
    makeApprovedItem({ id: 'W1', taskId: 't-pending' }),
    makeApprovedItem({ id: 'W2', taskId: 't-inprog' }),
    makeApprovedItem({ id: 'W3', taskId: 't-done' }),
    makeApprovedItem({ id: 'W4', taskId: 't-missing' }),
    makeApprovedItem({ id: 'W5', taskId: null }),
  ]
  const state = makeState({ items })
  const h = makeConvergenceArgs({
    state,
    argOverrides: {
      readUsage: () => ({
        totals: { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
        members: { 'worker-1': { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      }),
      thinkingRouter: { snapshot: (tid) => ({ teamId: tid, switches: 2 }) },
    },
  })
  h.tasks.set('t-pending', { id: 't-pending', status: 'pending', revision: 1 })
  h.tasks.set('t-inprog', { id: 't-inprog', status: 'in_progress', revision: 3 })
  h.tasks.set('t-done', { id: 't-done', status: 'completed', revision: 5 })

  const res = await runConvergencePhase(h.args)
  assert.equal(res.converged, true)
  assert.equal(res.terminal.finalized, true)
  assert.equal(h.store.state.phase, RUN_PHASE.FINALIZED)
  assert.ok(h.store.state.finalizedAt)
  assert.deepEqual(h.store.state.usage.routing, { teamId: 'team-1', switches: 2 })
  assert.equal(h.store.artifacts.length, 1)
  assert.equal(h.store.state.artifacts.reportPath, '/tmp/report.md')
  assert.ok(h.store.state.events.some((e) => e.type === 'run/finalized'))

  // Shared tasks: pending -> claim+complete, in_progress -> complete, completed -> untouched, missing -> swallowed
  assert.deepEqual(h.taskUpdates, [
    { taskId: 't-pending', expectedRevision: 1, action: 'claim' },
    { taskId: 't-pending', expectedRevision: 2, action: 'complete' },
    { taskId: 't-inprog', expectedRevision: 3, action: 'complete' },
  ])
  assert.equal(h.notices.length, 1)
  assert.match(h.notices[0].text, /\[TEAM_FINALIZED\]/)
  assert.match(h.notices[0].text, /Final report written to \/tmp\/report\.md/)
  assert.match(h.notices[0].text, /No reply or tool call is needed/)
  assert.equal(h.args.actionsTaken.at(-1).type, 'auto-finalize')
})

test('convergence: listTasks error is tolerated and non-quiescent Lead omits quiet tail', async () => {
  const state = makeState({
    settings: { ...makeState().settings, leadQuiescence: false },
  })
  const h = makeConvergenceArgs({
    state,
    store: makeFakeStore(state, { writeArtifactResult: null }),
    ctx: {
      agentTeams: {
        listTasks: () => { throw new Error('native tasks unavailable') },
        getTask: () => { throw new Error('unused') },
      },
    },
  })
  const res = await runConvergencePhase(h.args)
  assert.equal(res.terminal.finalized, true)
  assert.equal(h.notices.length, 1)
  assert.doesNotMatch(h.notices[0].text, /Final report written to/)
  assert.doesNotMatch(h.notices[0].text, /No reply or tool call is needed/)
})

test('convergence: blocks auto-finalize when token budget or quality gate fails, falling back to converge notice', async () => {
  // 1. Token budget failure (both per-member and per-run)
  const budgetState = makeState({
    settings: {
      ...makeState().settings,
      tokenBudgetPerMember: 100,
      tokenBudgetPerRun: 150,
    },
  })
  const hBudget = makeConvergenceArgs({
    state: budgetState,
    argOverrides: {
      readUsage: () => ({
        totals: { uncachedInputTokens: 120, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0 },
        members: { 'worker-1': { uncachedInputTokens: 120, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      }),
    },
  })
  const resBudget = await runConvergencePhase(hBudget.args)
  assert.deepEqual(resBudget, { converged: true, terminal: null })
  assert.equal(hBudget.store.state.phase, RUN_PHASE.EXECUTING)
  assert.equal(hBudget.notices.length, 1)
  assert.match(hBudget.notices[0].text, /\[TEAM_CONVERGED\]/)
  assert.equal(hBudget.store.state.convergedNotified, true)

  // 2. Quality gate failure (missing work report)
  const badGateState = makeState({
    items: [makeApprovedItem({ report: null })],
  })
  const hGate = makeConvergenceArgs({ state: badGateState })
  const resGate = await runConvergencePhase(hGate.args)
  assert.deepEqual(resGate, { converged: true, terminal: null })
  assert.equal(hGate.store.state.phase, RUN_PHASE.EXECUTING)

  // 3. Worktree merge error prevents allApprovedAndMerged
  const mergeErrState = makeState({
    items: [makeApprovedItem({ git: { worktreeBranch: 'wt/w1', worktreeMergeError: 'conflict' } })],
  })
  const hMergeErr = makeConvergenceArgs({ state: mergeErrState })
  const resMergeErr = await runConvergencePhase(hMergeErr.args)
  assert.deepEqual(resMergeErr, { converged: true, terminal: null })
  assert.equal(hMergeErr.store.state.phase, RUN_PHASE.EXECUTING)
})

test('convergence: integration gate failure records itemsSignature, suppresses duplicate runs, and re-runs when itemsSignature changes', async () => {
  await withTempDir('atw-conv-int-', async (cwd) => {
    const state = makeState({
      settings: {
        ...makeState().settings,
        integrationVerifyCommands: ['node -e "process.exit(1)"'],
        verifyCache: false,
      },
      items: [makeApprovedItem({ id: 'W1', approvedAt: '2026-01-01T00:05:00.000Z', git: { worktreeMergeSha: 'sha-1' } })],
    })
    const store = makeFakeStore(state, { cwd })
    const h1 = makeConvergenceArgs({ state, store })
    const res1 = await runConvergencePhase(h1.args)

    assert.equal(res1.converged, true)
    assert.equal(res1.terminal.finalized, false)
    assert.equal(res1.terminal.integrationFailed, true)
    assert.equal(res1.terminal.skippedDuplicate, undefined)
    assert.equal(store.state.integrationGate.pass, false)
    assert.equal(store.state.integrationGate.itemsSignature, 'W1:approved:2026-01-01T00:05:00.000Z:sha-1')
    assert.ok(store.state.events.some((e) => e.type === 'gate/integration-failed'))
    assert.equal(h1.notices.length, 1)
    assert.match(h1.notices[0].text, /\[INTEGRATION_GATE_FAILED\]/)
    assert.equal(h1.marked.length, 1)

    // Second pass with identical itemsSignature & null runSha -> skippedDuplicate
    const h2 = makeConvergenceArgs({ state: store.state, store })
    const res2 = await runConvergencePhase(h2.args)
    assert.equal(res2.terminal.integrationFailed, true)
    assert.equal(res2.terminal.skippedDuplicate, true)
    assert.equal(h2.notices.length, 0)
    assert.equal(store.mutations.length, 1)

    // Third pass: itemsSignature changes (new worktreeMergeSha) + command now succeeds -> finalizes
    store.state.items[0].git = { worktreeMergeSha: 'sha-2' }
    store.state.settings.integrationVerifyCommands = ['node -e "process.exit(0)"']
    const h3 = makeConvergenceArgs({ state: store.state, store })
    const res3 = await runConvergencePhase(h3.args)
    assert.equal(res3.terminal.finalized, true)
    assert.equal(store.state.phase, RUN_PHASE.FINALIZED)
    assert.equal(store.state.integrationGate.pass, true)
    assert.equal(store.state.integrationGate.itemsSignature, 'W1:approved:2026-01-01T00:05:00.000Z:sha-2')
    assert.ok(store.state.events.some((e) => e.type === 'gate/integration-passed'))
  })
})

test('convergence: converge notice respects throttling, force override, sendNotice failure, and store mutation error tolerance', async () => {
  // Throttled without force -> suppressed
  const base = makeState({ settings: { ...makeState().settings, autoFinalize: false, autoNotifyConverged: true } })
  const hThrottled = makeConvergenceArgs({
    state: base,
    noticeOptions: { throttled: () => true },
  })
  await runConvergencePhase(hThrottled.args)
  assert.equal(hThrottled.notices.length, 0)

  // Throttled WITH force -> sent, and store.mutateState error is swallowed cleanly
  const hForceErr = makeConvergenceArgs({
    state: makeState({ settings: { ...makeState().settings, autoFinalize: false, autoNotifyConverged: true } }),
    store: makeFakeStore(base, { mutateThrows: true }),
    noticeOptions: { throttled: () => true },
    argOverrides: { options: { force: true } },
  })
  const resForce = await runConvergencePhase(hForceErr.args)
  assert.deepEqual(resForce, { converged: true, terminal: null })
  assert.equal(hForceErr.notices.length, 1)
  assert.equal(hForceErr.marked.length, 1)
  assert.equal(hForceErr.args.actionsTaken[0].type, 'notify-converged')

  // sendNotice returns false -> does not markNotified or mutate convergedNotified
  const hSendFail = makeConvergenceArgs({
    state: makeState({ settings: { ...makeState().settings, autoFinalize: false, autoNotifyConverged: true } }),
    noticeOptions: { sendOk: false },
  })
  await runConvergencePhase(hSendFail.args)
  assert.equal(hSendFail.marked.length, 0)
  assert.equal(hSendFail.store.mutations.length, 0)
})

test('convergence: auto-merges unmerged approved worktrees before auto-finalize', async () => {
  await withTempDir('atw-conv-merge-', async (gitDir) => {
    await initGitRepo(gitDir)
    const wtRel = '.agentteam/worktrees/run-1/W1'
    const wtAbs = path.join(gitDir, wtRel)
    await execFileAsync('git', ['worktree', 'add', '-b', 'wt/w1', wtAbs, 'main'], { cwd: gitDir })
    await writeFile(path.join(wtAbs, 'feature.txt'), 'hello\n', 'utf8')
    await execFileAsync('git', ['add', 'feature.txt'], { cwd: wtAbs })
    await execFileAsync('git', ['commit', '-m', 'add feature'], { cwd: wtAbs })

    const state = makeState({
      git: { branch: 'main', baseBranch: 'main' },
      settings: {
        ...makeState().settings,
        gitEnabled: true,
        worktreeIsolation: 'worktree',
        autoMergeWorktree: true,
        autoFinalize: true,
      },
      items: [
        makeApprovedItem({
          id: 'W1',
          writeScopes: ['feature.txt'],
          report: {
            summary: 'Added feature.txt',
            files: ['feature.txt'],
            commands: [{ command: 'node --test', exitCode: 0 }],
            evidence: ['ok'],
            openQuestions: [],
            risks: [],
          },
          git: {
            worktreePath: wtRel,
            worktreeBranch: 'wt/w1',
            worktreeMergedAt: null,
            worktreeMergeError: null,
          },
        }),
      ],
    })
    const store = makeFakeStore(state, { cwd: gitDir })
    const h = makeConvergenceArgs({ state, store })
    const res = await runConvergencePhase(h.args)
    assert.equal(res.converged, true)
    assert.equal(res.terminal.finalized, true)
    assert.equal(store.state.phase, RUN_PHASE.FINALIZED)
    assert.ok(store.state.items[0].git.worktreeMergedAt)
  })
})

// ============================================================================
// 2. pass-guards.js — budget breaker, external checkpoint, worktree provision, lead alerts
// ============================================================================

test('pass-guards: checkLiveBudgetBreaker short-circuits on null usage, disabled budgets, or exact boundary', async () => {
  const root = { id: 'lead-1' }
  const members = [{ name: 'lead', role: 'lead' }]
  const nh = makeNoticeHarness()
  const base = {
    root,
    teamId: 'team-1',
    state: makeState({ settings: { tokenBudgetPerRun: 1000, tokenBudgetPerMember: 500 } }),
    stateRev: 2,
    settings: { tokenBudgetPerRun: 0, tokenBudgetPerMember: 0 },
    members,
    alreadySentForRev: nh.alreadySentForRev,
    markNotified: nh.markNotified,
    sendNotice: nh.sendNotice,
  }

  // Null usage
  assert.equal(await checkLiveBudgetBreaker({ ...base, readUsage: () => null }), null)

  // Disabled budgets
  assert.equal(
    await checkLiveBudgetBreaker({
      ...base,
      state: makeState({ settings: { tokenBudgetPerRun: 0, tokenBudgetPerMember: 0 } }),
      readUsage: () => ({ totals: { uncachedInputTokens: 99999 }, members: {} }),
    }),
    null,
  )

  // Exact boundary (used === budget) is NOT a violation
  assert.equal(
    await checkLiveBudgetBreaker({
      ...base,
      readUsage: () => ({
        totals: { uncachedInputTokens: 600, outputTokens: 200, cacheReadTokens: 100, cacheWriteTokens: 100 },
        members: { 'worker-1': { uncachedInputTokens: 500, outputTokens: NaN, cacheReadTokens: undefined } },
      }),
    }),
    null,
  )
  assert.equal(nh.notices.length, 0)
})

test('pass-guards: checkLiveBudgetBreaker pauses run on run/member budget violation and deduplicates per rev', async () => {
  const root = { id: 'lead-1' }
  const nh = makeNoticeHarness()
  const input = {
    root,
    teamId: 'team-1',
    state: makeState({ settings: { tokenBudgetPerRun: 1000, tokenBudgetPerMember: 400 } }),
    stateRev: 3,
    settings: {},
    members: [{ name: 'boss', role: 'lead' }],
    readUsage: () => ({
      totals: { uncachedInputTokens: 900, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
      members: { 'worker-1': { uncachedInputTokens: 300, outputTokens: 150, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    }),
    alreadySentForRev: nh.alreadySentForRev,
    markNotified: nh.markNotified,
    sendNotice: nh.sendNotice,
  }

  const res = await checkLiveBudgetBreaker(input)
  assert.deepEqual(res, { actionsTaken: [{ type: 'budget-paused' }], converged: false, budgetExceeded: true })
  assert.equal(nh.notices.length, 1)
  assert.equal(nh.notices[0].target, 'boss')
  assert.match(nh.notices[0].text, /\[BUDGET\]/)
  assert.match(nh.notices[0].text, /run used 1100 tokens \(budget 1000\)/)
  assert.match(nh.notices[0].text, /member "worker-1" used 450 tokens \(budget 400\)/)
  assert.equal(nh.marked.length, 1)
  assert.equal(nh.marked[0].kind, 'budget-alert')

  // Duplicate at same rev -> still returns terminal budgetExceeded, no second notice
  const resDup = await checkLiveBudgetBreaker({ ...input, alreadySentForRev: () => true })
  assert.equal(resDup.budgetExceeded, true)
  assert.equal(nh.notices.length, 1)

  // sendNotice returns false -> does not call markNotified
  const nhFail = makeNoticeHarness({ sendOk: false })
  const resFail = await checkLiveBudgetBreaker({
    ...input,
    members: [], // exercises fallback to { name: 'lead' }
    alreadySentForRev: nhFail.alreadySentForRev,
    markNotified: nhFail.markNotified,
    sendNotice: nhFail.sendNotice,
  })
  assert.equal(resFail.budgetExceeded, true)
  assert.equal(nhFail.notices[0].target, 'lead')
  assert.equal(nhFail.marked.length, 0)
})

test('pass-guards: checkWaveExternalCheckpoint ignores non-wave modes and pauses cleanly at wave boundary', async () => {
  const root = { id: 'lead-1' }
  const members = [{ name: 'lead', role: 'lead' }]
  const lastRevByTeam = new Map()

  // Mode off -> null
  const offState = makeState({ settings: { externalReviewGate: 'off' } })
  assert.equal(
    await checkWaveExternalCheckpoint({
      store: makeFakeStore(offState),
      root,
      teamId: 'team-1',
      state: offState,
      stateRev: 1,
      settings: offState.settings,
      members,
      actionsTaken: [],
      lastRevByTeam,
      ...makeNoticeHarness(),
    }),
    null,
  )

  // Wave 0 approved, Wave 1 pending -> pauses with scope 'wave'
  const waveState = makeState({
    rev: 4,
    settings: { ...makeState().settings, externalReviewGate: 'wave' },
    items: [
      makeApprovedItem({ id: 'W1', blockedBy: [] }),
      makeApprovedItem({ id: 'W2', status: ITEM_STATUS.PENDING, blockedBy: ['W1'] }),
    ],
  })
  const store = makeFakeStore(waveState)
  const nh = makeNoticeHarness()
  const actionsTaken = []
  const paused = await checkWaveExternalCheckpoint({
    store,
    root,
    teamId: 'team-1',
    state: waveState,
    stateRev: 4,
    settings: waveState.settings,
    members,
    actionsTaken,
    lastRevByTeam,
    alreadySentForRev: nh.alreadySentForRev,
    markNotified: nh.markNotified,
    sendNotice: nh.sendNotice,
  })

  assert.equal(paused.awaitingExternalReview, true)
  assert.equal(paused.converged, false)
  assert.equal(lastRevByTeam.get('team-1'), 5)
  assert.equal(nh.notices.length, 1)
  assert.match(nh.notices[0].text, /\[EXTERNAL_REVIEW_PAUSED\] Wave 0 completed \(W1\)/)
  assert.equal(nh.marked[0].rev, 5)
  assert.equal(actionsTaken[0].type, 'external-review-paused')

  // Subsequent pass while awaiting & already notified -> no extra mutation or notice
  const pausedAgain = await checkWaveExternalCheckpoint({
    store,
    root,
    teamId: 'team-1',
    state: store.state,
    stateRev: store.state.rev,
    settings: store.state.settings,
    members,
    actionsTaken: [],
    lastRevByTeam,
    alreadySentForRev: () => true,
    markNotified: nh.markNotified,
    sendNotice: nh.sendNotice,
  })
  assert.equal(pausedAgain.awaitingExternalReview, true)
  assert.equal(store.mutations.length, 1)
  assert.equal(nh.notices.length, 1)
})

test('pass-guards: provisionUnblockedWorktrees short-circuits on disabled config or ineligible items, and provisions in git repo', async () => {
  const root = { id: 'lead-1' }
  const lastRevByTeam = new Map()

  // Disabled when gitEnabled is false or worktreeIsolation is 'off'
  const disabledState = makeState({
    rev: 2,
    settings: { autoWakeUnblocked: true, gitEnabled: false, worktreeIsolation: 'off', autoWorktree: true },
    items: [makeApprovedItem({ id: 'W1', status: ITEM_STATUS.PENDING })],
  })
  const resDisabled = await provisionUnblockedWorktrees({
    store: makeFakeStore(disabledState),
    root,
    teamId: 'team-1',
    state: disabledState,
    stateRev: 2,
    settings: disabledState.settings,
    lastRevByTeam,
  })
  assert.deepEqual(resDisabled, { state: disabledState, stateRev: 2 })

  // Enabled, but no eligible items (blocked, missing owner, already has worktree, or wrong status)
  const ineligibleState = makeState({
    rev: 3,
    settings: { autoWakeUnblocked: true, gitEnabled: true, worktreeIsolation: 'worktree', autoWorktree: true },
    items: [
      makeApprovedItem({ id: 'W1', status: ITEM_STATUS.IN_PROGRESS }),
      makeApprovedItem({ id: 'W2', status: ITEM_STATUS.PENDING, owner: '' }),
      makeApprovedItem({ id: 'W3', status: ITEM_STATUS.PENDING, git: { worktreePath: '/already' } }),
      makeApprovedItem({ id: 'W4', status: ITEM_STATUS.PENDING, blockedBy: ['W1'] }),
    ],
  })
  const resIneligible = await provisionUnblockedWorktrees({
    store: makeFakeStore(ineligibleState),
    root,
    teamId: 'team-1',
    state: ineligibleState,
    stateRev: 3,
    settings: ineligibleState.settings,
    lastRevByTeam,
  })
  assert.deepEqual(resIneligible, { state: ineligibleState, stateRev: 3 })

  // Eligible item in a non-git directory -> fails gracefully without throwing
  await withTempDir('atw-nongit-', async (nonGitDir) => {
    const s = makeState({
      rev: 4,
      settings: { autoWakeUnblocked: true, gitEnabled: true, worktreeIsolation: 'worktree', autoWorktree: true },
      items: [makeApprovedItem({ id: 'W1', status: ITEM_STATUS.PENDING, owner: 'worker-1' })],
    })
    const resNonGit = await provisionUnblockedWorktrees({
      store: makeFakeStore(s, { cwd: nonGitDir }),
      root,
      teamId: 'team-1',
      state: s,
      stateRev: 4,
      settings: s.settings,
      lastRevByTeam,
    })
    assert.deepEqual(resNonGit, { state: s, stateRev: 4 })
    assert.equal(lastRevByTeam.has('team-1'), false)
  })

  // Eligible item in a real git repo -> provisions worktree and bumps rev in lastRevByTeam
  await withTempDir('atw-git-prov-', async (gitDir) => {
    await initGitRepo(gitDir)
    const s = makeState({
      rev: 5,
      git: { branch: 'main', baseBranch: 'main' },
      settings: { autoWakeUnblocked: true, gitEnabled: true, worktreeIsolation: 'worktree', autoWorktree: true },
      items: [makeApprovedItem({ id: 'W1', status: ITEM_STATUS.CHANGES_REQUESTED, owner: 'worker-1' })],
    })
    const store = makeFakeStore(s, { cwd: gitDir })
    const resProv = await provisionUnblockedWorktrees({
      store,
      root,
      teamId: 'team-1',
      state: s,
      stateRev: 5,
      settings: s.settings,
      lastRevByTeam,
    })
    assert.equal(resProv.stateRev, 6)
    assert.equal(lastRevByTeam.get('team-1'), 6)
    assert.ok(resProv.state.items[0].git?.worktreePath)
  })
})

test('pass-guards: notifyLeadAlerts wakes Lead for escalated items and Lead+Worker for approved worktree conflicts', async () => {
  const root = { id: 'lead-1' }
  const members = [
    { name: 'lead', role: 'lead' },
    { name: 'worker-1', role: 'worker' },
  ]
  const memberMap = new Map(members.map((m) => [m.name, m]))
  const state = makeState({
    git: { branch: 'run/main' },
    items: [
      makeApprovedItem({
        id: 'E1',
        subject: 'Stuck item',
        status: ITEM_STATUS.ESCALATED,
        reviews: [{ round: 1 }, { round: 2 }],
        escalation: { reason: 'Conflicting API contract' },
      }),
      makeApprovedItem({
        id: 'E2',
        subject: 'Default reason',
        status: ITEM_STATUS.ESCALATED,
        reviews: [],
        escalation: null,
      }),
      makeApprovedItem({
        id: 'C1',
        owner: 'worker-1',
        status: ITEM_STATUS.APPROVED,
        git: { worktreeBranch: 'wt/c1', worktreeMergeError: 'CONFLICT in src/a.js' },
      }),
      makeApprovedItem({
        id: 'C2',
        owner: 'lead', // same as lead -> should not double-send
        status: ITEM_STATUS.APPROVED,
        git: { worktreeBranch: 'wt/c2', worktreeMergeError: 'CONFLICT in src/b.js' },
      }),
      makeApprovedItem({
        id: 'C3',
        owner: 'worker-1',
        status: ITEM_STATUS.IN_PROGRESS, // not approved -> ignored
        git: { worktreeBranch: 'wt/c3', worktreeMergeError: 'stale' },
      }),
    ],
  })

  const nh = makeNoticeHarness()
  const actionsTaken = []
  await notifyLeadAlerts({
    root,
    teamId: 'team-1',
    state,
    stateRev: 7,
    options: {},
    members,
    memberMap,
    actionsTaken,
    isThrottled: nh.isThrottled,
    alreadySentForRev: nh.alreadySentForRev,
    markNotified: nh.markNotified,
    sendNotice: nh.sendNotice,
  })

  // Escalations: E1 and E2 sent to lead
  const arbNotices = nh.notices.filter((n) => n.text.includes('[LEAD_ARBITRATION_REQUIRED]'))
  assert.equal(arbNotices.length, 2)
  assert.match(arbNotices[0].text, /E1.*2 review rounds/)
  assert.match(arbNotices[0].text, /Conflicting API contract/)
  assert.match(arbNotices[1].text, /Maximum rework rounds exceeded/)

  // Conflicts: C1 sent to lead + worker-1, C2 sent only to lead, C3 ignored
  const conflictNotices = nh.notices.filter((n) => !n.text.includes('[LEAD_ARBITRATION_REQUIRED]'))
  assert.equal(conflictNotices.length, 3)
  assert.deepEqual(conflictNotices.map((n) => n.target), ['lead', 'worker-1', 'lead'])
  assert.deepEqual(
    actionsTaken.map((a) => `${a.type}:${a.itemId}`),
    [
      'wake-arbitration:E1',
      'wake-arbitration:E2',
      'notify-worktree-conflict:C1',
      'notify-worktree-conflict:C2',
    ],
  )

  // Throttling suppresses both unless options.force is true
  const nhThrottled = makeNoticeHarness({ throttled: () => true })
  const actionsThrottled = []
  await notifyLeadAlerts({
    root,
    teamId: 'team-1',
    state,
    stateRev: 7,
    options: {},
    members,
    memberMap,
    actionsTaken: actionsThrottled,
    isThrottled: nhThrottled.isThrottled,
    alreadySentForRev: nhThrottled.alreadySentForRev,
    markNotified: nhThrottled.markNotified,
    sendNotice: nhThrottled.sendNotice,
  })
  assert.equal(nhThrottled.notices.length, 0)
  assert.equal(actionsThrottled.length, 0)

  const nhForced = makeNoticeHarness({ throttled: () => true })
  const actionsForced = []
  await notifyLeadAlerts({
    root,
    teamId: 'team-1',
    state,
    stateRev: 7,
    options: { force: true },
    members,
    memberMap,
    actionsTaken: actionsForced,
    isThrottled: nhForced.isThrottled,
    alreadySentForRev: nhForced.alreadySentForRev,
    markNotified: nhForced.markNotified,
    sendNotice: nhForced.sendNotice,
  })
  assert.equal(actionsForced.length, 4)
})

// ============================================================================
// 3. scheduler.js — createOrchestratorScheduler
// ============================================================================

function makeSchedulerHarness(overrides = {}) {
  const lead = { id: 'lead-1' }
  const worker = { id: 'worker-1' }
  let clockMs = overrides.startMs ?? 10_000
  const metrics = { reconcilePasses: 0, reconcileDurationMs: 0, dispatchSuppressed: 0 }
  const lastRevByTeam = new Map()
  const stallTracker = new Map()
  const debugLogs = []
  const calls = []
  const cachedByAgent = new Map()

  const ctx = overrides.ctx ?? {
    agentTeams: {},
    agents: { list: () => [lead, worker] },
    logger: { debug: (msg) => debugLogs.push(msg) },
  }
  const roster = overrides.roster ?? {
    tryMembership: (agent) => {
      if (agent === lead) return { root: lead, role: 'lead', name: 'lead' }
      if (agent === worker) return { root: lead, role: 'worker', name: 'worker-1' }
      return null
    },
  }
  const store = overrides.store ?? {
    teamIdOf: (agent) => `team-${agent.id}`,
    peekCachedState: (agent) => cachedByAgent.get(agent) ?? null,
  }
  const settings = {
    watchdogIntervalSeconds: 30,
    watchdogMaxIntervalSeconds: 180,
    ...overrides.settings,
  }
  const runPass = overrides.runPass ?? (async (root, teamKey, options) => {
    calls.push({ root, teamKey, options })
    clockMs += 5
    return { actionsTaken: [], converged: false }
  })

  const scheduler = createOrchestratorScheduler({
    ctx,
    roster,
    store,
    settings,
    now: () => clockMs,
    metrics,
    lastRevByTeam,
    stallTracker,
    runPass,
  })

  return {
    scheduler,
    lead,
    worker,
    metrics,
    lastRevByTeam,
    stallTracker,
    debugLogs,
    calls,
    cachedByAgent,
    setClock: (ms) => { clockMs = ms },
    advanceClock: (ms) => { clockMs += ms },
  }
}

test('scheduler: reconcile short-circuits without agentTeams or root, and records metrics even on error', async () => {
  const noTeams = makeSchedulerHarness({ ctx: { agentTeams: null } })
  assert.deepEqual(await noTeams.scheduler.reconcile({ id: 'lead-1' }), { actionsTaken: [], converged: false })

  const noRoot = makeSchedulerHarness()
  assert.deepEqual(await noRoot.scheduler.reconcile(null), { actionsTaken: [], converged: false })

  const failing = makeSchedulerHarness({
    runPass: async () => {
      failing.advanceClock(12)
      throw new Error('boom')
    },
  })
  await assert.rejects(() => failing.scheduler.reconcile(failing.worker), /boom/)
  assert.equal(failing.metrics.reconcilePasses, 1)
  assert.equal(failing.metrics.reconcileDurationMs, 12)
})

test('scheduler: single-flight coalesces concurrent non-forced calls into one rerun and skips rerun if finalized', async () => {
  let releaseFirst
  const firstGate = new Promise((resolve) => { releaseFirst = resolve })
  let passCount = 0
  const seenOptions = []

  const h = makeSchedulerHarness({
    runPass: async (_root, _teamKey, options) => {
      passCount += 1
      seenOptions.push(options)
      if (passCount === 1) await firstGate
      return { actionsTaken: [{ type: 'wake' }], converged: false }
    },
  })

  const p1 = h.scheduler.reconcile(h.lead, { reason: 'first' })
  const p2 = h.scheduler.reconcile(h.worker, { reason: 'second' })
  const p3 = h.scheduler.reconcile(h.lead, { reason: 'third' })

  assert.deepEqual(await p2, { actionsTaken: [], converged: false, coalesced: true })
  assert.deepEqual(await p3, { actionsTaken: [], converged: false, coalesced: true })

  const idlePromise = h.scheduler.whenIdle()
  releaseFirst()
  const res1 = await p1
  await idlePromise

  assert.equal(res1.actionsTaken.length, 1)
  assert.equal(passCount, 2)
  assert.equal(seenOptions[1].reason, 'third')

  // If the in-flight pass finalizes the run, queued pendingRerun must NOT run
  let releaseFin
  const finGate = new Promise((resolve) => { releaseFin = resolve })
  let finCount = 0
  const hFin = makeSchedulerHarness({
    runPass: async () => {
      finCount += 1
      if (finCount === 1) await finGate
      return { actionsTaken: [], converged: true, finalized: true }
    },
  })
  const f1 = hFin.scheduler.reconcile(hFin.lead)
  const f2 = hFin.scheduler.reconcile(hFin.lead)
  assert.equal((await f2).coalesced, true)
  releaseFin()
  assert.equal((await f1).finalized, true)
  await hFin.scheduler.whenIdle()
  assert.equal(finCount, 1)
})

test('scheduler: forced concurrent reconcile awaits in-flight pass, returns prior if finalized, else runs a fresh pass', async () => {
  // Case A: in-flight pass returns finalized: true -> forced caller reuses prior result
  let releaseA
  const gateA = new Promise((resolve) => { releaseA = resolve })
  let callsA = 0
  const hA = makeSchedulerHarness({
    runPass: async () => {
      callsA += 1
      await gateA
      return { actionsTaken: [{ type: 'auto-finalize' }], converged: true, finalized: true }
    },
  })
  const a1 = hA.scheduler.reconcile(hA.lead)
  const a2 = hA.scheduler.reconcile(hA.lead, { force: true })
  releaseA()
  const [rA1, rA2] = await Promise.all([a1, a2])
  assert.equal(rA1.finalized, true)
  assert.equal(rA2.finalized, true)
  assert.equal(callsA, 1)

  // Case B: in-flight pass returns non-finalized -> forced caller executes a second pass
  let releaseB
  const gateB = new Promise((resolve) => { releaseB = resolve })
  let callsB = 0
  const hB = makeSchedulerHarness({
    runPass: async (_root, _teamKey, opts) => {
      callsB += 1
      if (callsB === 1) await gateB
      return { actionsTaken: [], converged: Boolean(opts.force), finalized: false }
    },
  })
  const b1 = hB.scheduler.reconcile(hB.lead)
  const b2 = hB.scheduler.reconcile(hB.lead, { force: true })
  releaseB()
  const [rB1, rB2] = await Promise.all([b1, b2])
  assert.equal(rB1.converged, false)
  assert.equal(rB2.converged, true)
  assert.equal(callsB, 2)
})

test('scheduler: nextWatchdogDelayMs computes earliest deadline across pending stalls and ignores escalated entries', () => {
  const h = makeSchedulerHarness({ startMs: 100_000, settings: { watchdogIntervalSeconds: 30, watchdogMaxIntervalSeconds: 180 } })
  // Empty stall tracker, empty idleStreaks -> baseSec * 1000
  assert.equal(h.scheduler.nextWatchdogDelayMs(), 30_000)

  // Escalated stall entry is ignored
  h.stallTracker.set('s-esc', { teamId: 'team-lead-1', lastSentAt: 99_000, delayMs: 2_000, escalated: true })
  assert.equal(h.scheduler.nextWatchdogDelayMs(), 30_000)

  // Active pending stall with deadline 5s from now caps the delay
  h.stallTracker.set('s-1', { teamId: 'team-lead-1', lastSentAt: 95_000, delayMs: 10_000, escalated: false })
  assert.equal(h.scheduler.nextWatchdogDelayMs(), 5_000)

  // Earlier stall deadline (already overdue) floors at WATCHDOG_MIN_DELAY_MS
  h.stallTracker.set('s-2', { teamId: 'team-lead-1', lastSentAt: 90_000, delayMs: 5_000, escalated: false })
  assert.equal(h.scheduler.nextWatchdogDelayMs(), WATCHDOG_MIN_DELAY_MS)
})

test('scheduler: scheduleReconcile debounces rapid triggers and stopWatchdog cancels pending timers', async () => {
  const h = makeSchedulerHarness()
  try {
    h.scheduler.scheduleReconcile(h.lead, 40)
    h.scheduler.scheduleReconcile(h.worker, 40)
    h.scheduler.scheduleReconcile(h.lead, 40)
    await new Promise((resolve) => setTimeout(resolve, 90))
    await h.scheduler.whenIdle()
    assert.equal(h.calls.length, 1)
    assert.equal(h.calls[0].root, h.lead)

    // Schedule and immediately cancel via stopWatchdog -> must not fire
    h.scheduler.scheduleReconcile(h.lead, 30)
    h.scheduler.stopWatchdog()
    await new Promise((resolve) => setTimeout(resolve, 70))
    assert.equal(h.calls.length, 1)
  } finally {
    h.scheduler.stopWatchdog()
  }
})

test('scheduler: startWatchdog ignores disabled interval, runs ticks, skips terminal cached runs, tracks idle backoff, and handles tick errors', async () => {
  // Disabled when watchdogIntervalSeconds <= 0
  const disabled = makeSchedulerHarness({ settings: { watchdogIntervalSeconds: 0 } })
  disabled.scheduler.startWatchdog()
  assert.equal(disabled.scheduler.isWatchdogRunning(), false)

  // Active watchdog with an overdue stall deadline so first tick fires at WATCHDOG_MIN_DELAY_MS (250ms)
  let tickCount = 0
  const h = makeSchedulerHarness({
    startMs: 50_000,
    settings: { watchdogIntervalSeconds: 20, watchdogMaxIntervalSeconds: 120 },
    runPass: async (_root, _teamKey, opts) => {
      tickCount += 1
      assert.equal(opts.watchdog, true)
      return { actionsTaken: [], converged: false }
    },
  })
  // Use a sawRunning=true, escalated=false stall entry so deadline is 250ms AND pendingStall=false -> idleStreak increments!
  h.stallTracker.set('fast-tick', {
    teamId: 'team-lead-1',
    lastSentAt: 40_000,
    delayMs: 1_000,
    escalated: false,
    sawRunning: true,
  })
  try {
    h.scheduler.startWatchdog()
    h.scheduler.startWatchdog() // idempotent
    assert.equal(h.scheduler.isWatchdogRunning(), true)

    await new Promise((resolve) => setTimeout(resolve, 350))
    await h.scheduler.whenIdle()
    assert.ok(tickCount >= 1)

    // Remove the stall entry -> adaptive backoff should now reflect idleStreak >= 1 (>= 40_000ms)
    h.stallTracker.clear()
    assert.ok(h.scheduler.nextWatchdogDelayMs() >= 40_000)

    // scheduleReconcile resets idleStreak back to 0 -> delay returns to base 20_000ms
    h.scheduler.scheduleReconcile(h.lead, 500)
    assert.equal(h.scheduler.nextWatchdogDelayMs(), 20_000)
  } finally {
    h.scheduler.stopWatchdog()
    assert.equal(h.scheduler.isWatchdogRunning(), false)
  }

  // Watchdog resets idleStreak to 0 when actionsTaken is non-empty
  let activeTickCount = 0
  const hActive = makeSchedulerHarness({
    startMs: 50_000,
    settings: { watchdogIntervalSeconds: 20, watchdogMaxIntervalSeconds: 120 },
    runPass: async () => {
      activeTickCount += 1
      return { actionsTaken: [{ type: 'wake' }], converged: false }
    },
  })
  hActive.stallTracker.set('fast-active', {
    teamId: 'team-lead-1',
    lastSentAt: 40_000,
    delayMs: 0,
    escalated: false,
    sawRunning: true,
  })
  try {
    hActive.scheduler.startWatchdog()
    await new Promise((resolve) => setTimeout(resolve, 320))
    await hActive.scheduler.whenIdle()
    assert.ok(activeTickCount >= 1)
    hActive.stallTracker.clear()
    assert.equal(hActive.scheduler.nextWatchdogDelayMs(), 20_000)
  } finally {
    hActive.scheduler.stopWatchdog()
  }

  // Watchdog skips FINALIZED / ABORTED cached states and catches errors from ctx.agents.list()
  let shouldThrow = false
  let skippedCalls = 0
  const hSkip = makeSchedulerHarness({
    startMs: 50_000,
    ctx: {
      agentTeams: {},
      agents: {
        list: () => {
          if (shouldThrow) throw new Error('agents list failed')
          return [hSkip.lead, hSkip.worker]
        },
      },
      logger: { debug: (msg) => hSkip.debugLogs.push(msg) },
    },
    runPass: async () => {
      skippedCalls += 1
      return { actionsTaken: [], converged: false }
    },
  })
  hSkip.cachedByAgent.set(hSkip.lead, { phase: RUN_PHASE.FINALIZED })
  hSkip.stallTracker.set('fast', { teamId: 'team-lead-1', lastSentAt: 40_000, delayMs: 0, escalated: false, sawRunning: true })
  try {
    hSkip.scheduler.startWatchdog()
    await new Promise((resolve) => setTimeout(resolve, 320))
    assert.equal(skippedCalls, 0)

    shouldThrow = true
    await new Promise((resolve) => setTimeout(resolve, 320))
    assert.ok(hSkip.debugLogs.some((m) => m.includes('agents list failed')))
  } finally {
    hSkip.scheduler.stopWatchdog()
  }
})
