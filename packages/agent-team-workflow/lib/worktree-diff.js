/**
 * Worktree Diff, Commit Inspection, and Branch Presync Helpers.
 *
 * Stateless git worktree helpers extracted from `worktree-manager.js` (Track H3):
 * - `autoCommitWorktreeIfSafe`: scope-checked auto-commit of dirty worktree files
 * - `createApprovalMergeContext`: shared repo context & run-HEAD SHA probe for batch merges
 * - `presyncWorktreeIfNeeded`: run-branch presync merge skipped while `worktreeBaseSha` matches HEAD
 * - `mergeEarlyStartUpstreams`: early-downstream-start upstream branch sync into a new worktree
 * - `getWorktreeDiffSummary` / `formatDiffSummary`: compact diffstat & bounded patch summary
 * - `worktreeHeadReader`: workspace-bound worktree HEAD SHA reader
 */

import path from 'node:path'
import * as G from './git.js'
import * as W from './workflow.js'
import {
  execGit,
  listDirtyWorktreeFiles,
  readRunHeadSha,
  readWorktreeHeadSha,
} from './worktree-git.js'

/**
 * Merge the branches of dependencies that are still in review into a new
 * downstream worktree (earlyDownstreamStart). A conflict aborts the merge.
 * @returns `{ ok, from: string[], error? }`
 */
export async function mergeEarlyStartUpstreams({ state, item, worktreePath }) {
  const upstreams = W.earlyStartDependencies(state, item)
  if (upstreams.length === 0) return { ok: true, from: [] }
  const from = []
  for (const upstream of upstreams) {
    const fromBranch = upstream.git?.worktreeBranch
    if (typeof fromBranch !== 'string' || fromBranch.length === 0) continue
    const synced = await G.gitWorktreeSync({ cwd: worktreePath, fromBranch, abortOnConflict: true, trustBranches: true })
    if (synced.ok !== true) return { ok: false, from, error: `early start: merging ${upstream.id} (${fromBranch}) failed: ${synced.error ?? 'conflict'}` }
    from.push(upstream.id)
  }
  return { ok: true, from }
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
 * Presync an item's worktree branch with the team run branch before squash-merging.
 * Skips the merge when `worktreeBaseSha` still matches the run branch HEAD.
 * Mutates `repoContext.runHeadSha` when it has to probe `readRunHeadSha`.
 *
 * @param options - `{ cwd, state, item, repoContext }`
 * @returns `{ ok: true, presynced: boolean, presyncSha: string | null } | { ok: false, conflict: true, error, conflictedFiles: string[] }`
 */
export async function presyncWorktreeIfNeeded({ cwd, state, item, repoContext }) {
  if (state.settings?.autoPresyncWorktree === false || !item.git?.worktreePath) {
    return { ok: true, presynced: false, presyncSha: null }
  }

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
  if (!needsSync) return { ok: true, presynced: false, presyncSha: null }

  const syncRes = await G.gitWorktreeSync({
    cwd: item.git.worktreePath,
    fromBranch: state.git.branch,
    abortOnConflict: true,
    trustBranches: true,
    diagnostics: state.settings?.structuredFailureDiagnostics !== false,
  })
  if (syncRes.ok === true && syncRes.merged === true) {
    return { ok: true, presynced: true, presyncSha: syncRes.sha ?? null }
  }
  if (syncRes.ok !== true && syncRes.conflict === true) {
    const conflictedFiles = Array.isArray(syncRes.conflictedFiles) ? syncRes.conflictedFiles : []
    return { ok: false, conflict: true, error: syncRes.error, conflictedFiles }
  }
  return { ok: true, presynced: false, presyncSha: null }
}

/**
 * Format diffstat and bounded unified patch output into a compact markdown block.
 * @param stat - `git diff --stat` text.
 * @param diffOut - `git diff -U2` text or null.
 * @param maxLines - maximum patch lines before truncation.
 */
export function formatDiffSummary(stat, diffOut, maxLines) {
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
 * Detect edits modified in the main checkout (`cwd`) when an item has an
 * isolated worktree whose branch still has 0 commits (`wtHead === worktreeBaseSha`).
 * Performs 0 git calls on `cwd` once the worktree branch has moved past `worktreeBaseSha`.
 *
 * @param options - `{ cwd, item, reportedFiles }`
 * @returns `Promise<string[]>` normalized main-checkout dirty paths matching `reportedFiles` or `item.writeScopes`.
 */
export async function findMisplacedMainCheckoutFiles({ cwd, item, reportedFiles = [] } = {}) {
  const wtPath = item?.git?.worktreePath
  const baseSha = item?.git?.worktreeBaseSha
  if (
    typeof cwd !== 'string' || cwd.trim().length === 0 ||
    typeof wtPath !== 'string' || wtPath.trim().length === 0 ||
    typeof baseSha !== 'string' || baseSha.trim().length === 0 ||
    !Array.isArray(reportedFiles) || reportedFiles.length === 0
  ) {
    return []
  }
  const normalizedReported = reportedFiles
    .map((rf) => W.normalizePath(rf))
    .filter((rf) => rf.length > 0)
  if (normalizedReported.length === 0) return []
  if (path.resolve(wtPath) === path.resolve(cwd)) return []

  const wtHead = await readWorktreeHeadSha(item, cwd)
  if (!wtHead || wtHead !== baseSha) return []

  const rootDirty = await listDirtyWorktreeFiles(cwd)
  if (rootDirty.length === 0) return []

  const writeScopes = (item.writeScopes ?? []).filter((s) => typeof s === 'string' && s.trim().length > 0)
  return rootDirty
    .map((entry) => W.normalizePath(entry))
    .filter(
      (dirty) =>
        dirty.length > 0 &&
        (
          normalizedReported.some((rf) => W.pathInScope(dirty, rf) || W.pathInScope(rf, dirty)) ||
          writeScopes.some((s) => W.pathInScope(dirty, s))
        ),
    )
}
