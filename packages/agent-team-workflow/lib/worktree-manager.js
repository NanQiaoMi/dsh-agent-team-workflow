/**
 * Automated Git Worktree Manager for Agent Teams.
 *
 * Implements Phase 2 of the Agent Team workflow:
 * 1. autoProvisionWorktrees: Automatically provisions isolated worktrees and
 *    dedicated branches for planned items so workers never write to the main checkout.
 * 2. autoMergeApprovedWorktree: Automatically merges an item's worktree branch
 *    into the team's run branch upon reviewer approval.
 * 3. autoCleanupRunWorktrees: Cleans up temporary worktrees when the run is finalized.
 */

import path from 'node:path'
import * as G from './git.js'
import * as W from './workflow.js'
import {
  ensureExcludeAgentteam,
  execGit,
  listDirtyWorktreeFiles,
  readRunHeadSha,
  slug,
} from './worktree-git.js'
import { mergeEarlyStartUpstreams, presyncWorktreeIfNeeded } from './worktree-diff.js'

export { readRunHeadSha, readWorktreeHeadSha } from './worktree-git.js'
export { inspectOrphanedWorktrees } from './worktree-gc.js'
export { runIntegrationVerify, toIntegrationGateRecord } from './integration-gate.js'
export {
  autoCommitWorktreeIfSafe,
  createApprovalMergeContext,
  findMisplacedMainCheckoutFiles,
  getWorktreeDiffSummary,
  worktreeHeadReader,
} from './worktree-diff.js'

// `${runId}:${itemId}` whose early-start upstream merge failed: those items
// fall back to waiting for approval instead of retrying every pass.
const earlyStartFailures = new Set()



async function ensureRunBranch({ cwd, state, agent, store }) {
  let runBranch = state.git?.branch
  const base = state.settings.gitBaseBranch ?? 'main'
  if (typeof runBranch === 'string' && runBranch.length > 0) {
    return { ok: true, runBranch }
  }
  runBranch = `${state.settings.gitBranchPrefix ?? 'agentteam/'}${state.runId}`.replace(/[^A-Za-z0-9._/-]+/g, '-')
  const prepared = await G.gitEnsureBranch({ cwd, branch: runBranch, base })
  if (prepared.ok !== true) return { ok: false, error: prepared.error }
  await store.mutateState(agent, (current) => {
    W.ensureCollaboration(current)
    current.git = {
      branch: runBranch,
      base,
      remote: current.settings.gitRemote ?? 'origin',
      branchCreated: prepared.created === true,
      pushedAt: null,
      pr: null,
      mergedAt: null,
      mergeSha: null,
    }
    W.appendEvent(current, {
      at: new Date().toISOString(),
      type: 'git/prepared',
      actor: 'worktree-manager',
      detail: `${runBranch} (base ${base})`,
    })
    return current
  })
  return { ok: true, runBranch }
}

async function recordProvisionedWorktrees({ agent, store, provisioned }) {
  if (provisioned.length === 0) return null
  return await store.mutateState(agent, (current) => {
    W.ensureCollaboration(current)
    for (const p of provisioned) {
      const target = W.findItem(current, p.id)
      if (target) {
        target.git = {
          ...(target.git ?? {}),
          worktree: p.relative,
          worktreePath: p.absolute,
          worktreeBranch: p.branch,
          worktreeBase: p.runBranch,
          // An early-started worktree already carries unapproved upstream
          // commits, so it must never skip the presync merge (no base SHA).
          worktreeBaseSha: Array.isArray(p.earlyStartFrom) && p.earlyStartFrom.length > 0 ? null : (p.baseSha ?? null),
          ...(Array.isArray(p.earlyStartFrom) && p.earlyStartFrom.length > 0 ? { earlyStartFrom: p.earlyStartFrom } : {}),
          worktreeCreatedAt: new Date().toISOString(),
        }
        W.appendEvent(current, {
          at: new Date().toISOString(),
          type: 'git/worktree',
          actor: 'worktree-manager',
          detail: `${target.id} ${p.relative}`,
        })
      }
    }
    return current
  })
}


/**
 * Create the run branch and isolated worktrees for eligible items in one batch.
 *
 * Worktree creation is bounded-parallel, the run branch SHA is resolved once so
 * each new worktree can record `worktreeBaseSha`, and all results are persisted
 * with a single state mutation.
 *
 * When `lazyWorktreeProvision` is enabled and no explicit `itemIds` are given,
 * downstream items wait until every blocker is approved.
 *
 * @param options - `{ cwd, state, itemIds?, agent, store }`
 * @returns `{ ok, skipped?, provisioned, failures, state?, runBranch? }`
 */
export async function provisionWorktrees({ cwd, state, itemIds = null, agent, store }) {
  if (
    !state?.settings?.gitEnabled ||
    state?.settings?.worktreeIsolation === 'off' ||
    state?.settings?.autoWorktree === false
  ) {
    return { ok: false, skipped: true, provisioned: [], failures: [] }
  }

  // Provisioning only needs the repository root; a full gitStatus would spend
  // extra probes on the worktree summary and remote that this path never reads.
  const repoContext = await G.gitRepoContext({ cwd })
  if (repoContext.ok !== true) return { ok: false, reason: 'not_git_repo', provisioned: [], failures: [] }

  await ensureExcludeAgentteam(repoContext, cwd)

  const mode = state.settings.worktreeIsolation // 'parallel' | 'serial'
  const lazyWaves = state.settings.lazyWorktreeProvision !== false
  const requested = Array.isArray(itemIds) ? new Set(itemIds) : null

  const branchRes = await ensureRunBranch({ cwd, state, agent, store })
  if (!branchRes.ok) return { ok: false, error: branchRes.error, provisioned: [], failures: [] }
  const runBranch = branchRes.runBranch
  // Every worktree starts from the same run-branch commit; recording it lets
  // the merge path skip presync while the run branch has not moved.
  const baseSha = await readRunHeadSha(cwd, runBranch)

  const candidates = []
  for (const item of state.items ?? []) {
    if (requested !== null && !requested.has(item.id)) continue
    if (item.git?.worktreeBranch) continue
    if (lazyWaves && requested === null && !W.dependenciesAllowStart(state, item)) continue
    if (earlyStartFailures.has(`${state.runId}:${item.id}`) && W.earlyStartDependencies(state, item).length > 0) continue
    if (mode === 'serial') {
      const otherActive = state.items.find(
        (it) => it.id !== item.id && it.git?.worktreeBranch && !it.git?.worktreeMergedAt,
      )
      if (otherActive) break // in serial mode, only one active worktree allowed
      candidates.push(item)
      break
    }
    candidates.push(item)
  }

  if (candidates.length === 0) return { ok: true, provisioned: [], failures: [] }

  const configured = Number(state.settings.worktreeProvisionConcurrency)
  const concurrency = mode === 'serial' ? 1 : Math.min(8, Math.max(1, Number.isFinite(configured) ? Math.trunc(configured) : 2))
  const provisioned = []
  const failures = []
  const addOne = async (item, reuseBranch = false) => {
    const relative = `.agentteam/worktrees/${state.runId}/${item.id}`.replace(/[^A-Za-z0-9._/-]+/g, '-')
    const branch = slug(`agentteam-wt/${state.runId}/${item.id}`)
    const added = await G.gitWorktreeAdd({ cwd, root: repoContext.root, path: relative, branch, startPoint: runBranch, reuseBranch })
    if (added.ok === true) {
      const absolute = path.resolve(cwd, relative)
      const early = await mergeEarlyStartUpstreams({ state, item, worktreePath: absolute })
      if (early.ok !== true) {
        earlyStartFailures.add(`${state.runId}:${item.id}`)
        await G.gitWorktreeRemove({ cwd, root: repoContext.root, path: relative }).catch(() => null)
        await execGit(repoContext.root, ['branch', '-D', branch]).catch(() => null)
        failures.push({ id: item.id, error: early.error, earlyStart: true })
        return
      }
      provisioned.push({ id: item.id, relative, absolute, branch, runBranch, baseSha, earlyStartFrom: early.from })
    } else {
      failures.push({ id: item.id, error: added.error ?? 'gitWorktreeAdd failed' })
    }
  }
  let next = 0
  const worker = async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= candidates.length) return
      await addOne(candidates[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker()))
  // Concurrent `git worktree add` calls can race on repository metadata. Retry
  // failures once at concurrency 1 before reporting them; an early-start merge
  // failure is final for this pass (the item waits for approval instead).
  const retry = failures.filter((failure) => failure.earlyStart !== true)
  failures.splice(0, failures.length, ...failures.filter((failure) => failure.earlyStart === true))
  for (const failure of retry) {
    const item = candidates.find((candidate) => candidate.id === failure.id)
    if (item === undefined) continue
    // A concurrent add can create the branch before failing on shared
    // worktree metadata; attach that branch on the retry.
    const reuseBranch = /already exists|commondir|worktrees\//i.test(failure.error ?? '')
    await addOne(item, reuseBranch)
  }
  const order = new Map(candidates.map((item, index) => [item.id, index]))
  provisioned.sort((left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0))

  const committed = await recordProvisionedWorktrees({ agent, store, provisioned })
  return { ok: true, provisioned, failures, state: committed ?? null, runBranch }
}

/**
 * Automatically create the run branch and isolated worktrees for unblocked items in the run.
 * When `lazyWorktreeProvision` is enabled, downstream items wait until upstream dependencies merge.
 * @param options - `{ cwd, state, agent, store }`
 * @returns `{ ok, skipped?, provisioned?: Array<{ id, relative, absolute, branch }> }`
 */
export async function autoProvisionWorktrees({ cwd, state, agent, store }) {
  const result = await provisionWorktrees({ cwd, state, agent, store })
  if (result.ok !== true) return result
  return { ok: true, provisioned: result.provisioned }
}

/**
 * Lazily provision an isolated worktree for a single unblocked item from the latest run branch.
 * @param options - `{ cwd, state, itemId, agent, store }`
 * @returns `{ ok, skipped?, alreadyExists?, itemId?, relative?, worktreePath?, branch? }`
 */
export async function ensureItemWorktree({ cwd, state, itemId, agent, store }) {
  const item = (state.items ?? []).find((it) => it.id === itemId)
  if (!item) return { ok: false, reason: 'item_not_found' }

  if (item.git?.worktreeBranch && item.git?.worktreePath) {
    return {
      ok: true,
      alreadyExists: true,
      itemId: item.id,
      branch: item.git.worktreeBranch,
      worktreePath: item.git.worktreePath,
    }
  }

  const result = await provisionWorktrees({ cwd, state, itemIds: [itemId], agent, store })
  if (result.ok !== true) return { ok: false, skipped: result.skipped === true, reason: result.reason ?? 'not_provisioned', error: result.error }
  const entry = result.provisioned.find((candidate) => candidate.id === itemId)
  if (!entry) {
    const failure = result.failures.find((candidate) => candidate.id === itemId)
    return { ok: false, skipped: failure === undefined, reason: failure === undefined ? 'not_provisioned' : undefined, error: failure?.error }
  }
  return { ok: true, itemId: item.id, relative: entry.relative, worktreePath: entry.absolute, branch: entry.branch }
}

/**
 * Automatically merge an approved item's worktree branch into the team run branch.
 * @param options - `{ cwd, state, itemId, agent, store, repo? }`
 * @returns `{ ok, skipped?, dirty?, conflict?, itemId?, mergedAt?, headSha?, error? }`
 */
export async function autoMergeApprovedWorktree({ cwd, state, itemId, agent, store, repo = null }) {
  if (
    !state?.settings?.gitEnabled ||
    state?.settings?.worktreeIsolation === 'off' ||
    state?.settings?.autoMergeWorktree === false
  ) {
    return { ok: false, skipped: true }
  }

  let repoContext = repo !== null && typeof repo?.root === 'string' && typeof repo?.branch === 'string' ? repo : null
  if (repoContext === null) {
    const status = await G.gitStatus({ cwd })
    if (!status.ok) return { ok: false, reason: 'not_git_repo' }
    repoContext = { root: status.root, branch: status.branch }
    await ensureExcludeAgentteam(status, cwd)
  } else {
    await ensureExcludeAgentteam(repoContext, cwd)
  }

  const item = W.findItem(state, itemId)
  if (!item || !item.git?.worktreeBranch || item.git.worktreeMergedAt) {
    return { ok: false, skipped: true }
  }
  if (item.status !== W.ITEM_STATUS.APPROVED) {
    return { ok: false, reason: 'not_approved' }
  }
  if (!state.git?.branch) {
    return { ok: false, reason: 'no_run_branch' }
  }

  async function recordWorktreeMergeError(error, extraGit = {}) {
    await store.mutateState(agent, (current) => {
      W.ensureCollaboration(current)
      const target = W.findItem(current, item.id)
      if (target) {
        target.git = {
          ...(target.git ?? {}),
          worktreeMergeError: error,
          ...extraGit,
        }
        W.appendEvent(current, {
          at: new Date().toISOString(),
          type: 'git/worktree-merge-conflict',
          actor: 'worktree-manager',
          detail: `${target.id}: ${error}`,
        })
      }
      return current
    })
  }

  if (item.git?.worktreePath) {
    const dirtyFiles = await listDirtyWorktreeFiles(item.git.worktreePath)
    if (dirtyFiles.length > 0) {
      const error = `worktree has uncommitted changes (${dirtyFiles.join(', ')}); commit them before merging`
      await recordWorktreeMergeError(error)
      return { ok: false, error, dirty: true }
    }
  }

  const presync = await presyncWorktreeIfNeeded({ cwd, state, item, repoContext })
  if (presync.ok !== true) {
    await recordWorktreeMergeError(presync.error, { worktreeConflictedFiles: presync.conflictedFiles })
    return { ok: false, error: presync.error, conflict: true, conflictedFiles: presync.conflictedFiles }
  }
  const { presynced, presyncSha } = presync

  const merged = await G.gitMerge({
    cwd,
    root: repoContext.root,
    currentBranch: repoContext.branch,
    trustBranches: true,
    branch: item.git.worktreeBranch,
    into: state.git.branch,
    method: 'squash',
    message: `agentteam(${item.id}): auto-merge worktree ${item.git.worktreeBranch}`,
    diagnostics: state.settings?.structuredFailureDiagnostics !== false,
  })
  if (merged.ok !== true) {
    if (
      typeof merged.error === 'string' &&
      /nothing to commit|no changes added to commit|nothing added to commit/i.test(merged.error)
    ) {
      // Worktree had no new changes; treat as merged cleanly
    } else {
      const dirtyRoot = /(?:local changes to the following files would be overwritten|commit your changes or stash them before you (?:switch|merge))/i.test(
        merged.error ?? '',
      )
      await recordWorktreeMergeError(merged.error, { worktreeMergeDirtyRoot: dirtyRoot || null })
      return { ok: false, error: merged.error, conflict: true, ...(dirtyRoot ? { dirtyRoot: true } : {}) }
    }
  }

  const mergedAt = new Date().toISOString()
  const mergeSha = merged.ok === true && typeof merged.sha === 'string' && merged.sha.length > 0 ? merged.sha : null
  await store.mutateState(agent, (current) => {
    W.ensureCollaboration(current)
    const target = W.findItem(current, item.id)
    if (target) {
      target.git = {
        ...(target.git ?? {}),
        worktreeMergedAt: mergedAt,
        worktreeMergeSha: mergeSha,
        worktreeMergeMethod: 'squash',
        worktreeMergeError: null,
        worktreeMergeDirtyRoot: null,
        worktreeConflictedFiles: null,
        ...(presynced ? { worktreePresyncedAt: mergedAt, worktreePresyncSha: presyncSha } : {}),
      }
      if (presynced) {
        W.appendEvent(current, {
          at: mergedAt,
          type: 'git/worktree-presynced',
          actor: 'worktree-manager',
          detail: `${target.id} ${state.git.branch}${presyncSha ? ` (${presyncSha.slice(0, 7)})` : ''}`,
        })
      }
      W.appendEvent(current, {
        at: mergedAt,
        type: 'git/worktree-merged',
        actor: 'worktree-manager',
        detail: `${target.id} ${target.git.worktreeBranch}`,
      })
    }
    return current
  })

  repoContext.branch = state.git.branch
  if (mergeSha !== null) repoContext.runHeadSha = mergeSha
  return { ok: true, itemId: item.id, mergedAt, presynced, headSha: mergeSha }
}

/**
 * Automatically remove temporary worktrees when the run is finalized.
 * @param options - `{ cwd, state, agent, store }`
 * @returns `{ ok, skipped?, cleaned?: string[] }`
 */
export async function autoCleanupRunWorktrees({ cwd, state, agent, store }) {
  if (!state?.settings?.gitEnabled || state?.settings?.autoCleanupWorktrees === false) {
    return { ok: false, skipped: true }
  }

  const status = await G.gitStatus({ cwd })
  if (!status.ok) return { ok: false, reason: 'not_git_repo' }

  await ensureExcludeAgentteam(status, cwd)

  const cleaned = []
  for (const item of state.items ?? []) {
    if (typeof item.git?.worktree === 'string' && item.git.worktree.length > 0) {
      const removed = await G.gitWorktreeRemove({ cwd, path: item.git.worktree })
      if (removed.ok === true) {
        cleaned.push(item.id)
      }
    }
  }

  if (cleaned.length > 0) {
    await store.mutateState(agent, (current) => {
      W.ensureCollaboration(current)
      for (const id of cleaned) {
        const target = W.findItem(current, id)
        if (target?.git) {
          target.git.worktree = null
          target.git.worktreePath = null
          target.git.worktreeRemovedAt = new Date().toISOString()
        }
      }
      W.appendEvent(current, {
        at: new Date().toISOString(),
        type: 'git/worktrees-cleaned',
        actor: 'worktree-manager',
        detail: `${cleaned.length} worktree(s) removed`,
      })
      return current
    })
  }

  return { ok: true, cleaned }
}

