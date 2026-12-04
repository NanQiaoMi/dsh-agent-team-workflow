#!/usr/bin/env node
/**
 * Runtime efficiency bench for docs/43 (v2.5).
 *
 * Measures the *structural* costs that dominate agent wall-clock: full state
 * reads, state writes, git subprocess calls, worktree provisioning, duplicate
 * verification executions, and stall detection latency. These are stable and
 * deterministic, unlike token counts or model latency, so CI can enforce them.
 *
 * Usage:
 *   node bench/measure-runtime.mjs            # print measurements
 *   node bench/measure-runtime.mjs --check    # fail when a regression budget is exceeded
 *   node bench/measure-runtime.mjs --write    # refresh docs/evidence/runtime-baseline.md
 */

import { execFile, execFileSync } from 'node:child_process'
import { access, chmod, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

import { clearGitSnapshotCache, getGitSnapshot } from '../../dsh-git-graph/lib/git-engine.js'
import { createToolSandbox } from '../../tool-guard-kit/index.js'
import { resolveSettings } from '../lib/config.js'
import { buildSnapshot } from '../lib/dashboard.js'
import { buildEfficiency } from '../lib/dashboard/efficiency.js'
import { registerDashboardRoute, SNAPSHOT_PATH } from '../lib/dashboard-route.js'
import { createOrchestrator } from '../lib/orchestrator.js'
import { createStore } from '../lib/store.js'
import { summarizeTranscript } from '../lib/transcript.js'
import * as G from '../lib/git.js'
import { verifyWithCache } from '../lib/verify-cache.js'
import * as W from '../lib/workflow.js'
import { autoMergeApprovedWorktree, createApprovalMergeContext, provisionWorktrees } from '../lib/worktree-manager.js'
import { mountClient } from './client-harness.mjs'
import { TIMELINE_LIMITS, createTimelineRecorder } from '../lib/timeline.js'

const CHECK = process.argv.includes('--check')
const WRITE = process.argv.includes('--write')
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const NOW = '2026-11-29T00:00:00.000Z'
// docs/44 P-a ceilings: measured 100,500 B (snapshot) / 10,931 B (efficiency) + ~25% headroom.
const SNAPSHOT_BYTES_BUDGET = 125_000
const EFFICIENCY_BYTES_BUDGET = 14_000
// docs/45 B4 ceiling (ADR-041): measured 22,515 B for the efficiency block of a
// fully recorded 50-item board (every item at the 16-entry cap) + ~25% headroom.
const EFFICIENCY_TIMELINE_BYTES_BUDGET = 28_000
// docs/45 P-b ceiling: measured 1,805 (finalized) / 1,832 (live) elements per board render + ~25% headroom.
const CLIENT_RENDER_ELEMENTS_BUDGET = 2_300
/** Finalized board with the grouped history open at the route's 200-line cap (docs/45 W5-b): measured + ~25%. */
const CLIENT_HISTORY_RENDER_ELEMENTS_BUDGET = 2_950
/** Panels a full 50-item board must render; their absence means an error card, not a cheaper board. */
const CLIENT_REQUIRED_PANELS = ['atw-panel--flow', 'atw-panel--topo', 'atw-eff', 'atw-panel--events']

/** Run one child process and normalize its result. */
function realExec(file, args, options = {}) {
  return new Promise((resolvePromise) => {
    execFile(
      file,
      args,
      { cwd: options.cwd, timeout: options.timeout ?? 60_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const exitCode = error === null || error === undefined ? 0 : Number.isInteger(error.code) ? error.code : 1
        resolvePromise({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      },
    )
  })
}

async function gitRun(cwd, args) {
  const result = await realExec('git', args, { cwd })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

async function withTempDir(prefix, fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function withRepo(fn) {
  return withTempDir('atw-runtime-', async (dir) => {
    const repo = join(dir, 'repo')
    await gitRun(dir, ['init', '-q', '-b', 'main', 'repo'])
    await gitRun(repo, ['config', 'user.email', 'agentteam-bench@example.test'])
    await gitRun(repo, ['config', 'user.name', 'Agent Team Bench'])
    await gitRun(repo, ['config', 'commit.gpgsign', 'false'])
    await writeFile(join(repo, 'README.md'), '# runtime bench\n')
    await writeFile(join(repo, '.gitignore'), '.agentteam/\nverify-runs.log\n')
    await gitRun(repo, ['add', '.'])
    await gitRun(repo, ['commit', '-q', '-m', 'initial commit'])
    return fn({ dir, repo })
  })
}

/** Minimal Agent Team context for orchestrator/store paths. */
function createHarness(cwd, { workerCount = 0, reviewer = false } = {}) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const members = [{ name: 'lead', role: 'lead', id: lead.id, status: 'running' }]
  for (let index = 1; index <= workerCount; index += 1) {
    members.push({ name: `worker-${index}`, role: 'worker', id: `session-w${index}`, status: 'inactive' })
  }
  if (reviewer) members.push({ name: 'rev-1', role: 'reviewer', id: 'session-r1', status: 'inactive' })
  const messages = []

  const agentTeams = {
    tryMembership(agent) {
      const member = members.find((candidate) => candidate.id === agent?.id)
      return member ? { root: lead, id: agent.id, name: member.name, role: member.role } : undefined
    },
    listMembers() {
      return members.map((member) => ({ ...member, diagnostics: [] }))
    },
    async sendMessage(caller, request) {
      messages.push({ target: request.target, text: request.content?.[0]?.text ?? '' })
      return { messageId: `msg-${messages.length}` }
    },
    listTasks() {
      return []
    },
  }

  const ctx = {
    agentTeams,
    agents: {
      list: () => [lead],
      get: () => lead,
    },
    workingDirectory: { get: () => cwd },
    logger: { warn: () => {}, debug: () => {} },
  }
  return { ctx, lead, members, messages }
}

function makeItem(id, owner, overrides = {}) {
  return {
    id,
    subject: `Bench item ${id}`,
    owner,
    role: 'implementer',
    writeScopes: [`src/${id}/`],
    blockedBy: [],
    definitionOfDone: [`${id} is done`],
    needsReview: true,
    reviewers: ['rev-1'],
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

function makeState({ runId, settings, items }) {
  return W.createRun({
    workflowVersion: W.WORKFLOW_VERSION,
    runId,
    teamId: 'session-lead',
    objective: 'Runtime efficiency benchmark',
    acceptanceCriteria: ['bench completes'],
    constraints: [],
    settings,
    items,
    actor: 'bench',
    now: NOW,
  })
}

/** Count orchestrator-facing store calls without touching production code. */
function instrumentStore(base) {
  const counters = { readState: 0, mutateState: 0, writeState: 0 }
  const wrapped = Object.create(base)
  for (const name of ['readState', 'mutateState', 'writeState']) {
    wrapped[name] = async (...args) => {
      counters[name] += 1
      return base[name](...args)
    }
  }
  return { store: wrapped, counters }
}

/**
 * Put a logging `git` shim first on PATH so every git subprocess is counted.
 * macOS/Linux only; CI runs ubuntu-latest.
 */
async function createGitCounter() {
  if (process.platform === 'win32') return { enabled: false, count: async () => null, adds: async () => null, reset: async () => {}, restore: async () => {} }
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  const dir = await mkdtemp(join(tmpdir(), 'atw-git-shim-'))
  const logPath = join(dir, 'calls.log')
  await writeFile(logPath, '')
  const shim = join(dir, 'git')
  await writeFile(shim, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logPath}"\nexec "${realGit}" "$@"\n`)
  await chmod(shim, 0o755)
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${dir}:${previousPath}`
  // A freshly written script pays the OS executable-scan cost on its first
  // run (2.8-3.1s observed on macOS). Warm the shim up before callers start
  // their timers, otherwise the first git call inside a measured block
  // absorbs that cost and the reported duration is off by seconds.
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
  } catch {
    // Warmup is best-effort; the shim still forwards every real call.
  }
  // Keep the warmup call out of the log even if a caller forgets to reset.
  await writeFile(logPath, '')
  const lines = async () => (await readFile(logPath, 'utf8')).split('\n').filter(Boolean)
  return {
    enabled: true,
    count: async () => (await lines()).length,
    adds: async () => (await lines()).filter((line) => /\bworktree add\b/.test(line)).length,
    reset: async () => {
      await writeFile(logPath, '')
    },
    restore: async () => {
      process.env.PATH = previousPath
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    },
  }
}

function median(values) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

async function scenarioReconcile() {
  return withTempDir('atw-runtime-reconcile-', async (dir) => {
    const harness = createHarness(dir, { workerCount: 8, reviewer: true })
    const settings = resolveSettings({
      autoOrchestrate: true,
      gitEnabled: false,
      autoStaff: false,
      watchdogIntervalSeconds: 0,
      maxStallNudges: 2,
      stallNudgeDelaySeconds: 45,
    })
    const base = createStore({ ctx: harness.ctx, settings })
    const items = Array.from({ length: 8 }, (_, index) => makeItem(`W${index + 1}`, `worker-${index + 1}`))
    await base.writeState(harness.lead, makeState({ runId: 'bench-reconcile', settings, items }))

    let fakeNow = 0
    const { store, counters } = instrumentStore(base)
    const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings, now: () => fakeNow })

    const started = performance.now()
    await orchestrator.reconcile(harness.lead, { force: true })
    const firstPassMs = performance.now() - started
    for (let pass = 0; pass < 4; pass += 1) await orchestrator.reconcile(harness.lead)
    const reads5 = counters.readState
    const writesIdle = counters.mutateState

    fakeNow = 46_000
    await orchestrator.reconcile(harness.lead)
    const writesStall = counters.mutateState - writesIdle

    return {
      reads5,
      writesIdle,
      writesStall,
      firstPassMs,
      actions: harness.messages.length,
    }
  })
}

async function scenarioStallLatency() {
  return withTempDir('atw-runtime-stall-', async (dir) => {
    const harness = createHarness(dir, { workerCount: 1, reviewer: true })
    const settings = resolveSettings({
      autoOrchestrate: true,
      gitEnabled: false,
      autoStaff: false,
      watchdogIntervalSeconds: 0,
      maxStallNudges: 2,
      stallNudgeDelaySeconds: 45,
    })
    const base = createStore({ ctx: harness.ctx, settings })
    const items = [makeItem('W1', 'worker-1')]
    await base.writeState(harness.lead, makeState({ runId: 'bench-stall', settings, items }))

    let fakeNow = 0
    const { store } = instrumentStore(base)
    const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings, now: () => fakeNow })
    await orchestrator.reconcile(harness.lead, { force: true })

    let firstNudgeSeconds = null
    for (let second = 1; second <= 60; second += 1) {
      fakeNow = second * 1000
      await orchestrator.reconcile(harness.lead)
      if (harness.messages.some((message) => message.text.includes('[STALL_NUDGE'))) {
        firstNudgeSeconds = second
        break
      }
    }
    return { firstNudgeSeconds }
  })
}

async function scenarioProvisionAndMerge(repo) {
  const harness = createHarness(repo, { workerCount: 4, reviewer: true })
  const settings = resolveSettings({
    gitEnabled: true,
    gitBaseBranch: 'main',
    worktreeIsolation: 'parallel',
    autoWorktree: true,
    lazyWorktreeProvision: true,
    autoStaff: false,
    artifactsDir: '.agentteam',
    // This scenario gates exact subprocess counts, not throughput. Provision
    // serially: concurrent `git worktree add` can race on repository metadata
    // and retry once (production handles it), which would add two calls on
    // slow runners and make the budget depend on CI timing.
    worktreeProvisionConcurrency: 1,
  })
  const base = createStore({ ctx: harness.ctx, settings })
  const items = Array.from({ length: 4 }, (_, index) => makeItem(`P${index + 1}`, `worker-${index + 1}`))
  const initialState = makeState({ runId: 'bench-provision', settings, items })
  initialState.git = { ...(initialState.git ?? {}), branch: 'agentteam/bench-provision', base: 'main', remote: 'origin' }
  await base.writeState(harness.lead, initialState)
  await gitRun(repo, ['branch', 'agentteam/bench-provision'])

  const { store, counters } = instrumentStore(base)
  const gitCounter = await createGitCounter()
  let provision = null
  try {
    await gitCounter.reset()
    const started = performance.now()
    const state = await store.readState(harness.lead)
    const result = await provisionWorktrees({
      cwd: repo,
      state,
      itemIds: items.map((item) => item.id),
      agent: harness.lead,
      store,
    })
    if (result.ok !== true) throw new Error(`provisionWorktrees failed: ${result.error ?? result.reason ?? 'unknown'}`)
    provision = {
      durationMs: performance.now() - started,
      gitCalls: await gitCounter.count(),
      worktreeAdds: await gitCounter.adds(),
      stateReads: counters.readState,
      stateWrites: counters.mutateState,
    }
  } finally {
    await gitCounter.restore()
  }

  const provisioned = await store.readState(harness.lead)
  for (const item of provisioned.items) {
    const worktree = item.git?.worktreePath
    if (!worktree) throw new Error(`item ${item.id} has no worktree after provisioning`)
    await writeFile(join(worktree, `change-${item.id}.txt`), `${item.id}\n`)
    await gitRun(worktree, ['add', '-A'])
    await gitRun(worktree, ['commit', '-q', '-m', `work ${item.id}`])
  }
  await store.mutateState(harness.lead, (current) => {
    for (const item of current.items) item.status = W.ITEM_STATUS.APPROVED
    return current
  })

  const mergeCounter = await createGitCounter()
  let merge = null
  try {
    await mergeCounter.reset()
    const before = { ...counters }
    const started = performance.now()
    // Mirror the orchestrator's merge loop: one state read, then merge the
    // first two approved items and update the in-memory records in place.
    const mergeState = await store.readState(harness.lead)
    const mergeContext = await createApprovalMergeContext({ cwd: repo, state: mergeState })
    for (const id of items.slice(0, 2).map((item) => item.id)) {
      const result = await autoMergeApprovedWorktree({ cwd: repo, state: mergeState, itemId: id, agent: harness.lead, store, repo: mergeContext })
      if (!result.ok) throw new Error(`autoMergeApprovedWorktree(${id}) failed: ${result.error ?? result.reason ?? 'unknown'}`)
      const target = mergeState.items.find((item) => item.id === id)
      if (target) target.git = { ...(target.git ?? {}), worktreeMergedAt: result.mergedAt }
    }
    merge = {
      durationMs: performance.now() - started,
      gitCalls: await mergeCounter.count(),
      stateReads: counters.readState - before.readState,
      stateWrites: counters.mutateState - before.mutateState,
    }
  } finally {
    await mergeCounter.restore()
  }

  return { provision, merge }
}

async function scenarioVerifyChain(repo) {
  const command = "printf 'x\\n' >> verify-runs.log"
  const cacheFile = join(repo, '.agentteam', 'verify-cache.json')
  const started = performance.now()
  let cacheHits = 0
  for (let stage = 0; stage < 3; stage += 1) {
    const result = await verifyWithCache({ cwd: repo, commands: [command, command], timeoutMs: 30_000, cacheFile })
    if (!result.ok) throw new Error(`verifyWithCache stage ${stage + 1} failed: ${result.error ?? 'unknown'}`)
    cacheHits += result.cacheHits
  }
  const runs = (await readFile(join(repo, 'verify-runs.log'), 'utf8')).split('\n').filter(Boolean).length
  return { executions: runs, cacheHits, durationMs: performance.now() - started }
}

async function scenarioStateSize() {
  return withTempDir('atw-runtime-state-', async (dir) => {
    const harness = createHarness(dir, { workerCount: 0, reviewer: false })
    const settings = resolveSettings({ gitEnabled: false })
    const store = createStore({ ctx: harness.ctx, settings })

    const report = {
      summary: 'x'.repeat(2000),
      files: ['src/core/a.js'],
      commands: [{ command: 'npm test', exitCode: 0, note: null }],
      evidence: ['4 passing'],
      openQuestions: [],
      risks: [],
      deviation: null,
    }
    const review = {
      round: 1,
      reportSeq: 1,
      reviewer: 'rev-1',
      requestedBy: 'worker-1',
      requestedAt: NOW,
      status: 'submitted',
      verdict: 'request_changes',
      summary: 'y'.repeat(1000),
      findings: [
        { id: 'F1', severity: 'major', file: 'src/core/a.js', line: 3, claim: 'z'.repeat(600), suggestion: null, resolution: null },
      ],
      evidenceChecked: ['read src/core/a.js'],
    }
    const items = Array.from({ length: 20 }, (_, index) => makeItem(`S${index + 1}`, 'worker-1', { report, reviews: [review, review] }))
    const state = makeState({ runId: 'bench-state', settings, items })
    // Go through appendEvent so the fixture measures the production event cap
    // and MAX_EVENTS trimming instead of bypassing both.
    for (let index = 0; index < 250; index += 1) {
      W.appendEvent(state, { at: NOW, type: 'bench/event', actor: 'bench', detail: `${index}:${'e'.repeat(4000)}` })
    }
    await store.writeState(harness.lead, state)
    const filePath = store.statePath(harness.lead)
    const { size } = await stat(filePath)

    const readTimes = []
    for (let iteration = 0; iteration < 20; iteration += 1) {
      const started = performance.now()
      await store.readState(harness.lead)
      readTimes.push(performance.now() - started)
    }
    const mutateTimes = []
    for (let iteration = 0; iteration < 10; iteration += 1) {
      const started = performance.now()
      await store.mutateState(harness.lead, (current) => current)
      mutateTimes.push(performance.now() - started)
    }
    return { bytes: size, readMs: median(readTimes), mutateMs: median(mutateTimes) }
  })
}

/**
 * Count deep-clone-style work (JSON parse/stringify, structuredClone) during
 * `fn`. These are the only allocations that can turn a hot path or a cache hit
 * into a full-state copy, so 0 is the meaningful structural assertion.
 */
async function measureCloneWork(fn) {
  const originalParse = JSON.parse
  const originalStringify = JSON.stringify
  const originalClone = globalThis.structuredClone
  let calls = 0
  JSON.parse = (...args) => {
    calls += 1
    return originalParse(...args)
  }
  JSON.stringify = (...args) => {
    calls += 1
    return originalStringify(...args)
  }
  globalThis.structuredClone = (...args) => {
    calls += 1
    return originalClone(...args)
  }
  try {
    await fn()
  } finally {
    JSON.parse = originalParse
    JSON.stringify = originalStringify
    globalThis.structuredClone = originalClone
  }
  return calls
}

/**
 * Guard + store hot path: 1,000 synchronous policy checks and 1,000 zero-copy
 * state peeks must not deep-clone the ~300 KB board even once.
 */
async function scenarioHotPath() {
  return withTempDir('atw-runtime-hotpath-', async (dir) => {
    const harness = createHarness(dir, { workerCount: 2, reviewer: true })
    const settings = resolveSettings({ gitEnabled: false })
    const store = createStore({ ctx: harness.ctx, settings })
    const items = [makeItem('W1', 'worker-1'), makeItem('W2', 'worker-2')]
    await store.writeState(harness.lead, makeState({ runId: 'bench-hotpath', settings, items }))
    const firstPeek = store.peekCachedState(harness.lead)
    if (firstPeek === null) throw new Error('peekCachedState returned null after a write')
    const sandbox = createToolSandbox({
      policies: settings.roles,
      resolveSubject: () => ({ key: 'worker-1', role: 'implementer' }),
    })
    const exec = { name: 'read', agent: harness.members[1], arguments: { path: 'src/W1/a.js' } }
    sandbox.check(exec) // warm the compiled policy path

    const peekCloneWork = await measureCloneWork(() => {
      for (let index = 0; index < 1000; index += 1) store.peekCachedState(harness.lead)
    })
    const guardStarted = performance.now()
    const guardCloneWork = await measureCloneWork(() => {
      for (let index = 0; index < 1000; index += 1) sandbox.check(exec)
    })
    const guardMs = performance.now() - guardStarted
    return {
      peekCloneWork,
      guardCloneWork,
      guardMs,
      identity: store.peekCachedState(harness.lead) === firstPeek,
    }
  })
}

/** Dashboard cache hit: an unchanged poll must not read state, clone or parse. */
async function scenarioDashboardCache() {
  return withTempDir('atw-runtime-dashboard-', async (dir) => {
    const harness = createHarness(dir, { workerCount: 3, reviewer: true })
    const settings = resolveSettings({ gitEnabled: false, artifactsDir: '.agentteam', writeArtifacts: true })
    const base = createStore({ ctx: harness.ctx, settings })
    const items = Array.from({ length: 3 }, (_, index) => makeItem(`D${index + 1}`, `worker-${index + 1}`))
    await base.writeState(harness.lead, makeState({ runId: 'bench-dashboard', settings, items }))

    let reads = 0
    const store = Object.create(base)
    store.readState = async (...args) => {
      reads += 1
      return base.readState(...args)
    }
    const registered = []
    const connection = { fetch: { register: (route) => { registered.push(route); return () => {} } } }
    registerDashboardRoute({ connection, ctx: harness.ctx, store, settings })
    const route = registered[0]
    const url = `http://bench.local${SNAPSHOT_PATH}?session=session-lead`
    const first = await route.fetch(new Request(url))
    const body = await first.text()
    if (first.status !== 200) throw new Error(`first board GET failed: ${first.status}`)
    const etag = first.headers.get('etag')
    reads = 0

    let status = 0
    const cloneWork = await measureCloneWork(async () => {
      const second = await route.fetch(new Request(url, { headers: { 'if-none-match': etag } }))
      status = second.status
      await second.text()
    })
    let devkitCreated = 1
    try {
      await access(join(dir, '.agentteam', 'devkit'))
    } catch {
      devkitCreated = 0
    }
    return {
      status,
      reads,
      cloneWork,
      bodyBytes: Buffer.byteLength(body),
      devkitCreated,
    }
  })
}

/** Transcript projection: 5,000 events must cost O(limit), not O(N). */
/**
 * Board snapshot cost on a large run (docs/44 P-a): 50 items in 10 dependent
 * waves, each reviewed twice (one change request), plus 5,000 events pushed
 * through the production `appendEvent` cap. Byte sizes are deterministic and
 * gated; build times are informational.
 */
function scenarioBoardSnapshot() {
  const base = Date.parse(NOW)
  const at = (seconds) => new Date(base + seconds * 1000).toISOString()
  const items = Array.from({ length: 50 }, (_, index) => {
    const wave = Math.floor(index / 5)
    const start = 60 + wave * 300
    const review = (round, offset, verdict) => ({
      round, reportSeq: round, reviewer: `rev-${(index % 3) + 1}`, requestedBy: `worker-${(index % 4) + 1}`,
      requestedAt: at(start + offset), status: 'submitted', verdict, summary: 'checked', findings: [], evidenceChecked: ['ran tests'],
      submittedAt: at(start + offset + 40),
    })
    return makeItem(`B${index + 1}`, `worker-${(index % 4) + 1}`, {
      blockedBy: wave === 0 ? [] : [`B${(wave - 1) * 5 + 1}`, `B${(wave - 1) * 5 + 2}`],
      status: W.ITEM_STATUS.APPROVED,
      createdAt: NOW,
      reportedAt: at(start + 200),
      approvedAt: at(start + 250),
      approvedBy: `rev-${(index % 3) + 1}`,
      reviewSeq: 2,
      reviews: [review(1, 100, 'request_changes'), review(2, 200, 'approve')],
      report: { summary: 'done', files: [`src/B${index + 1}/a.js`], commands: [{ command: 'npm test', exitCode: 0, note: null }], evidence: ['ok'], openQuestions: [], risks: [], deviation: null },
    })
  })
  const state = makeState({ runId: 'bench-board', settings: resolveSettings({ gitEnabled: false }), items })
  state.finalizedAt = at(60 + 10 * 300 + 30)
  for (let index = 0; index < 5000; index += 1) {
    W.appendEvent(state, { at: at(index % 3000), type: index % 7 === 0 ? 'verify/cache-hit' : 'bench/event', actor: 'bench', detail: `${index}` })
  }
  const routing = Object.fromEntries([['lead', { role: 'lead', calls: 40 }], ...Array.from({ length: 4 }, (_, i) => [`worker-${i + 1}`, { role: 'implementer', calls: 25 }])])
  const input = { state, team: { me: { name: 'lead', role: 'lead' }, members: [], tasks: [] }, artifacts: null, routing, ledger: [], now: state.finalizedAt, diagnostics: { boardSource: 'file', warnings: [] } }
  const snapshotTimes = []
  const efficiencyTimes = []
  let snapshot = null
  let efficiency = null
  for (let iteration = 0; iteration < 20; iteration += 1) {
    let started = performance.now()
    snapshot = buildSnapshot(input)
    snapshotTimes.push(performance.now() - started)
    started = performance.now()
    efficiency = buildEfficiency(state, { now: state.finalizedAt, routing })
    efficiencyTimes.push(performance.now() - started)
  }
  // A live variant of the same board: the last two waves still in flight and a
  // populated roster, so the running-only panels render too (docs/45 P-b).
  const live = structuredClone(state)
  live.finalizedAt = null
  live.phase = 'executing'
  live.items.forEach((item, index) => {
    if (index < 40) return
    item.status = index < 45 ? W.ITEM_STATUS.IN_REVIEW : W.ITEM_STATUS.RUNNING
    item.approvedAt = null
    item.approvedBy = null
    if (index >= 45) { item.reportedAt = null; item.report = null; item.reviews = []; item.reviewSeq = 0 }
  })
  const liveNow = at(60 + 9 * 300 + 120)
  const roster = [
    { name: 'lead', role: 'lead', status: 'running' },
    ...Array.from({ length: 4 }, (_, i) => ({ name: `worker-${i + 1}`, role: 'implementer', status: i < 2 ? 'running' : 'inactive' })),
    ...Array.from({ length: 3 }, (_, i) => ({ name: `rev-${i + 1}`, role: 'reviewer', status: i === 0 ? 'running' : 'inactive' })),
  ]
  const liveSnapshot = buildSnapshot({ ...input, state: live, team: { me: { name: 'lead', role: 'lead' }, members: roster, tasks: [] }, now: liveNow })
  return {
    state,
    input,
    snapshot,
    liveSnapshot,
    snapshotBytes: Buffer.byteLength(JSON.stringify(snapshot), 'utf8'),
    efficiencyBytes: Buffer.byteLength(JSON.stringify(efficiency), 'utf8'),
    criticalPathItems: efficiency.criticalPath.items.length,
    snapshotMs: median(snapshotTimes),
    efficiencyMs: median(efficiencyTimes),
  }
}

/**
 * Efficiency timeline worst case (docs/45 B4, ADR-041): drive the recorder
 * over the 50-item board through 2,000 commits — every item cycling through
 * far more phase changes than it keeps, the whole roster toggling busy/idle,
 * and the token total growing on every commit — then measure what persists
 * and what the snapshot carries. All counts are deterministic.
 */
function scenarioTimeline(board) {
  const base = Date.parse(board.state.createdAt)
  let clock = base
  let tokens = 0
  const recorder = createTimelineRecorder({ now: () => clock, tokensTotal: () => tokens })
  const statuses = [W.ITEM_STATUS.PENDING, W.ITEM_STATUS.IN_REVIEW, W.ITEM_STATUS.CHANGES_REQUESTED]
  const roster = ['lead', 'worker-1', 'worker-2', 'worker-3', 'worker-4', 'rev-1', 'rev-2', 'rev-3']
  let previous = null
  let state = structuredClone(board.state)
  for (const item of state.items) delete item.timeline
  for (let commit = 0; commit < 2000; commit += 1) {
    clock = base + commit * 1500
    tokens += 2_000
    const member = roster[commit % roster.length]
    recorder.memberStatus('bench', { name: member, role: member === 'lead' ? 'lead' : 'teammate' }, commit % 2 === 0 ? 'running' : 'idle')
    const item = state.items[commit % state.items.length]
    if (commit % 3 === 0) recorder.dispatched('bench', item.id)
    item.status = statuses[commit % statuses.length]
    const next = structuredClone(state)
    recorder.apply('bench', previous, next)
    previous = next
    state = structuredClone(next)
  }
  for (const item of state.items) item.status = W.ITEM_STATUS.APPROVED
  const final = structuredClone(state)
  recorder.apply('bench', previous, final)
  final.finalizedAt = board.state.finalizedAt
  const snapshot = buildSnapshot({ ...board.input, state: final })
  return {
    maxItemEntries: Math.max(...final.items.map((item) => (Array.isArray(item.timeline) ? item.timeline.length : 0))),
    tokenSamples: final.timeline.tokens.length,
    members: Object.keys(final.timeline.members).length,
    stateBytesAdded: Buffer.byteLength(JSON.stringify(final), 'utf8') - Buffer.byteLength(JSON.stringify(board.state), 'utf8'),
    snapshotBytes: Buffer.byteLength(JSON.stringify(snapshot), 'utf8'),
    efficiencyBytes: Buffer.byteLength(JSON.stringify(snapshot.run.efficiency), 'utf8'),
    recorded: snapshot.run.efficiency.recorded === true,
    snapshot,
  }
}

/**
 * Board webview render (docs/45 P-b): mount `client.js` on a settled snapshot
 * and re-render it as React would on each poll that delivers a changed board.
 * Element count is deterministic (gated); wall time is info only (ADR-008).
 */
/** Every `className` in a stub element tree. */
function collectClassNames(node, found = []) {
  if (node === null || typeof node !== 'object') return found
  if (Array.isArray(node)) {
    for (const child of node) collectClassNames(child, found)
    return found
  }
  if (typeof node.props?.className === 'string') found.push(node.props.className)
  collectClassNames(node.children, found)
  return found
}

async function scenarioClientRender(snapshot, { routes = {}, steps = null, required = [] } = {}) {
  const board = await mountClient(snapshot, { routes })
  try {
    if (steps !== null) await steps(board)
    for (let warm = 0; warm < 5; warm += 1) board.render()
    const samples = []
    let elements = 0
    let tree = null
    for (let round = 0; round < 20; round += 1) {
      const result = board.render()
      samples.push(result.ms)
      elements = result.elements
      tree = result.tree
    }
    const classes = new Set(collectClassNames(tree))
    const missing = [...CLIENT_REQUIRED_PANELS, ...required].filter((panel) => ![...classes].some((name) => name.split(' ').includes(panel)))
    if (missing.length > 0) throw new Error(`client render bench: board is missing ${missing.join(', ')}; it rendered an error state`)
    return { elements, ms: median(samples) }
  } finally {
    board.dispose()
  }
}

/**
 * Grouped history worst case (docs/45 W5-b): the route's 200-line cap spread
 * over 14 template groups (12 listed), opened with two groups and two runs
 * picked, so the chips, group table, group comparison, run comparison, trend
 * and list all render.
 */
function historyFixture() {
  const entries = Array.from({ length: 200 }, (_, index) => {
    const group = index % 14
    const day = String(1 + (index % 28)).padStart(2, '0')
    return {
      v: 1, runId: `run-${index}`, teamId: 't', source: index % 9 === 0 ? 'import' : 'live', label: index % 9 === 0 ? 'arm-a' : null, outcome: index % 11 === 0 ? 'aborted' : 'finalized',
      startedAt: `2026-11-${day}T10:00:00.000Z`, endedAt: `2026-11-${day}T10:30:00.000Z`, objective: `Objective number ${index} for the grouped history bench`,
      workflow: group === 0 ? null : group % 2 === 0 ? `template-${group}` : null, preset: group === 0 ? null : group % 2 === 1 ? `preset-${group}` : null,
      wallMs: 600_000 + index * 1_000, phases: { plan: 60_000, wait: 0, implement: 300_000, review: 120_000, rework: 0, finalize: 60_000 }, bottleneck: 'implement', criticalPathMs: 500_000,
      items: { total: 4, approved: 4 }, reworkRounds: index % 3, firstPassApproveRate: 0.75, stallNudges: 0, verifyCacheHitRate: null,
      tokens: { total: 100_000 + index * 100, complete: index % 7 !== 0, cacheHitRatio: 0.5 }, modelCalls: { lead: 10, total: 40 },
    }
  })
  return { ok: true, enabled: true, skipped: 0, total: entries.length, cap: 200, entries }
}

async function openGroupedHistory(board) {
  const text = (element) => (Array.isArray(element.children) ? element.children.filter((child) => typeof child === 'string').join('') : '')
  await board.click((element) => element.type === 'button' && text(element) === 'hist.open')
  for (const group of ['auto', 'tpl:preset-1']) await board.click((element) => element.props['data-group-pick'] === group)
  for (const run of ['run-199', 'run-198']) await board.click((element) => element.type === 'button' && element.props['data-run'] === run)
}

async function scenarioTranscriptTail() {
  const events = Array.from({ length: 5000 }, (_, index) => ({
    seq: index,
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: `m${index}` }] } },
  }))
  let indexReads = 0
  const counted = new Proxy(events, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) indexReads += 1
      return Reflect.get(target, property, receiver)
    },
  })
  const result = summarizeTranscript(counted, { limit: 40 })
  const samples = []
  for (let round = 0; round < 10; round += 1) {
    const started = performance.now()
    summarizeTranscript(events, { limit: 40 })
    samples.push(performance.now() - started)
  }
  return {
    indexReads,
    messages: result.messages.length,
    truncated: result.truncated === true,
    lastSeq: result.lastSeq,
    ms: median(samples),
  }
}

/** Git graph: one fresh snapshot ≤4 subprocesses; a TTL/fingerprint hit ≤1. */
async function scenarioGitGraph(repo) {
  clearGitSnapshotCache()
  const counter = await createGitCounter()
  try {
    await counter.reset()
    const freshStarted = performance.now()
    const fresh = await getGitSnapshot(repo, 20)
    const freshMs = performance.now() - freshStarted
    const freshCalls = await counter.count()

    await counter.reset()
    const cachedStarted = performance.now()
    const cached = await getGitSnapshot(repo, 20)
    const cachedMs = performance.now() - cachedStarted
    const cachedCalls = await counter.count()
    return {
      freshCalls,
      cachedCalls,
      freshMs,
      cachedMs,
      sameHead: fresh.head === cached.head,
    }
  } finally {
    await counter.restore()
    clearGitSnapshotCache()
  }
}

const rows = []
function addRow(name, value, unit, budget, target = null) {
  rows.push({ name, value, unit, budget, target })
}

console.log(`runtime bench · node ${process.version} · ${process.platform}`)

const reconcile = await scenarioReconcile()
addRow('reconcile.state-reads.5-passes.8-items', reconcile.reads5, 'calls', 5)
addRow('reconcile.stall-writes.8-items', reconcile.writesStall, 'writes', 1, 1)
addRow('reconcile.first-pass-ms.8-items', Math.round(reconcile.firstPassMs * 10) / 10, 'ms', null)

const stall = await scenarioStallLatency()
addRow('stall.first-nudge', stall.firstNudgeSeconds, 's', 60, 60)

const worktrees = await withRepo(async ({ repo }) => scenarioProvisionAndMerge(repo))
addRow('provision.worktree-adds.4-items', worktrees.provision.worktreeAdds, 'calls', 4)
addRow('provision.state-writes.4-items', worktrees.provision.stateWrites, 'writes', 1, 1)
addRow('provision.git-calls.4-items', worktrees.provision.gitCalls, 'calls', 6, 6)
addRow('provision.duration.4-items', Math.round(worktrees.provision.durationMs), 'ms', null)
addRow('approval.state-reads.2-items', worktrees.merge.stateReads, 'calls', 1, 1)
addRow('approval.git-calls.2-items', worktrees.merge.gitCalls, 'calls', 11, 12)
addRow('approval.duration.2-items', Math.round(worktrees.merge.durationMs), 'ms', null)

const verify = await withRepo(async ({ repo }) => scenarioVerifyChain(repo))
addRow('verify.executions.3-stages-2-cmds', verify.executions, 'runs', 1, 1)
addRow('verify.cache-hits.3-stages', verify.cacheHits, 'hits', null, 2)
addRow('verify.duration.3-stages', Math.round(verify.durationMs), 'ms', null)

const stateSize = await scenarioStateSize()
addRow('state.bytes.20-items', stateSize.bytes, 'B', 400_000, 700_000)
addRow('state.read-ms.20-items', Math.round(stateSize.readMs * 10) / 10, 'ms', null)
addRow('state.mutate-ms.20-items', Math.round(stateSize.mutateMs * 10) / 10, 'ms', null)

const hotPath = await scenarioHotPath()
addRow('store.peek-vs-clone.1000-peeks', hotPath.peekCloneWork, 'clones', 0, 0)
addRow('guard.hotpath.1000-checks-alloc', hotPath.guardCloneWork, 'clones', 0, 0)
addRow('guard.hotpath.1000-checks-ms', Math.round(hotPath.guardMs * 100) / 100, 'ms', null)

const dashboard = await scenarioDashboardCache()
addRow('dashboard.route.304-state-reads', dashboard.reads, 'calls', 0, 0)
addRow('dashboard.route.304-clone-work', dashboard.cloneWork, 'clones', 0, 0)
addRow('dashboard.route.devkit-created', dashboard.devkitCreated, 'dirs', 0, 0)
addRow('dashboard.route.body-bytes', dashboard.bodyBytes, 'B', null)

const board = scenarioBoardSnapshot()
addRow('dashboard.snapshot.bytes.50-items', board.snapshotBytes, 'B', SNAPSHOT_BYTES_BUDGET)
addRow('dashboard.efficiency.bytes.50-items', board.efficiencyBytes, 'B', EFFICIENCY_BYTES_BUDGET)
addRow('dashboard.efficiency.critical-path.50-items', board.criticalPathItems, 'items', 10, 10)
addRow('dashboard.snapshot-ms.50-items', Math.round(board.snapshotMs * 10) / 10, 'ms', null)
addRow('dashboard.efficiency-ms.50-items', Math.round(board.efficiencyMs * 100) / 100, 'ms', null)

const timeline = scenarioTimeline(board)
if (!timeline.recorded) throw new Error('timeline scenario: the efficiency view did not read the recorded timeline')
addRow('timeline.item-entries.max', timeline.maxItemEntries, 'entries', TIMELINE_LIMITS.itemEntries, TIMELINE_LIMITS.itemEntries)
addRow('timeline.token-samples.2000-commits', timeline.tokenSamples, 'points', TIMELINE_LIMITS.tokenSamples)
addRow('timeline.members.8-roster', timeline.members, 'members', TIMELINE_LIMITS.members, 8)
addRow('timeline.state-bytes-added.50-items', timeline.stateBytesAdded, 'B', null)
addRow('dashboard.snapshot.bytes.50-items-timeline', timeline.snapshotBytes, 'B', SNAPSHOT_BYTES_BUDGET)
addRow('dashboard.efficiency.bytes.50-items-timeline', timeline.efficiencyBytes, 'B', EFFICIENCY_TIMELINE_BYTES_BUDGET)

const clientDone = await scenarioClientRender(board.snapshot)
const clientLive = await scenarioClientRender(board.liveSnapshot)
addRow('client.render.elements.50-items-done', clientDone.elements, 'elems', CLIENT_RENDER_ELEMENTS_BUDGET)
addRow('client.render.elements.50-items-live', clientLive.elements, 'elems', CLIENT_RENDER_ELEMENTS_BUDGET)
const clientTimeline = await scenarioClientRender(timeline.snapshot)
addRow('client.render.elements.50-items-timeline', clientTimeline.elements, 'elems', CLIENT_RENDER_ELEMENTS_BUDGET)
const clientHistory = await scenarioClientRender(board.snapshot, {
  routes: { '.history': historyFixture() },
  steps: openGroupedHistory,
  required: ['atw-hist-chips', 'atw-hist-groups', 'atw-hist-group-compare', 'atw-hist-compare', 'atw-hist-chart', 'atw-hist-list'],
})
addRow('client.render.elements.history-200-runs-grouped', clientHistory.elements, 'elems', CLIENT_HISTORY_RENDER_ELEMENTS_BUDGET)
addRow('client.render-ms.50-items-done', Math.round(clientDone.ms * 100) / 100, 'ms', null)
addRow('client.render-ms.50-items-live', Math.round(clientLive.ms * 100) / 100, 'ms', null)

const transcript = await scenarioTranscriptTail()
addRow('transcript.tail-scan.5000-events', transcript.indexReads, 'reads', 50, 40)
addRow('transcript.tail-scan-ms', Math.round(transcript.ms * 1000) / 1000, 'ms', null)

const gitGraph = await withRepo(async ({ repo }) => scenarioGitGraph(repo))
addRow('git-graph.snapshot.calls', gitGraph.freshCalls, 'calls', 4, 4)
addRow('git-graph.cached.calls', gitGraph.cachedCalls, 'calls', 1)
addRow('git-graph.snapshot-ms', Math.round(gitGraph.freshMs * 10) / 10, 'ms', null)

let failed = false
for (const row of rows) {
  const overBudget = row.budget !== null && row.value !== null && row.value > row.budget
  if (overBudget) failed = true
  const status = row.budget === null ? 'info' : overBudget ? 'FAIL' : 'ok  '
  const value = row.value === null ? 'n/a' : String(row.value)
  const target = row.target === null ? '' : ` target ${row.target}`
  console.log(`${status} ${row.name.padEnd(38)} ${value.padStart(9)} ${row.unit.padEnd(7)} budget ${row.budget ?? '-'}${target}`)
}
console.log(`\n${rows.length} measurements, ${rows.filter((row) => row.budget !== null).length} gated`)

if (WRITE) {
  const lines = [
    '# Runtime efficiency baseline (docs/43)',
    '',
    `> Generated by \`node bench/measure-runtime.mjs --write\` on ${new Date().toISOString()}.`,
    `> Environment: Node ${process.version}, ${process.platform}, git worktrees enabled.`,
    '',
    '| Metric | Value | Unit | Regression budget | v2.5 target |',
    '|---|---:|---|---:|---:|',
  ]
  for (const row of rows) {
    lines.push(`| ${row.name} | ${row.value ?? 'n/a'} | ${row.unit} | ${row.budget ?? '-'} | ${row.target ?? '-'} |`)
  }
  lines.push('')
  lines.push('Notes:')
  lines.push('')
  lines.push('- Timings are single-run observations and are informational, not gated; structural counts are gated.')
  lines.push('- `reconcile.stall-writes` counts state mutations while nudging eight stalled items: the recorder buffers every nudge/escalation of one pass and flushes them in a single mutation (1 write).')
  lines.push('- `verify.executions` is 3 stages × 2 identical commands; after PR-2 dedupe + content-addressed cache, only the first stage really runs (1 execution, 2 cache hits).')
  lines.push('- `state.*` goes through the production `appendEvent` path (200 events, 800-char details) and a compact JSON write, so the byte count reflects shipped state rather than a hand-built fixture. States written before PR-3 can still carry 4000-char events until they age out.')
  lines.push('- `provision.*` and `approval.*` targets come from PR-3 (batch provisioning, deferred worktree creation, presync short-circuit). The plan\'s "≤6 git subprocesses per approval" is per worktree; this scenario approves 2 items, so its v2.5 target is 12. The approval loop reuses one combined root/branch probe and one run-branch HEAD read for the whole batch, so only per-item dirty checks, merges, and the second item\'s required presync remain (11 calls). The provision scenario provisions serially (`worktreeProvisionConcurrency: 1`) because a concurrent `git worktree add` retry, which production handles, would move this subprocess-count gate with runner timing instead of code. Provisioning now resolves the root once with `gitRepoContext` and passes it to every `gitWorktreeAdd`, so four adds cost 1 probe + 1 run-head read + 4 adds (6 calls) instead of 3 status probes + 4 per-add root probes + 1 run-head read.')
  lines.push('- `store.peek-vs-clone` and `guard.hotpath` patch `JSON.parse` / `JSON.stringify` / `structuredClone` and count calls: 1,000 peeks and 1,000 static guard checks must do zero deep-clone work, and every peek must return the same in-memory reference.')
  lines.push('- `dashboard.route.*` warms one board GET, then sends `If-None-Match`: the 304 path must perform 0 `readState` calls and 0 clone/serialize work, and a GET must never create `.agentteam/devkit` (read-only devkit).')
  lines.push('- `dashboard.snapshot.*` / `dashboard.efficiency.*` (docs/44 P-a) build one board snapshot for 50 approved items in 10 dependent waves (two review rounds each) after 5,000 events went through the production event cap. Bytes are deterministic and gated; the critical path must walk all 10 waves; build times are informational.')
  lines.push('- `transcript.tail-scan` counts numeric index reads through a Proxy: a 5,000-event transcript with `limit: 40` reads only the tail, so the count stays near 40 instead of 5,000.')
  lines.push('- `git-graph.*` counts real git subprocesses through a PATH shim: one fresh snapshot is ≤4 calls, and an immediate fingerprint/TTL hit is ≤1 (target 0).')
  lines.push('- Budgets are regression ceilings measured today, not the v2.5 targets. PR-2/PR-3 tighten them as each optimization lands.')
  lines.push('')
  await writeFile(join(REPO_ROOT, 'docs/evidence/runtime-baseline.md'), `${lines.join('\n').trimEnd()}\n`, 'utf8')
  console.log('wrote docs/evidence/runtime-baseline.md')
}

if (CHECK && failed) {
  console.error('runtime regression budget exceeded')
  process.exitCode = 1
}
