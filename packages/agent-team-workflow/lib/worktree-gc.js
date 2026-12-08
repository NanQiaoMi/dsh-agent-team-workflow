/**
 * Worktree housekeeping (`orphanWorktreeGc`, v2.6 PR-7).
 *
 * Two kinds of debris accumulate around a long-running team:
 *   - worktree registrations under `.git/worktrees` whose directory was
 *     deleted by hand (or by a crashed run) — `git worktree prune` clears them;
 *   - `*.tmp` files under `.agentteam` left by an interrupted atomic write.
 *
 * Only files older than `maxAgeMs` are deleted, so an in-flight run is never
 * disturbed. Worktree directories themselves are never removed here; that is
 * `autoCleanupRunWorktrees`. Every step fails open.
 */

import { execFile } from 'node:child_process'
import { readdir, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { execGit, listDirtyWorktreeFiles } from './worktree-git.js'

/** Default age after which an orphaned `.tmp` file is safe to delete. */
export const ORPHAN_TMP_MAX_AGE_MS = 60 * 60_000

/** `git worktree prune` in one directory; resolves, never rejects. */
function pruneRegistrations(cwd) {
  return new Promise((resolve) => {
    execFile('git', ['worktree', 'prune'], { cwd, timeout: 15_000, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({
        ok: error === null,
        error: error === null ? null : String(stderr || stdout || error.message || '').trim() || 'git worktree prune failed',
      })
    })
  })
}

/** Delete `.tmp` files older than `cutoff` under `dir` (bounded depth). */
async function sweepStaleTmp(dir, removed, cutoff, base = dir, depth = 0) {
  if (depth > 6) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '.git') continue
      await sweepStaleTmp(full, removed, cutoff, base, depth + 1)
    } else if (entry.isFile() && entry.name.endsWith('.tmp')) {
      try {
        const info = await stat(full)
        if (info.mtimeMs > cutoff) continue // still being written
        await unlink(full)
        removed.push(path.relative(base, full))
      } catch {
        /* fail open: a racing writer wins */
      }
    }
  }
}

const DIRTY_ROOT_MERGE_RE =
  /(?:local changes to the following files would be overwritten|commit your changes or stash them before you (?:switch|merge))/i

/**
 * The wake message for an item whose worktree auto-merge conflicted.
 * Names the conflicted files (bounded to 8) so the owner does not have to
 * rediscover them from `git status` (PR-7).
 */
export function worktreeConflictMessage(item, runBranch) {
  const mergeError = item?.git?.worktreeMergeError ?? ''
  if (item?.git?.worktreeMergeDirtyRoot === true || DIRTY_ROOT_MERGE_RE.test(mergeError)) {
    return `[AUTO_DISPATCH] Task ${item.id} "${item.subject}" is APPROVED, but uncommitted local changes in the main checkout (branch "${runBranch ?? ''}") blocked auto-merge of item ${item.id}.\nError: ${mergeError}\nAction required: Lead should inspect the main checkout and clean, commit, or relocate uncommitted main-checkout edits so "${item.id}" can merge cleanly.`
  }
  const files = Array.isArray(item?.git?.worktreeConflictedFiles) ? item.git.worktreeConflictedFiles.filter((file) => typeof file === 'string' && file.length > 0) : []
  const filesLine = files.length > 0
    ? `\nConflicted files: ${files.slice(0, 8).join(', ')}${files.length > 8 ? ` (+${files.length - 8} more)` : ''}`
    : ''
  return `[AUTO_DISPATCH] Task ${item.id} "${item.subject}" is APPROVED but encountered a merge conflict during auto-merge into branch "${runBranch ?? ''}".${filesLine}\nError: ${item.git.worktreeMergeError}\nAction required: Worker or Lead can run team_flow_git { action: "worktree_sync", item_id: "${item.id}" } to pull updates and resolve conflicts.`
}

/**
 * Prune stale worktree registrations and expired `.tmp` files.
 *
 * @param options.cwd - project root.
 * @param options.state - current run state (its `settings.orphanWorktreeGc` gates the pass).
 * @returns `{ ok, skipped?, reason?, pruned?, removed, pruneError? }`.
 */
export async function pruneOrphanWorktrees({ cwd, state = null, now = Date.now(), maxAgeMs = ORPHAN_TMP_MAX_AGE_MS } = {}) {
  if (state?.settings?.orphanWorktreeGc === false) return { ok: false, skipped: true, reason: 'disabled' }
  if (typeof cwd !== 'string' || cwd.length === 0) return { ok: false, skipped: true, reason: 'no_cwd' }
  const pruned = await pruneRegistrations(cwd)
  const removed = []
  await sweepStaleTmp(path.join(cwd, '.agentteam'), removed, now - maxAgeMs)
  return { ok: pruned.ok, pruned: pruned.ok, removed, pruneError: pruned.error }
}

/**
 * Read-only diagnostic helper for unmerged item worktrees left behind after an
 * interrupted or stalled run. Inspects each unmerged item's worktree directory
 * for dirty uncommitted files (`git status --porcelain`) and HEAD movement
 * relative to `item.git.worktreeBaseSha` (`git rev-parse HEAD`).
 *
 * Strictly read-only, fail-open on missing directories or git errors, and never
 * mutates git repositories or run state.
 *
 * @param options - `{ cwd?, state }`
 * @returns `Promise<{ ok: true, orphans: Array<{ itemId, owner, status, worktreePath, exists, dirtyFiles, headMoved, headSha, baseSha }> }>`
 */
export async function inspectOrphanedWorktrees({ cwd = null, state = null } = {}) {
  const items = Array.isArray(state?.items) ? state.items : []
  const orphans = []

  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const rawPath = typeof item.git?.worktreePath === 'string' ? item.git.worktreePath.trim() : ''
    if (rawPath.length === 0) continue
    if (item.git?.worktreeMergedAt) continue

    const worktreePath = path.isAbsolute(rawPath)
      ? rawPath
      : (typeof cwd === 'string' && cwd.length > 0 ? path.resolve(cwd, rawPath) : rawPath)
    const baseSha = typeof item.git?.worktreeBaseSha === 'string' && item.git.worktreeBaseSha.trim().length > 0
      ? item.git.worktreeBaseSha.trim()
      : null

    let exists = false
    try {
      const info = await stat(worktreePath)
      exists = info.isDirectory()
    } catch {
      exists = false
    }

    let dirtyFiles = []
    let headSha = null
    if (exists) {
      dirtyFiles = await listDirtyWorktreeFiles(worktreePath).catch(() => [])
      headSha = await execGit(worktreePath, ['rev-parse', 'HEAD']).catch(() => null)
    }

    const headMoved = headSha !== null && baseSha !== null && headSha !== baseSha
    orphans.push({
      itemId: typeof item.id === 'string' ? item.id : null,
      owner: typeof item.owner === 'string' ? item.owner : null,
      status: typeof item.status === 'string' ? item.status : null,
      worktreePath,
      exists,
      dirtyFiles,
      headMoved,
      headSha,
      baseSha,
    })
  }

  return { ok: true, orphans }
}
