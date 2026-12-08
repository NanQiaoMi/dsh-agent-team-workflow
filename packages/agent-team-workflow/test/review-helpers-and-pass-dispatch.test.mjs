import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveSettings } from '../lib/config.js'
import { createWorkerDispatchGovernor } from '../lib/dispatch-governor.js'
import { createLazySpawner } from '../lib/orchestrator/dispatch.js'
import {
  createLazySpawnTimeoutController,
  runReviewerDispatchPhase,
  runWorkerDispatchPhase,
} from '../lib/orchestrator/pass-dispatch.js'
import { mergeAndProvisionAfterApproval } from '../lib/review-merge.js'
import { approvalWakePlan, notifyOwnerAfterVerdict } from '../lib/review-notify.js'
import { ITEM_STATUS } from '../lib/workflow/constants.js'
import { autoProvisionWorktrees } from '../lib/worktree-manager.js'

function execGit(cwd, args) {
  return new Promise((resolvePromise) => {
    execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 }, (error, stdout, stderr) => {
      const exitCode = error ? (Number.isInteger(error.code) ? error.code : 1) : 0
      resolvePromise({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

async function gitOk(cwd, args) {
  const res = await execGit(cwd, args)
  assert.equal(res.exitCode, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
  return res.stdout.trim()
}

async function withTempGitRepo(fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'atw-review-merge-')))
  const repo = join(dir, 'repo')
  try {
    await mkdir(repo)
    await gitOk(dir, ['init', '-q', '-b', 'main', 'repo'])
    await gitOk(repo, ['config', 'user.email', 'test@example.test'])
    await gitOk(repo, ['config', 'user.name', 'Test User'])
    await gitOk(repo, ['config', 'commit.gpgsign', 'false'])
    await writeFile(join(repo, 'README.md'), 'initial\n')
    await writeFile(join(repo, '.gitignore'), '.agentteam/\n')
    await gitOk(repo, ['add', 'README.md', '.gitignore'])
    await gitOk(repo, ['commit', '-q', '-m', 'init'])
    return await fn(repo)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function makeMemoryStore(initialState, cwd) {
  let current = initialState
  return {
    get state() {
      return current
    },
    workingDir() {
      return cwd
    },
    async readState() {
      return current
    },
    async mutateState(_agent, mutator) {
      const next = await mutator(current)
      if (next !== undefined) current = next
      return current
    },
  }
}

function makeMergeState(overrides = {}) {
  const settings = {
    ...resolveSettings({
      gitEnabled: true,
      worktreeIsolation: 'parallel',
      autoMergeWorktree: true,
      lazyWorktreeProvision: true,
      deferWorktreeProvision: true,
      autoOrchestrate: true,
      autoWakeUnblocked: true,
      integrationVerify: false,
      gitBaseBranch: 'main',
    }),
    ...(overrides.settings ?? {}),
  }
  return {
    runId: 'run-merge-1',
    rev: 1,
    goal: 'test merge',
    settings,
    git: null,
    events: [],
    items: [
      {
        id: 'T1',
        subject: 'First task',
        owner: 'w1',
        reviewers: ['r1'],
        blockedBy: [],
        status: ITEM_STATUS.PENDING,
        writeScopes: ['a.txt'],
        report: null,
        reviews: [],
        git: null,
      },
      {
        id: 'T2',
        subject: 'Second task',
        owner: 'w2',
        reviewers: ['r1'],
        blockedBy: ['T1'],
        status: ITEM_STATUS.PENDING,
        writeScopes: ['b.txt'],
        report: null,
        reviews: [],
        git: null,
      },
    ],
    ...overrides,
    settings,
  }
}

// ============================================================================
// lib/review-merge.js
// ============================================================================

test('mergeAndProvisionAfterApproval: merges approved worktree and synchronously provisions unblocked downstream when no orchestrator', async () => {
  await withTempGitRepo(async (repo) => {
    const state = makeMergeState()
    const store = makeMemoryStore(state, repo)
    const agent = { id: 'lead' }

    // Provision Wave 1 (T1 only because lazyWorktreeProvision is true)
    await autoProvisionWorktrees({ cwd: repo, state, agent, store })
    assert.ok(store.state.items[0].git?.worktreePath, 'T1 should be provisioned')
    assert.equal(store.state.items[1].git, null, 'T2 should remain unprovisioned until T1 approved')

    // Make a commit in T1's worktree and mark T1 approved
    const t1Wt = store.state.items[0].git.worktreePath
    await writeFile(join(t1Wt, 'a.txt'), 'from T1\n')
    await gitOk(t1Wt, ['add', 'a.txt'])
    await gitOk(t1Wt, ['commit', '-q', '-m', 'T1 work'])
    store.state.items[0].status = ITEM_STATUS.APPROVED

    const next = await mergeAndProvisionAfterApproval({
      cwd: repo,
      state: store.state,
      itemId: 'T1',
      agent,
      store,
      orchestrator: null,
    })

    assert.ok(next.items[0].git?.worktreeMergedAt, 'T1 should be merged into run branch')
    assert.ok(next.items[1].git?.worktreePath, 'T2 should be synchronously provisioned without orchestrator')
    const mergedContent = await readFile(join(repo, 'a.txt'), 'utf8')
    assert.equal(mergedContent, 'from T1\n')
  })
})

test('mergeAndProvisionAfterApproval: defers downstream provisioning when orchestrator is active and deferWorktreeProvision is enabled', async () => {
  await withTempGitRepo(async (repo) => {
    const state = makeMergeState()
    const store = makeMemoryStore(state, repo)
    const agent = { id: 'lead' }

    await autoProvisionWorktrees({ cwd: repo, state, agent, store })
    const t1Wt = store.state.items[0].git.worktreePath
    await writeFile(join(t1Wt, 'a.txt'), 'deferred test\n')
    await gitOk(t1Wt, ['add', 'a.txt'])
    await gitOk(t1Wt, ['commit', '-q', '-m', 'T1 work'])
    store.state.items[0].status = ITEM_STATUS.APPROVED

    const next = await mergeAndProvisionAfterApproval({
      cwd: repo,
      state: store.state,
      itemId: 'T1',
      agent,
      store,
      orchestrator: { reconcile() {} },
    })

    assert.ok(next.items[0].git?.worktreeMergedAt, 'T1 should still be merged')
    assert.equal(next.items[1].git, null, 'T2 provisioning should be deferred to orchestrator')
  })
})

test('mergeAndProvisionAfterApproval: handles merge conflicts gracefully without throwing', async () => {
  await withTempGitRepo(async (repo) => {
    const state = makeMergeState()
    const store = makeMemoryStore(state, repo)
    const agent = { id: 'lead' }

    await autoProvisionWorktrees({ cwd: repo, state, agent, store })
    const t1Wt = store.state.items[0].git.worktreePath

    // Conflicting edit on README.md in both run branch and T1 worktree
    await writeFile(join(repo, 'README.md'), 'run branch change\n')
    await gitOk(repo, ['add', 'README.md'])
    await gitOk(repo, ['commit', '-q', '-m', 'run branch edit'])

    await writeFile(join(t1Wt, 'README.md'), 'T1 conflicting change\n')
    await gitOk(t1Wt, ['add', 'README.md'])
    await gitOk(t1Wt, ['commit', '-q', '-m', 'T1 conflicting edit'])
    store.state.items[0].status = ITEM_STATUS.APPROVED

    const next = await mergeAndProvisionAfterApproval({
      cwd: repo,
      state: store.state,
      itemId: 'T1',
      agent,
      store,
      orchestrator: { reconcile() {} },
    })

    assert.equal(next.items[0].git?.worktreeMergedAt ?? null, null, 'conflicting item should not be marked merged')
    assert.ok(next.items[0].git?.worktreeMergeError || next.events.some((e) => String(e.type).includes('conflict')), 'conflict should be recorded')
  })
})

test('mergeAndProvisionAfterApproval: skips merge and provisioning when worktree/git is disabled and falls back when readState is null', async () => {
  const disabledState = makeMergeState({
    settings: { gitEnabled: false, worktreeIsolation: 'off', autoMergeWorktree: false },
  })
  const nullReadStore = {
    async readState() {
      return null
    },
    async mutateState() {
      throw new Error('should not mutate when disabled')
    },
  }

  const returned = await mergeAndProvisionAfterApproval({
    cwd: '/nonexistent-path-never-touched',
    state: disabledState,
    itemId: 'T1',
    agent: { id: 'lead' },
    store: nullReadStore,
    orchestrator: null,
  })
  assert.equal(returned, disabledState)
})

// ============================================================================
// lib/review-notify.js
// ============================================================================

test('approvalWakePlan: evaluates none, send, suppress, and defer modes accurately', () => {
  const baseState = {
    rev: 4,
    items: [
      { id: 'T1', owner: 'w1', status: ITEM_STATUS.APPROVED, blockedBy: [], reviews: [] },
      { id: 'T2', owner: 'w1', status: ITEM_STATUS.PENDING, blockedBy: ['T1'], reviews: [] },
    ],
  }

  // autoNotify !== true -> none
  assert.deepEqual(
    approvalWakePlan({ settings: { autoNotify: false }, state: baseState, owner: 'w1', itemId: 'T1' }),
    { mode: 'none', followUp: null },
  )
  assert.deepEqual(
    approvalWakePlan({ settings: {}, state: baseState, owner: 'w1', itemId: 'T1' }),
    { mode: 'none', followUp: null },
  )

  // suppressNoOpWakeups: false -> send
  const sendUnsuppressed = approvalWakePlan({
    settings: { autoNotify: true, suppressNoOpWakeups: false, autoOrchestrate: true },
    state: baseState,
    owner: 'w1',
    itemId: 'T1',
  })
  assert.equal(sendUnsuppressed.mode, 'send')
  assert.equal(sendUnsuppressed.followUp.total, 1)

  // autoOrchestrate: false -> send
  const sendNoOrch = approvalWakePlan({
    settings: { autoNotify: true, suppressNoOpWakeups: true, autoOrchestrate: false },
    state: baseState,
    owner: 'w1',
    itemId: 'T1',
  })
  assert.equal(sendNoOrch.mode, 'send')

  // Quiet + orchestrator + follow-up work -> defer
  const deferred = approvalWakePlan({
    settings: { autoNotify: true, suppressNoOpWakeups: true, autoOrchestrate: true },
    state: baseState,
    owner: 'w1',
    itemId: 'T1',
  })
  assert.equal(deferred.mode, 'defer')
  assert.deepEqual(deferred.followUp.owned, ['T2'])

  // Quiet + orchestrator + no follow-up work -> suppress
  const noFollowUpState = {
    rev: 5,
    items: [
      { id: 'T1', owner: 'w1', status: ITEM_STATUS.APPROVED, blockedBy: [], reviews: [] },
    ],
  }
  const suppressed = approvalWakePlan({
    settings: { autoNotify: true, suppressNoOpWakeups: true, autoOrchestrate: true },
    state: noFollowUpState,
    owner: 'w1',
    itemId: 'T1',
  })
  assert.equal(suppressed.mode, 'suppress')
  assert.equal(suppressed.followUp.total, 0)
})

test('notifyOwnerAfterVerdict: routes changes_requested, approved (send/suppress/defer), errors, and other statuses', async () => {
  const sent = []
  const markCalls = []
  const orchestrator = {
    markNotified(...args) {
      markCalls.push(args)
    },
  }
  const makeState = (item) => ({
    runId: 'run-1',
    rev: 7,
    goal: 'ship feature',
    items: [item],
  })
  const review = { round: 1, reviewer: 'r1', verdict: 'changes_requested', summary: 'fix bug', findings: [] }

  // 1. changes_requested with autoNotify: true -> sends, pushes notified, marks orchestrator
  {
    const item = { id: 'T1', subject: 'Build X', owner: 'w1', status: ITEM_STATUS.CHANGES_REQUESTED, blockedBy: [], reviews: [review] }
    const notified = []
    const wakeSuppressed = []
    const syncWarnings = []
    await notifyOwnerAfterVerdict({
      send: async (target, text) => {
        sent.push({ target, text })
        return null
      },
      settings: { autoNotify: true },
      state: makeState(item),
      item,
      review,
      teamKey: 'team-1',
      notified,
      wakeSuppressed,
      syncWarnings,
      orchestrator,
    })
    assert.deepEqual(notified, ['w1'])
    assert.deepEqual(syncWarnings, [])
    assert.equal(sent.length, 1)
    assert.equal(sent[0].target, 'w1')
    assert.deepEqual(markCalls, [['team-1', 'wake-worker', 'w1', 'T1', 7]])
  }

  // 2. changes_requested with send failure -> pushes syncWarnings, does not notify or mark
  {
    const item = { id: 'T1', subject: 'Build X', owner: 'w1', status: ITEM_STATUS.CHANGES_REQUESTED, blockedBy: [], reviews: [review] }
    const notified = []
    const wakeSuppressed = []
    const syncWarnings = []
    await notifyOwnerAfterVerdict({
      send: async () => 'delivery failed',
      settings: { autoNotify: true },
      state: makeState(item),
      item,
      review,
      teamKey: 'team-1',
      notified,
      wakeSuppressed,
      syncWarnings,
      orchestrator,
    })
    assert.deepEqual(notified, [])
    assert.deepEqual(syncWarnings, ['delivery failed'])
    assert.equal(markCalls.length, 1)
  }

  // 3. changes_requested with autoNotify: false -> no send
  {
    let called = false
    const item = { id: 'T1', subject: 'Build X', owner: 'w1', status: ITEM_STATUS.CHANGES_REQUESTED, blockedBy: [], reviews: [review] }
    const notified = []
    const syncWarnings = []
    await notifyOwnerAfterVerdict({
      send: async () => {
        called = true
        return null
      },
      settings: { autoNotify: false },
      state: makeState(item),
      item,
      review,
      teamKey: 'team-1',
      notified,
      wakeSuppressed: [],
      syncWarnings,
      orchestrator,
    })
    assert.equal(called, false)
    assert.deepEqual(notified, [])
    assert.deepEqual(syncWarnings, [])
  }

  // 4. approved with send mode (suppressNoOpWakeups: false) -> sends and handles both ok and error
  {
    const item = { id: 'T1', subject: 'Build X', owner: 'w1', reviewers: ['r1'], status: ITEM_STATUS.APPROVED, blockedBy: [], reviews: [] }
    const approvedRev = { round: 1, reviewer: 'r1', verdict: 'approved', summary: 'lgtm' }
    const notified = []
    const syncWarnings = []
    await notifyOwnerAfterVerdict({
      send: async () => null,
      settings: { autoNotify: true, suppressNoOpWakeups: false },
      state: makeState(item),
      item,
      review: approvedRev,
      teamKey: 'team-1',
      notified,
      wakeSuppressed: [],
      syncWarnings,
      orchestrator,
    })
    assert.deepEqual(notified, ['w1'])

    await notifyOwnerAfterVerdict({
      send: async () => 'send err',
      settings: { autoNotify: true, suppressNoOpWakeups: false },
      state: makeState(item),
      item,
      review: approvedRev,
      teamKey: 'team-1',
      notified: [],
      wakeSuppressed: [],
      syncWarnings,
      orchestrator,
    })
    assert.deepEqual(syncWarnings, ['send err'])
  }

  // 5. approved with suppress mode -> pushes wakeSuppressed, no send
  {
    let called = false
    const item = { id: 'T1', subject: 'Build X', owner: 'w1', status: ITEM_STATUS.APPROVED, blockedBy: [], reviews: [] }
    const wakeSuppressed = []
    await notifyOwnerAfterVerdict({
      send: async () => {
        called = true
        return null
      },
      settings: { autoNotify: true, suppressNoOpWakeups: true, autoOrchestrate: true },
      state: makeState(item),
      item,
      review: { round: 1, reviewer: 'r1', verdict: 'approved', summary: 'ok' },
      teamKey: 'team-1',
      notified: [],
      wakeSuppressed,
      syncWarnings: [],
      orchestrator,
    })
    assert.equal(called, false)
    assert.deepEqual(wakeSuppressed, ['w1'])
  }

  // 6. approved with defer mode -> neither sent nor suppressed
  {
    let called = false
    const item = { id: 'T1', subject: 'Build X', owner: 'w1', status: ITEM_STATUS.APPROVED, blockedBy: [], reviews: [] }
    const followUpItem = { id: 'T2', subject: 'Next', owner: 'w1', status: ITEM_STATUS.PENDING, blockedBy: ['T1'], reviews: [] }
    const notified = []
    const wakeSuppressed = []
    await notifyOwnerAfterVerdict({
      send: async () => {
        called = true
        return null
      },
      settings: { autoNotify: true, suppressNoOpWakeups: true, autoOrchestrate: true },
      state: { runId: 'run-1', rev: 7, goal: 'ship', items: [item, followUpItem] },
      item,
      review: { round: 1, reviewer: 'r1', verdict: 'approved', summary: 'ok' },
      teamKey: 'team-1',
      notified,
      wakeSuppressed,
      syncWarnings: [],
      orchestrator,
    })
    assert.equal(called, false)
    assert.deepEqual(notified, [])
    assert.deepEqual(wakeSuppressed, [])
  }

  // 7. non-terminal status (IN_REVIEW) -> no-op
  {
    let called = false
    const item = { id: 'T1', subject: 'Build X', owner: 'w1', status: ITEM_STATUS.IN_REVIEW, blockedBy: [], reviews: [] }
    await notifyOwnerAfterVerdict({
      send: async () => {
        called = true
        return null
      },
      settings: { autoNotify: true, suppressNoOpWakeups: false },
      state: makeState(item),
      item,
      review,
      teamKey: 'team-1',
      notified: [],
      wakeSuppressed: [],
      syncWarnings: [],
      orchestrator,
    })
    assert.equal(called, false)
  }
})

// ============================================================================
// lib/orchestrator/pass-dispatch.js
// ============================================================================

test('createLazySpawnTimeoutController: disabled, retry (success & failure), and escalation to lead', async () => {
  let clock = 100_000
  const lazySpawnTracker = new Map()
  const stallTracker = new Map()
  const cooldowns = new Map()
  const actionsTaken = []
  const events = []
  const notices = []
  const cleared = []
  const marked = []

  const buildController = (timeoutSec, sendOk = true) => createLazySpawnTimeoutController({
    root: { id: 'lead' },
    teamId: 'team-1',
    settings: { lazySpawnTimeoutSeconds: timeoutSec },
    now: () => clock,
    members: [{ name: 'boss', role: 'lead' }],
    actionsTaken,
    lazySpawnTracker,
    stallTracker,
    cooldowns,
    clearNotice: (...args) => cleared.push(args),
    markSentForRev: (...args) => marked.push(args),
    sendNotice: async (root, target, msg) => {
      notices.push({ root, target, msg })
      return sendOk
    },
    recordEvent: async (ev) => events.push(ev),
    getRunSettings: () => ({}),
    getStateRev: () => 9,
  })

  const item = { id: 'T1', subject: 'Worker item' }
  const key = 'team-1:lazy-spawn-worker:w1:T1'
  lazySpawnTracker.set(key, { firstSpawnedAt: 100_000, lastSpawnedAt: 100_000, retries: 0, escalated: false })
  stallTracker.set('team-1:wake-worker:w1:T1', { escalated: false })

  // Disabled when timeoutSeconds === 0
  const disabled = buildController(0)
  assert.equal(disabled.hasPending('lazy-spawn-worker', 'w1', 'T1'), false)
  assert.equal(await disabled({ kind: 'lazy-spawn-worker', targetName: 'w1', item, role: 'worker', retrySpawn: async () => true }), false)

  // Enabled, before timeout -> false
  const ctrl = buildController(30)
  assert.equal(ctrl.hasPending('lazy-spawn-worker', 'w1', 'T1'), true)
  clock = 129_999
  assert.equal(await ctrl({ kind: 'lazy-spawn-worker', targetName: 'w1', item, role: 'worker', retrySpawn: async () => true }), false)

  // First timeout: retrySpawn fails -> sets cooldown + marks rev + records retry event
  clock = 135_000
  const retried = await ctrl({ kind: 'lazy-spawn-worker', targetName: 'w1', item, role: 'worker', retrySpawn: async () => false })
  assert.equal(retried, true)
  assert.equal(cleared.length, 1)
  assert.equal(marked.length, 1)
  assert.equal(cooldowns.get(key), 135_000)
  assert.equal(events.at(-1).type, 'member/lazy-spawn-retry')
  assert.match(events.at(-1).detail, /spawn failed/)
  assert.equal(actionsTaken.at(-1).spawned, false)

  // Second timeout with sendNotice failing -> returns false, does not escalate
  clock = 170_000
  const failingCtrl = buildController(30, false)
  const failedEsc = await failingCtrl({ kind: 'lazy-spawn-worker', targetName: 'w1', item, role: 'worker', retrySpawn: async () => false })
  assert.equal(failedEsc, false)
  assert.equal(lazySpawnTracker.get(key).escalated, false)

  // Second timeout with sendNotice succeeding -> escalates to lead & marks stallTracker
  const escalated = await ctrl({ kind: 'lazy-spawn-worker', targetName: 'w1', item, role: 'worker', retrySpawn: async () => false })
  assert.equal(escalated, true)
  assert.equal(lazySpawnTracker.get(key).escalated, true)
  assert.equal(stallTracker.get('team-1:wake-worker:w1:T1').escalated, true)
  assert.equal(notices.at(-1).target, 'boss')
  assert.match(notices.at(-1).msg, /\[LEAD_ARBITRATION_REQUIRED\]/)
  assert.equal(events.at(-1).type, 'member/lazy-spawn-timeout')
  assert.equal(actionsTaken.at(-1).type, 'lazy-spawn-timeout')

  // Already escalated -> returns false
  clock = 250_000
  assert.equal(await ctrl({ kind: 'lazy-spawn-worker', targetName: 'w1', item, role: 'worker', retrySpawn: async () => true }), false)
})

test('runWorkerDispatchPhase: dispatches fresh & rework tasks, auto-claims, handles handoffs, duplicates, stalls, and active stalls', async () => {
  const claimed = []
  const dispatches = []
  const stalls = []
  const activeStalls = []
  const sentForRev = new Set()

  const state = {
    runId: 'run-w1',
    rev: 3,
    goal: 'implement module',
    settings: resolveSettings({}),
    items: [
      {
        id: 'T0',
        subject: 'Upstream',
        owner: 'w0',
        status: ITEM_STATUS.APPROVED,
        blockedBy: [],
        handoffPacket: { contract_id: 'C1', entry: 'src/a.js', exports: ['foo', 'bar'], notes: 'ready' },
      },
      {
        id: 'T1',
        subject: 'Build feature',
        owner: 'w1',
        taskId: 'task-1',
        status: ITEM_STATUS.PENDING,
        blockedBy: ['T0'],
        writeScopes: ['src/b.js'],
        definitionOfDone: ['passes tests'],
        git: { worktreePath: '/tmp/wt/T1' },
      },
      {
        id: 'T2',
        subject: 'Rework task',
        owner: 'w2',
        status: ITEM_STATUS.CHANGES_REQUESTED,
        blockedBy: [],
        reviews: [
          { round: 1, findings: [{ id: 'F1', severity: 'high', file: 'x.js', line: 10, claim: 'null deref' }] },
        ],
      },
      {
        id: 'T3',
        subject: 'Already sent task',
        owner: 'w3',
        status: ITEM_STATUS.PENDING,
        blockedBy: [],
      },
      {
        id: 'T4',
        subject: 'Running task',
        owner: 'w4',
        status: ITEM_STATUS.PENDING,
        blockedBy: [],
      },
      {
        id: 'T5',
        subject: 'Blocked task',
        owner: 'w5',
        status: ITEM_STATUS.PENDING,
        blockedBy: ['T1'],
      },
    ],
  }
  sentForRev.add('team-1:wake-worker:w3:T3:3')

  const memberMap = new Map([
    ['w1', { name: 'w1', status: 'inactive' }],
    ['w2', { name: 'w2', status: 'inactive' }],
    ['w3', { name: 'w3', status: 'inactive' }],
    ['w4', { name: 'w4', status: 'running' }],
    ['w5', { name: 'w5', status: 'inactive' }],
  ])

  const ctx = {
    agentTeams: {
      getTask: (_root, taskId) => ({ id: taskId, status: 'pending', revision: 2 }),
      updateTask: async (_root, payload) => claimed.push(payload),
    },
  }

  await runWorkerDispatchPhase({
    ctx,
    store: { workingDir: () => process.cwd() },
    root: { id: 'lead' },
    teamId: 'team-1',
    state,
    stateRev: 3,
    settings: state.settings,
    options: { force: false },
    memberMap,
    lazyEnabled: false,
    earlyStarted: new Set(),
    isThrottled: () => false,
    alreadySentForRev: (t, a, m, i, r) => sentForRev.has(`${t}:${a}:${m}:${i}:${r}`),
    tryLazySpawn: async () => false,
    enqueueDispatch: (target, payload) => {
      dispatches.push({ target, payload })
      return true
    },
    maybeHandleStall: async (info) => stalls.push(info),
    maybeHandleActiveStall: async (info) => activeStalls.push(info),
  })

  // T1 auto-claimed and dispatched with upstream handoff + DoD + worktree
  assert.equal(claimed.length, 1)
  assert.equal(claimed[0].taskId, 'task-1')
  const d1 = dispatches.find((d) => d.target === 'w1')
  assert.ok(d1)
  assert.match(d1.payload.message, /Upstream handoffs/)
  assert.match(d1.payload.message, /contract: C1/)
  assert.match(d1.payload.message, /exports: foo, bar/)
  assert.match(d1.payload.message, /passes tests/)
  assert.match(d1.payload.message, /\/tmp\/wt\/T1/)

  // T2 rework dispatched with findings digest
  const d2 = dispatches.find((d) => d.target === 'w2')
  assert.ok(d2)
  assert.equal(d2.payload.actionRecord.isRework, true)
  assert.match(d2.payload.message, /\[F1\] \(high\): x\.js:10 null deref/)
  assert.match(d2.payload.shortLine, /\[REWORK\] T2/)

  // T3 suppressed duplicate & delegated to maybeHandleStall
  assert.equal(dispatches.some((d) => d.target === 'w3'), false)
  assert.equal(stalls.length, 1)
  assert.equal(stalls[0].targetName, 'w3')
  assert.equal(stalls[0].expectedTool, 'team_flow_report')

  // T4 running -> delegated to maybeHandleActiveStall
  assert.equal(activeStalls.length, 1)
  assert.equal(activeStalls[0].targetName, 'w4')

  // T5 blocked -> not dispatched
  assert.equal(dispatches.some((d) => d.target === 'w5'), false)
})

test('runWorkerDispatchPhase: early downstream start suppresses repeat wakes and releases once upstream is approved', async () => {
  const settings = resolveSettings({ earlyDownstreamStart: true })
  const earlyStarted = new Set()
  const dispatches = []

  const state = {
    runId: 'run-early',
    rev: 1,
    goal: 'early start',
    settings,
    items: [
      {
        id: 'T1',
        subject: 'Upstream',
        owner: 'w1',
        status: ITEM_STATUS.IN_REVIEW,
        blockedBy: [],
        report: { summary: 'done', files: ['a.js'], commands: ['node --test'], evidence: 'ok', hostVerified: { ok: true } },
      },
      {
        id: 'T2',
        subject: 'Downstream',
        owner: 'w2',
        status: ITEM_STATUS.PENDING,
        blockedBy: ['T1'],
        report: null,
        git: { worktreePath: '/tmp/wt/T2' },
      },
    ],
  }
  const memberMap = new Map([['w2', { name: 'w2', status: 'inactive' }]])
  const runPass = (rev) => runWorkerDispatchPhase({
    ctx: { agentTeams: {} },
    store: { workingDir: () => process.cwd() },
    root: { id: 'lead' },
    teamId: 'team-1',
    state,
    stateRev: rev,
    settings,
    options: { force: false },
    memberMap,
    lazyEnabled: false,
    earlyStarted,
    isThrottled: () => false,
    alreadySentForRev: () => false,
    tryLazySpawn: async () => false,
    enqueueDispatch: (target, payload) => {
      dispatches.push({ target, payload })
      return true
    },
    maybeHandleStall: async () => {},
    maybeHandleActiveStall: async () => {},
  })

  // Pass 1: early-start dispatch
  await runPass(1)
  assert.equal(dispatches.length, 1)
  assert.match(dispatches[0].payload.message, /Early start: upstream T1/)
  assert.ok(earlyStarted.has('team-1:T2'))

  // Pass 2: still in review -> suppressed
  await runPass(2)
  assert.equal(dispatches.length, 1)

  // Pass 3: T1 approved -> release-worker dispatched and earlyKey cleared
  state.items[0].status = ITEM_STATUS.APPROVED
  await runPass(3)
  assert.equal(dispatches.length, 2)
  assert.equal(dispatches[1].payload.kind, 'release-worker')
  assert.match(dispatches[1].payload.message, /\[DEPENDENCY_APPROVED\]/)
  assert.equal(earlyStarted.has('team-1:T2'), false)
})

test('runWorkerDispatchPhase: lazy staffing respects concurrency governor cap and delegates pending timeout', async () => {
  const settings = resolveSettings({
    lazyStaffing: true,
    maxActiveWorkers: 1,
    briefContextDigest: false,
  })
  const state = {
    runId: 'run-lazy',
    rev: 1,
    goal: 'governed lazy spawn',
    settings,
    items: [
      { id: 'T1', subject: 'First', owner: 'w1', status: ITEM_STATUS.PENDING, blockedBy: [] },
      { id: 'T2', subject: 'Second', owner: 'w2', status: ITEM_STATUS.PENDING, blockedBy: [] },
    ],
  }
  const members = [{ name: 'lead', role: 'lead', status: 'running' }]
  const memberMap = new Map(members.map((m) => [m.name, m]))
  const spawnedNames = []
  const actionsTaken = []
  let suppressedCount = 0
  const workerGovernor = createWorkerDispatchGovernor({
    items: state.items,
    members,
    maxActiveWorkers: 1,
    onSuppressed: () => { suppressedCount += 1 },
  })
  const tryLazySpawn = createLazySpawner({
    ctx: { logger: { warn() {} } },
    roster: {
      spawnTeammate: async (_root, req) => {
        spawnedNames.push(req.name)
      },
    },
    settings,
    root: { id: 'lead' },
    teamId: 'team-1',
    members,
    memberMap,
    workerGovernor,
    actionsTaken,
    isThrottled: () => false,
    alreadySentForRev: () => false,
    markNotified: () => {},
    getStateRev: () => 1,
    itemProgressFingerprint: () => 'fp',
    lazyEnabled: true,
    force: false,
  })

  const timeoutCalls = []
  const maybeHandleLazySpawnTimeout = async (args) => {
    timeoutCalls.push(args)
    return true
  }
  maybeHandleLazySpawnTimeout.hasPending = (_kind, name) => name === 'w2'

  await runWorkerDispatchPhase({
    ctx: { agentTeams: {} },
    store: { workingDir: () => process.cwd() },
    root: { id: 'lead' },
    teamId: 'team-1',
    state,
    stateRev: 1,
    settings,
    options: { force: false },
    memberMap,
    lazyEnabled: true,
    earlyStarted: new Set(),
    isThrottled: () => false,
    alreadySentForRev: () => false,
    tryLazySpawn,
    enqueueDispatch: () => true,
    maybeHandleStall: async () => {},
    maybeHandleActiveStall: async () => {},
    maybeHandleLazySpawnTimeout,
  })

  // w1 spawned (takes the 1 active worker slot); w2 had pending timeout so delegated to timeout controller
  assert.deepEqual(spawnedNames, ['w1'])
  assert.equal(timeoutCalls.length, 1)
  assert.equal(timeoutCalls[0].targetName, 'w2')

  // Retrying w2 via tryLazySpawn is capped by workerGovernor (maxActiveWorkers = 1)
  const retryResult = await timeoutCalls[0].retrySpawn()
  assert.equal(retryResult, false)
  assert.equal(suppressedCount, 1)
})

test('runReviewerDispatchPhase: dispatches initial review, re-review, lazy-spawn reviewer, stalls, and skips non-review items', async () => {
  const dispatches = []
  const lazySpawns = []
  const stalls = []
  const activeStalls = []
  const diffCalls = []
  const sentForRev = new Set(['team-1:wake-reviewer:r-stalled:T1:5'])

  const settings = resolveSettings({ lazyStaffing: true })
  const state = {
    runId: 'run-rev',
    rev: 5,
    goal: 'review items',
    settings,
    items: [
      {
        id: 'T1',
        subject: 'Initial review item',
        owner: 'w1',
        status: ITEM_STATUS.IN_REVIEW,
        reviewers: ['r1', { name: 'r-lazy' }, 'r-stalled', 'r-running', ''],
        report: { summary: 'implemented T1', files: ['src/a.js'], commands: ['node --test'], evidence: 'all green' },
        reviews: [
          { round: 1, reviewer: 'r1', status: 'pending' },
          { round: 1, reviewer: 'r-lazy', status: 'pending' },
          { round: 1, reviewer: 'r-stalled', status: 'pending' },
          { round: 1, reviewer: 'r-running', status: 'pending' },
        ],
      },
      {
        id: 'T2',
        subject: 'Re-review item',
        owner: 'w2',
        status: ITEM_STATUS.IN_REVIEW,
        reviewers: ['r2'],
        report: { summary: 'fixed findings', files: ['src/b.js'], commands: ['node --test'], evidence: 'fixed' },
        reviews: [
          { round: 1, reviewer: 'r2', status: 'submitted', verdict: 'changes_requested', reviewedSha: 'abc1234', summary: 'fix', findings: [] },
          { round: 2, reviewer: 'r2', status: 'pending' },
        ],
      },
      {
        id: 'T3',
        subject: 'Already approved',
        owner: 'w3',
        status: ITEM_STATUS.APPROVED,
        reviewers: ['r1'],
        report: { summary: 'done' },
        reviews: [],
      },
    ],
  }

  const memberMap = new Map([
    ['r1', { name: 'r1', status: 'inactive' }],
    ['r2', { name: 'r2', status: 'inactive' }],
    ['r-stalled', { name: 'r-stalled', status: 'inactive' }],
    ['r-running', { name: 'r-running', status: 'running' }],
  ])

  await runReviewerDispatchPhase({
    store: { workingDir: () => process.cwd() },
    root: { id: 'lead' },
    teamId: 'team-1',
    state,
    stateRev: 5,
    settings,
    options: { force: false },
    memberMap,
    lazyEnabled: true,
    isThrottled: () => false,
    alreadySentForRev: (t, a, m, i, r) => sentForRev.has(`${t}:${a}:${m}:${i}:${r}`),
    computeDiffForItem: async (item, sinceSha) => {
      diffCalls.push({ itemId: item.id, sinceSha })
      return 'diff --git a/src/a.js b/src/a.js\n+export const ok = true'
    },
    tryLazySpawn: async (req) => {
      lazySpawns.push(req)
      return true
    },
    enqueueDispatch: (target, payload) => {
      dispatches.push({ target, payload })
      return true
    },
    maybeHandleStall: async (info) => stalls.push(info),
    maybeHandleActiveStall: async (info) => activeStalls.push(info),
  })

  // r1 got initial [REVIEW] dispatch
  const d1 = dispatches.find((d) => d.target === 'r1')
  assert.ok(d1)
  assert.match(d1.payload.shortLine, /\[REVIEW\] T1/)
  assert.equal(d1.payload.kind, 'wake-reviewer')

  // r-lazy was lazy-spawned
  assert.equal(lazySpawns.length, 1)
  assert.equal(lazySpawns[0].name, 'r-lazy')
  assert.equal(lazySpawns[0].kind, 'lazy-spawn-reviewer')

  // r-stalled delegated to maybeHandleStall
  assert.equal(stalls.length, 1)
  assert.equal(stalls[0].targetName, 'r-stalled')
  assert.equal(stalls[0].expectedTool, 'team_flow_review_submit')

  // r-running delegated to maybeHandleActiveStall
  assert.equal(activeStalls.length, 1)
  assert.equal(activeStalls[0].targetName, 'r-running')

  // r2 got [RE-REVIEW] dispatch with sinceSha = 'abc1234'
  const d2 = dispatches.find((d) => d.target === 'r2')
  assert.ok(d2)
  assert.match(d2.payload.shortLine, /\[RE-REVIEW\] T2/)
  assert.ok(diffCalls.some((c) => c.itemId === 'T2' && c.sinceSha === 'abc1234'))

  // T3 (APPROVED) was skipped
  assert.equal(dispatches.some((d) => d.payload.itemId === 'T3'), false)
})
