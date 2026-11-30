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
import { chmod, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

import { resolveSettings } from '../lib/config.js'
import { createOrchestrator } from '../lib/orchestrator.js'
import { createStore } from '../lib/store.js'
import * as G from '../lib/git.js'
import { verifyWithCache } from '../lib/verify-cache.js'
import * as W from '../lib/workflow.js'
import { autoMergeApprovedWorktree, createApprovalMergeContext, provisionWorktrees } from '../lib/worktree-manager.js'

const CHECK = process.argv.includes('--check')
const WRITE = process.argv.includes('--write')
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const NOW = '2026-11-29T00:00:00.000Z'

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

const rows = []
function addRow(name, value, unit, budget, target = null) {
  rows.push({ name, value, unit, budget, target })
}

console.log(`runtime bench · node ${process.version} · ${process.platform}`)

const reconcile = await scenarioReconcile()
addRow('reconcile.state-reads.5-passes.8-items', reconcile.reads5, 'calls', 5)
addRow('reconcile.stall-writes.8-items', reconcile.writesStall, 'writes', 12)
addRow('reconcile.first-pass-ms.8-items', Math.round(reconcile.firstPassMs * 10) / 10, 'ms', null)

const stall = await scenarioStallLatency()
addRow('stall.first-nudge', stall.firstNudgeSeconds, 's', 60, 60)

const worktrees = await withRepo(async ({ repo }) => scenarioProvisionAndMerge(repo))
addRow('provision.worktree-adds.4-items', worktrees.provision.worktreeAdds, 'calls', 4)
addRow('provision.state-writes.4-items', worktrees.provision.stateWrites, 'writes', 1, 1)
addRow('provision.git-calls.4-items', worktrees.provision.gitCalls, 'calls', 12, 12)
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
  lines.push('- `verify.executions` is 3 stages × 2 identical commands; after PR-2 dedupe + content-addressed cache, only the first stage really runs (1 execution, 2 cache hits).')
  lines.push('- `state.*` goes through the production `appendEvent` path (200 events, 800-char details) and a compact JSON write, so the byte count reflects shipped state rather than a hand-built fixture. States written before PR-3 can still carry 4000-char events until they age out.')
  lines.push('- `provision.*` and `approval.*` targets come from PR-3 (batch provisioning, deferred worktree creation, presync short-circuit). The plan\'s "≤6 git subprocesses per approval" is per worktree; this scenario approves 2 items, so its v2.5 target is 12. The approval loop reuses one combined root/branch probe and one run-branch HEAD read for the whole batch, so only per-item dirty checks, merges, and the second item\'s required presync remain (11 calls).')
  lines.push('- Budgets are regression ceilings measured today, not the v2.5 targets. PR-2/PR-3 tighten them as each optimization lands.')
  lines.push('')
  await writeFile(join(REPO_ROOT, 'docs/evidence/runtime-baseline.md'), `${lines.join('\n').trimEnd()}\n`, 'utf8')
  console.log('wrote docs/evidence/runtime-baseline.md')
}

if (CHECK && failed) {
  console.error('runtime regression budget exceeded')
  process.exitCode = 1
}
