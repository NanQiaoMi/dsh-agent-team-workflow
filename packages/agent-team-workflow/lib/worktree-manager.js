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

import { execFile } from 'node:child_process'
import path from 'node:path'
import * as G from './git.js'
import { normalizeVerifyCommands } from './verify-command.js'
import { diagnoseFailureOutput } from './verify-diagnostics.js'
import { resolveTreeSha, secondsToMs, verifyWithCache } from './verify-cache.js'
import * as W from './workflow.js'

const slug = (val) => String(val).replace(/[^A-Za-z0-9._/-]+/g, '-')

async function ensureExcludeAgentteam(status, cwd) {
  try {
    const fs = await import('node:fs/promises')
    const excludePath = path.join(status.root ?? cwd, '.git', 'info', 'exclude')
    const currentExclude = await fs.readFile(excludePath, 'utf8').catch(() => '')
    if (!currentExclude.includes('.agentteam')) {
      await fs.appendFile(excludePath, '\n.agentteam/\n', 'utf8').catch(() => {})
    }
  } catch {}
}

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
          worktreeBaseSha: p.baseSha ?? null,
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

function execGitRaw(cwd, args, maxBuffer = 1024 * 1024) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 5000, maxBuffer, encoding: 'utf8' }, (err, stdout) => {
      if (err) return resolve(null)
      resolve(typeof stdout === 'string' ? stdout : null)
    })
  })
}

/**
 * List dirty (staged, unstaged, or untracked) normalized file paths inside a worktree.
 * Avoids trimming the full stdout so the leading porcelain status space is preserved.
 */
async function listDirtyWorktreeFiles(wtPath) {
  if (typeof wtPath !== 'string' || wtPath.length === 0) return []
  const raw = await execGitRaw(wtPath, ['status', '--porcelain', '-uall'])
  if (raw === null || raw.length === 0) return []
  const files = []
  for (const line of raw.split(/\r?\n/)) {
    if (line.length < 4) continue
    let entry = line.slice(3)
    const arrowIdx = entry.indexOf(' -> ')
    if (arrowIdx !== -1) entry = entry.slice(arrowIdx + 4)
    entry = entry.trim()
    if (entry.startsWith('"') && entry.endsWith('"') && entry.length >= 2) {
      entry = entry.slice(1, -1)
    }
    const normalized = W.normalizePath(entry)
    if (normalized.length === 0) continue
    if (normalized === '.agentteam' || normalized.startsWith('.agentteam/')) continue
    files.push(normalized)
  }
  return [...new Set(files)]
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
  const approvedIds = new Set(
    (state.items ?? []).filter((it) => it.status === W.ITEM_STATUS.APPROVED).map((it) => it.id),
  )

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
    if (lazyWaves && requested === null) {
      const blockers = Array.isArray(item.blockedBy) ? item.blockedBy : []
      if (!blockers.every((bid) => approvedIds.has(bid))) continue
    }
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
      provisioned.push({ id: item.id, relative, absolute: path.resolve(cwd, relative), branch, runBranch, baseSha })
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
  // failures once at concurrency 1 before reporting them.
  const retry = failures.splice(0)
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
 * Safely auto-commit dirty changes inside an item's isolated worktree if all
 * modified/untracked files lie within the item's declared `writeScopes`.
 * @param options - `{ cwd, state, item }`
 * @returns `{ ok, skipped?, clean?, committed?, sha?, files?, outOfScope?, outside?, dirtyFiles?, error? }`
 */
export async function autoCommitWorktreeIfSafe({ cwd, state, item }) {
  if (
    !state?.settings?.gitEnabled ||
    state?.settings?.autoCommitOnReport === false ||
    !item?.git?.worktreePath
  ) {
    return { ok: true, skipped: true }
  }

  const dirtyFiles = await listDirtyWorktreeFiles(item.git.worktreePath)
  if (dirtyFiles.length === 0) {
    return { ok: true, clean: true, committed: false, files: [] }
  }

  const scopes = Array.isArray(item.writeScopes) ? item.writeScopes : []
  if (scopes.length > 0) {
    const outside = dirtyFiles.filter((f) => !scopes.some((s) => W.pathInScope(f, s)))
    if (outside.length > 0) {
      return {
        ok: false,
        outOfScope: true,
        outside,
        dirtyFiles,
        error: `uncommitted files outside declared writeScopes: ${outside.join(', ')}`,
      }
    }
  }

  const committed = await G.gitCommit({
    cwd: item.git.worktreePath,
    files: dirtyFiles,
    message: `agentteam(${item.id}): auto-commit on report`,
    base: state.settings?.gitBaseBranch ?? 'main',
  })
  if (committed.ok !== true) {
    return { ok: false, error: committed.error ?? 'gitCommit failed', dirtyFiles }
  }

  return {
    ok: true,
    clean: false,
    committed: true,
    sha: committed.sha,
    files: committed.files,
  }
}

/**
 * Prepare the repository context shared by a batch of approval merges.
 *
 * Resolves the repo root, current branch, and run-branch HEAD once so each
 * item merge can skip its own `git status` and `rev-parse` probes. The returned
 * object is mutated by `autoMergeApprovedWorktree` as the batch advances.
 *
 * @param options - `{ cwd, state }`
 * @returns `{ root, branch, runHeadSha }`, or `null` when `cwd` is not a repo.
 */
export async function createApprovalMergeContext({ cwd, state } = {}) {
  const repo = await G.gitRepoContext({ cwd })
  if (repo.ok !== true) return null
  const runBranch = state?.git?.branch
  return {
    root: repo.root,
    branch: repo.branch,
    runHeadSha: typeof runBranch === 'string' && runBranch.length > 0 ? await readRunHeadSha(cwd, runBranch) : null,
  }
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

  let presynced = false
  let presyncSha = null
  if (state.settings?.autoPresyncWorktree !== false && item.git?.worktreePath) {
    // The worktree was cut from `worktreeBaseSha`. While the run branch still
    // points there, a presync merge would be a guaranteed no-op, so skip it.
    let needsSync = true
    if (typeof item.git.worktreeBaseSha === 'string' && item.git.worktreeBaseSha.length > 0) {
      let runSha = typeof repoContext.runHeadSha === 'string' && repoContext.runHeadSha.length > 0 ? repoContext.runHeadSha : null
      if (runSha === null) {
        runSha = await readRunHeadSha(cwd, state.git.branch)
        repoContext.runHeadSha = runSha
      }
      if (runSha !== null && runSha === item.git.worktreeBaseSha) needsSync = false
    }
    if (needsSync) {
      const syncRes = await G.gitWorktreeSync({
        cwd: item.git.worktreePath,
        fromBranch: state.git.branch,
        abortOnConflict: true,
        trustBranches: true,
        diagnostics: state.settings?.structuredFailureDiagnostics !== false,
      })
      if (syncRes.ok === true && syncRes.merged === true) {
        presynced = true
        presyncSha = syncRes.sha ?? null
      } else if (syncRes.ok !== true && syncRes.conflict === true) {
        const conflictedFiles = Array.isArray(syncRes.conflictedFiles) ? syncRes.conflictedFiles : []
        await recordWorktreeMergeError(syncRes.error, { worktreeConflictedFiles: conflictedFiles })
        return { ok: false, error: syncRes.error, conflict: true, conflictedFiles }
      }
    }
  }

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
    if (typeof merged.error === 'string' && /nothing to commit/i.test(merged.error)) {
      // Worktree had no new changes; treat as merged cleanly
    } else {
      await recordWorktreeMergeError(merged.error)
      return { ok: false, error: merged.error, conflict: true }
    }
  }

  const mergedAt = new Date().toISOString()
  await store.mutateState(agent, (current) => {
    W.ensureCollaboration(current)
    const target = W.findItem(current, item.id)
    if (target) {
      target.git = {
        ...(target.git ?? {}),
        worktreeMergedAt: mergedAt,
        worktreeMergeMethod: 'squash',
        worktreeMergeError: null,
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
  repoContext.runHeadSha = merged.sha ?? null
  return { ok: true, itemId: item.id, mergedAt, presynced, headSha: merged.sha ?? null }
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

async function execGit(cwd, args, maxBuffer = 1024 * 1024) {
  const raw = await execGitRaw(cwd, args, maxBuffer)
  if (raw === null) return null
  const text = raw.trim()
  return text.length > 0 ? text : null
}

function formatDiffSummary(stat, diffOut, maxLines) {
  if (!diffOut) return `Diff stat:\n${stat}`
  const lines = diffOut.split('\n')
  const capped = lines.slice(0, maxLines).join('\n')
  const truncated = lines.length > maxLines ? `\n... (${lines.length - maxLines} more lines truncated)` : ''
  return `Diff stat:\n${stat}\n\nDiff patch:\n\`\`\`diff\n${capped}${truncated}\n\`\`\``
}

/**
 * Compute compact diff summary (diffstat and head patch) for an item's worktree
 * branch or, when worktrees are off, for the files declared in the report.
 * @param options - `{ cwd, state, item, maxLines, sinceSha }`
 * @returns Promise<string | null>
 */
export async function getWorktreeDiffSummary({ cwd, state, item, maxLines = 120, sinceSha = null } = {}) {
  if (typeof cwd !== 'string' || cwd.length === 0) return null
  const limit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : 120

  // 1. Isolated worktree branch diff (supports incremental sinceSha..wtBranch)
  if (state?.settings?.gitEnabled && item?.git?.worktreeBranch && state?.git?.branch) {
    const baseBranch = state.git.branch
    const wtBranch = item.git.worktreeBranch
    const validSince = typeof sinceSha === 'string' && /^[0-9a-f]{7,40}$/i.test(sinceSha.trim())
      ? sinceSha.trim()
      : null

    if (validSince !== null) {
      const incRange = `${validSince}..${wtBranch}`
      const incStat = await execGit(cwd, ['diff', '--stat', incRange])
      if (incStat !== null) {
        const incDiff = await execGit(cwd, ['diff', '-U2', incRange], 2 * 1024 * 1024)
        return formatDiffSummary(incStat, incDiff, limit)
      }
    }

    const fullRange = `${baseBranch}...${wtBranch}`
    const stat = await execGit(cwd, ['diff', '--stat', fullRange])
    if (stat === null) return null
    const diffOut = await execGit(cwd, ['diff', '-U2', fullRange], 2 * 1024 * 1024)
    return formatDiffSummary(stat, diffOut, limit)
  }

  // 2. Non-worktree fallback: path-scoped diff for reported files in cwd
  const rawFiles = Array.isArray(item?.report?.files) ? item.report.files : []
  const files = [...new Set(rawFiles.map((f) => String(f ?? '').trim()).filter((f) => f.length > 0 && !f.startsWith('-')))]
  if (files.length === 0) return null

  const inside = await execGit(cwd, ['rev-parse', '--is-inside-work-tree'])
  if (inside !== 'true') return null

  let stat = await execGit(cwd, ['diff', 'HEAD', '--stat', '--', ...files])
  let useHead = stat !== null
  if (stat === null) {
    stat = await execGit(cwd, ['diff', '--stat', '--', ...files])
  }
  if (stat === null) return null

  const diffArgs = useHead ? ['diff', 'HEAD', '-U2', '--', ...files] : ['diff', '-U2', '--', ...files]
  const diffOut = await execGit(cwd, diffArgs, 2 * 1024 * 1024)
  return formatDiffSummary(stat, diffOut, limit)
}

function execGitResult(cwd, args, timeout = 15_000) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const exitCode = err === null || err === undefined ? 0 : Number.isInteger(err.code) ? err.code : 1
      resolve({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

/**
 * Read the HEAD SHA for a run branch (or workspace HEAD if runBranch is null).
 * @param cwd - git working directory.
 * @param runBranch - optional branch name.
 * @returns Promise<string | null>
 */
export async function readRunHeadSha(cwd, runBranch = null) {
  if (typeof cwd !== 'string' || cwd.length === 0) return null
  return execGit(cwd, ['rev-parse', runBranch || 'HEAD'])
}

/**
 * Read the current HEAD inside an item's isolated worktree, falling back to the
 * team workspace when worktree isolation is off.
 * @param item - workflow item.
 * @param fallbackCwd - workspace directory used when the item has no worktree.
 * @returns Promise<string | null>
 */
export async function readWorktreeHeadSha(item, fallbackCwd = null) {
  const wtPath = item?.git?.worktreePath
  const cwd = typeof wtPath === 'string' && wtPath.length > 0
    ? wtPath
    : (typeof fallbackCwd === 'string' && fallbackCwd.length > 0 ? fallbackCwd : null)
  if (cwd === null) return item?.git?.sha ?? null
  return (await execGit(cwd, ['rev-parse', 'HEAD'])) ?? item?.git?.sha ?? null
}

/**
 * Build a reader bound to one workspace, for review messages that need to
 * compare a host-verified snapshot against the item's current HEAD.
 * @param cwd - team workspace directory.
 * @returns `(item) => Promise<string | null>`
 */
export function worktreeHeadReader(cwd) {
  return (item) => readWorktreeHeadSha(item, cwd)
}

/**
 * Normalize a `runIntegrationVerify` result into the persisted `state.integrationGate`
 * and `gate.integration` structure.
 */
export function toIntegrationGateRecord(integration) {
  return {
    pass: integration.ok === true,
    branch: integration.branch ?? null,
    runSha: integration.runSha ?? null,
    ranAt: integration.ranAt ?? new Date().toISOString(),
    durationMs: Number.isFinite(integration.durationMs) ? integration.durationMs : 0,
    results: Array.isArray(integration.results) ? integration.results : [],
    summary: integration.summary ?? null,
    cacheHits: Number.isFinite(integration.cacheHits) ? integration.cacheHits : 0,
    treeSha: integration.treeSha ?? null,
    ...(integration.itemsSignature ? { itemsSignature: integration.itemsSignature } : {}),
  }
}

/**
 * Run post-merge integration verification commands against the run branch (using
 * an isolated detached temporary worktree when the main checkout is on another branch).
 *
 * Results are cached by the run branch's tree SHA and the main workspace path,
 * not the ephemeral temporary worktree, so retrying finalize does not re-run
 * commands that already passed on the same committed content.
 *
 * @param options - `{ cwd, state, timeoutMs?, cacheFile? }`
 * @returns `{ ok, skipped, branch, runSha?, treeSha?, cacheHits, ranAt?, durationMs?, results, error?, summary? }`
 */
export async function runIntegrationVerify({ cwd, state, timeoutMs = null, cacheFile = null, signal = null } = {}) {
  const settings = state?.settings ?? {}
  const commands = normalizeVerifyCommands(settings.integrationVerifyCommands)
  const runBranch = typeof state?.git?.branch === 'string' && state.git.branch.length > 0 ? state.git.branch : null

  if (commands.length === 0) {
    return { ok: true, skipped: true, branch: runBranch, commands: [], results: [], cacheHits: 0, treeSha: null }
  }
  if (typeof cwd !== 'string' || cwd.length === 0) {
    return {
      ok: false,
      skipped: false,
      branch: runBranch,
      runSha: null,
      treeSha: null,
      ranAt: new Date().toISOString(),
      durationMs: 0,
      results: [],
      cacheHits: 0,
      error: 'integration verification requires a workspace cwd',
      summary: 'integration verification requires a workspace cwd',
    }
  }

  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : secondsToMs(settings.integrationVerifyTimeoutSeconds, 900_000)
  const runSha = await readRunHeadSha(cwd, runBranch)
  const treeSha = runSha === null ? null : await resolveTreeSha(cwd, runSha)
  const startedAt = Date.now()
  let verifyCwd = cwd
  let tempWorktreeRel = null
  // The cache key is only trustworthy when we verify runSha in a detached
  // worktree, or when the main checkout is actually on runBranch. If git
  // status fails, run the commands but do not read or write the cache.
  let cacheKeyValid = runBranch === null
  let allowDirty = false

  if (runBranch !== null) {
    const status = await G.gitStatus({ cwd })
    if (status.ok && status.branch === runBranch) cacheKeyValid = true
    if (status.ok && status.branch !== runBranch) {
      await ensureExcludeAgentteam(status, cwd)
      const safeRunId = String(state?.runId ?? 'run').replace(/[^A-Za-z0-9._-]+/g, '-')
      tempWorktreeRel = `.agentteam/worktrees/${safeRunId}/__integration__-${Date.now()}`
      const added = await execGitResult(cwd, ['worktree', 'add', '--detach', tempWorktreeRel, runBranch])
      if (added.exitCode !== 0) {
        const errMsg = (added.stderr || added.stdout || 'git worktree add --detach failed').trim()
        return {
          ok: false,
          skipped: false,
          branch: runBranch,
          runSha,
          treeSha,
          ranAt: new Date().toISOString(),
          durationMs: Date.now() - startedAt,
          results: [],
          cacheHits: 0,
          error: errMsg,
          summary: errMsg,
        }
      }
      verifyCwd = path.resolve(cwd, tempWorktreeRel)
      cacheKeyValid = true
      allowDirty = true
    }
  }

  try {
    const verified = await verifyWithCache({
      cwd: verifyCwd,
      commands,
      timeoutMs: effectiveTimeoutMs,
      concurrency: settings.verifyCommandConcurrency ?? 1,
      cacheFile,
      cacheEnabled: settings.verifyCache !== false && cacheKeyValid,
      successTtlMs: secondsToMs(settings.verifyCacheTtlSeconds, 1_800_000),
      failureTtlMs: secondsToMs(settings.verifyFailureTtlSeconds, 60_000),
      maxEntries: settings.verifyCacheMaxEntries ?? 200,
      treeSha,
      keyCwd: cwd,
      allowDirty,
      diagnostics: settings.structuredFailureDiagnostics !== false,
      signal,
    })
    const durationMs = Date.now() - startedAt
    const ranAt = new Date().toISOString()
    const results = Array.isArray(verified.results) ? verified.results : []
    const cacheHits = Number.isFinite(verified.cacheHits) ? verified.cacheHits : 0
    const verifiedTreeSha = verified.treeSha ?? treeSha
    if (verified.ok === true) {
      return { ok: true, skipped: false, branch: runBranch, runSha, treeSha: verifiedTreeSha, ranAt, durationMs, results, cacheHits }
    }
    const failing = results.filter((r) => r.exitCode !== 0 && r.allowedFailure !== true)
    const summary = failing.length > 0
      ? failing
          .map((r) => {
            const raw = String(r.outputTail ?? '')
            const excerpt = (settings.structuredFailureDiagnostics !== false
              ? diagnoseFailureOutput(raw, { max: 500 })
              : raw.slice(-500)).trim()
            return excerpt.length > 0 ? `${r.command} (exit ${r.exitCode}): ${excerpt}` : `${r.command} (exit ${r.exitCode})`
          })
          .join('; ')
      : (verified.error ?? 'integration verification failed')
    return {
      ok: false,
      skipped: false,
      branch: runBranch,
      runSha,
      treeSha: verifiedTreeSha,
      ranAt,
      durationMs,
      results,
      cacheHits,
      error: verified.error ?? summary,
      summary,
    }
  } finally {
    if (tempWorktreeRel !== null) {
      await execGitResult(cwd, ['worktree', 'remove', '--force', tempWorktreeRel]).catch(() => {})
    }
  }
}
