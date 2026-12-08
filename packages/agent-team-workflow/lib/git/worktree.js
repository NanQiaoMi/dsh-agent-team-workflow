/**
 * Linked-worktree operations (add, remove, list, sync). Extracted from
 * `lib/git.js` (v2.6 PR-9A).
 */

import { ERROR_TAIL, branchExists, currentBranch, fail, failureTail, git, hasConflicts, messageOf, ok, repoRoot, safeRefName, tailOf, textOf } from './core.js'

/**
 * Create one isolated git worktree (docs/19 §6 P1-2).
 *
 * Worktrees are the only real isolation git offers without rewriting the
 * shared checkout; callers serialize item work because members share a cwd.
 * `reuseBranch` attaches an existing branch instead of creating one, which
 * lets a caller retry after a partially completed concurrent add. A caller
 * that already resolved the repository root (batch provisioning) passes
 * `root` to skip the redundant probe.
 * @param input - `{ cwd, path, branch, startPoint?, reuseBranch?, root?, exec }`.
 * @returns `{ ok, path, branch }`.
 */
export async function gitWorktreeAdd(input = {}) {
  try {
    const cwd = textOf(input.cwd).trim()
    if (cwd.length === 0) return fail('gitWorktreeAdd needs a cwd (repository path)')
    const providedRoot = textOf(input.root).trim()
    const root = providedRoot.length > 0 ? providedRoot : await repoRoot(input.exec, cwd)
    if (root === null) return fail(`"${cwd}" is not a git repository`)
    const target = textOf(input.path).trim()
    if (target.length === 0 || target.startsWith('/')) return fail('worktreeAdd needs a relative path')
    const branch = safeRefName(input.branch)
    if (branch === null) return fail(`"${textOf(input.branch)}" is not a valid branch name`)
    const start = textOf(input.startPoint).trim()
    const reuseBranch = input.reuseBranch === true
    const args = reuseBranch
      ? ['worktree', 'add', '--', target, branch]
      : ['worktree', 'add', '-b', branch, '--', target]
    if (!reuseBranch && start.length > 0) args.push(start)
    const added = await git(input.exec, root, args)
    if (added.exitCode !== 0) return fail(`worktree add failed: ${tailOf(added.stderr || added.stdout, ERROR_TAIL)}`)
    return ok({ path: target, branch })
  } catch (error) {
    return fail(`gitWorktreeAdd failed: ${messageOf(error)}`)
  }
}

/** Remove one worktree (the branch is kept). */
export async function gitWorktreeRemove(input = {}) {
  try {
    const cwd = textOf(input.cwd).trim()
    if (cwd.length === 0) return fail('gitWorktreeRemove needs a cwd (repository path)')
    const root = await repoRoot(input.exec, cwd)
    if (root === null) return fail(`"${cwd}" is not a git repository`)
    const target = textOf(input.path).trim()
    if (target.length === 0) return fail('worktreeRemove needs a path')
    const removed = await git(input.exec, root, ['worktree', 'remove', '--', target])
    if (removed.exitCode !== 0) return fail(`worktree remove failed: ${tailOf(removed.stderr || removed.stdout, ERROR_TAIL)}`)
    return ok({ path: target })
  } catch (error) {
    return fail(`gitWorktreeRemove failed: ${messageOf(error)}`)
  }
}

/** @returns the registered worktrees `{ ok, worktrees: [{path, branch, head, detached, bare}] }`. */
export async function gitWorktreeList(input = {}) {
  try {
    const cwd = textOf(input.cwd).trim()
    if (cwd.length === 0) return fail('gitWorktreeList needs a cwd (repository path)')
    const root = await repoRoot(input.exec, cwd)
    if (root === null) return fail(`"${cwd}" is not a git repository`)
    const listed = await git(input.exec, root, ['worktree', 'list', '--porcelain'])
    if (listed.exitCode !== 0) return fail(`worktree list failed: ${tailOf(listed.stderr || listed.stdout, ERROR_TAIL)}`)
    const worktrees = []
    let current = null
    const flush = () => {
      if (current === null) return
      worktrees.push(current)
      current = null
    }
    for (const rawLine of listed.stdout.split(/\r?\n/)) {
      const line = rawLine.trimEnd()
      if (line.trim().length === 0) {
        flush()
        continue
      }
      if (line.startsWith('worktree ')) {
        flush()
        current = { path: line.slice(9).trim(), branch: null, head: null, detached: false, bare: false }
        continue
      }
      if (current === null) continue
      if (line.startsWith('HEAD ')) {
        current.head = line.slice(5).trim() || null
      } else if (line.startsWith('branch ')) {
        current.branch = line.slice(7).trim().replace(/^refs\/heads\//, '') || null
        current.detached = false
      } else if (line === 'detached') {
        current.branch = null
        current.detached = true
      } else if (line === 'bare') {
        current.bare = true
      }
    }
    flush()
    return ok({ worktrees })
  } catch (error) {
    return fail(`gitWorktreeList failed: ${messageOf(error)}`)
  }
}

/**
 * Synchronize one worktree by merging updates from another branch (typically the run branch).
 * Conflicting merges are aborted immediately, keeping the worktree clean, and returning
 * the list of conflicted files so the caller can diagnose or report.
 * @param input - `{ cwd, fromBranch, exec }`.
 * @returns `{ ok, merged, upToDate, conflict, conflictedFiles, sha, fromBranch }`.
 */
export async function gitWorktreeSync(input = {}) {
  try {
    const cwd = textOf(input.cwd).trim()
    if (cwd.length === 0) return fail('gitWorktreeSync needs a cwd (worktree repository path)')
    const trustBranches = input.trustBranches === true
    let root = cwd
    if (!trustBranches) {
      const detected = await repoRoot(input.exec, cwd)
      if (detected === null) return fail(`"${cwd}" is not a git repository`)
      root = detected
    }
    const fromBranch = safeRefName(input.fromBranch)
    if (fromBranch === null) return fail(`"${textOf(input.fromBranch)}" is not a valid source branch name`)
    if (!trustBranches) {
      if (!(await branchExists(input.exec, root, fromBranch))) {
        return fail(`source branch "${fromBranch}" does not exist in this repository`)
      }
      const current = await currentBranch(input.exec, root)
      if (current === fromBranch) {
        return fail(`cannot sync branch "${fromBranch}" into itself`)
      }
    }

    const merged = await git(input.exec, root, ['merge', '--no-edit', fromBranch])
    if (merged.exitCode === 0) {
      const output = `${merged.stdout}\n${merged.stderr}`
      const upToDate = output.includes('Already up to date')
      const revision = upToDate ? null : await git(input.exec, root, ['rev-parse', 'HEAD'])
      const sha = revision !== null && revision.exitCode === 0 ? revision.stdout.trim() : null
      return ok({
        merged: !upToDate,
        upToDate,
        conflict: false,
        conflictedFiles: [],
        fromBranch,
        sha,
      })
    }

    const conflicted = await hasConflicts(input.exec, root)
    if (conflicted) {
      const filesResult = await git(input.exec, root, ['diff', '--name-only', '--diff-filter=U'])
      const conflictedFiles = filesResult.exitCode === 0
        ? filesResult.stdout.split('\n').map((l) => l.trim()).filter((l) => l.length > 0)
        : []
      const abortOnConflict = input.abortOnConflict === true
      if (abortOnConflict) {
        await git(input.exec, root, ['merge', '--abort'])
      }
      return fail(
        `sync from "${fromBranch}" has conflicts in [${conflictedFiles.join(', ')}]${abortOnConflict ? '; merge was aborted' : '; resolve conflicts and commit'}`,
        { conflict: true, conflictedFiles, fromBranch, upToDate: false, merged: false, mergeInProgress: !abortOnConflict },
      )
    }

    return fail(`git merge --no-edit "${fromBranch}" failed: ${failureTail(merged.stderr || merged.stdout, ERROR_TAIL, input.diagnostics !== false)}`, {
      conflict: false,
      conflictedFiles: [],
      fromBranch,
      upToDate: false,
      merged: false,
    })
  } catch (error) {
    return fail(`gitWorktreeSync failed: ${messageOf(error)}`, {
      conflict: false,
      conflictedFiles: [],
      upToDate: false,
      merged: false,
    })
  }
}
