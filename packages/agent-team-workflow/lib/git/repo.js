/**
 * Repository-level git operations (status, branch, commit, verify, push, merge)
 * for the Agent Team workflow. Extracted from `lib/git.js` (v2.6 PR-9A).
 */

import { runCommand } from '../exec.js'
import { normalizeVerifyCommands } from '../verify-command.js'
import { diagnoseFailureOutput } from '../verify-diagnostics.js'
import {
  ERROR_TAIL,
  OUTPUT_TAIL,
  branchExists,
  buildCompareUrl,
  currentBranch,
  detectBaseBranch,
  dirtyEntries,
  fail,
  failureTail,
  git,
  hasConflicts,
  localMergeMethod,
  messageOf,
  ok,
  parseRemoteUrl,
  porcelainSummary,
  repoRoot,
  resolveRemote,
  safeRefName,
  tailOf,
  textOf,
} from './core.js'

/** Timeout for one verify command (tests can be slow). */
const VERIFY_TIMEOUT_MS = 10 * 60_000
/** Shell used only for configured verify commands. */
const SHELL = '/bin/sh'

/**
 * Read the current state of one repository.
 * @param input - `{ cwd, exec }`.
 * @returns `{ ok, root, branch, clean, staged, unstaged, untracked, remote, ahead, behind }`.
 */
export async function gitStatus(input = {}) {
  try {
    const cwd = textOf(input.cwd).trim()
    if (cwd.length === 0) return fail('gitStatus needs a cwd (repository path)')
    const root = await repoRoot(input.exec, cwd)
    if (root === null) return fail(`"${cwd}" is not a git repository`)
    const summary = await porcelainSummary(input.exec, root)
    if (summary === null) return fail('cannot read the git status of the repository')
    const remote = await resolveRemote(input.exec, root, summary.upstream)
    const staged = summary.staged
    const unstaged = summary.unstaged
    const untracked = summary.untracked
    return ok({
      root,
      branch: summary.branch,
      clean: staged + unstaged + untracked === 0,
      staged,
      unstaged,
      untracked,
      remote,
      ahead: summary.ahead,
      behind: summary.behind,
    })
  } catch (error) {
    return fail(`gitStatus failed: ${messageOf(error)}`)
  }
}

/**
 * Read only the repository root and current branch.
 *
 * This is the cheap subset of `gitStatus` used by batch operations (approval
 * merges) that need neither the dirty summary nor the remote: two subprocesses
 * instead of three, and the result can be reused across every item in a pass.
 *
 * @param input - `{ cwd, exec }`.
 * @returns `{ ok, root, branch }` or `{ ok: false, error }`.
 */
export async function gitRepoContext(input = {}) {
  try {
    const cwd = textOf(input.cwd).trim()
    if (cwd.length === 0) return fail('gitRepoContext needs a cwd (repository path)')
    // One process returns both values: toplevel first, then the branch name.
    // `--abbrev-ref` applies to the revisions that follow it, so HEAD is last.
    const combined = await git(input.exec, cwd, ['rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD'])
    if (combined.exitCode === 0) {
      const lines = combined.stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
      const root = lines[0] ?? ''
      if (root.length > 0) return ok({ root, branch: lines[1] ?? '' })
    }
    // An unborn HEAD (fresh `git init`) fails the combined probe; keep the
    // two-step path so the root is still reported with an empty branch.
    const root = await repoRoot(input.exec, cwd)
    if (root === null) return fail(`"${cwd}" is not a git repository`)
    const branch = await currentBranch(input.exec, root)
    return ok({ root, branch })
  } catch (error) {
    return fail(`gitRepoContext failed: ${messageOf(error)}`)
  }
}

/**
 * Create or switch to one feature branch, refusing a dirty worktree and the
 * base branch itself (docs/16 §2.1).
 * @param input - `{ cwd, branch, base, exec }`.
 * @returns `{ ok, branch, base, created, switched }`.
 */
export async function gitEnsureBranch(input = {}) {
  try {
    const cwd = textOf(input.cwd).trim()
    if (cwd.length === 0) return fail('gitEnsureBranch needs a cwd (repository path)')
    const branch = safeRefName(input.branch)
    if (branch === null) return fail(`"${textOf(input.branch)}" is not a valid branch name`)
    const root = await repoRoot(input.exec, cwd)
    if (root === null) return fail(`"${cwd}" is not a git repository`)
    const declaredBase = textOf(input.base).trim()
    const base = declaredBase.length > 0 ? safeRefName(declaredBase) : await detectBaseBranch(input.exec, root)
    if (base === null) return fail(`"${declaredBase}" is not a valid base branch name`)
    if (branch === base) return fail(`branch "${branch}" cannot be its own base; create a feature branch instead`)

    const dirty = await dirtyEntries(input.exec, root)
    if (dirty === null) return fail('cannot read the git status of the repository')
    if (dirty.length > 0) return fail(`the worktree is dirty (${dirty.length} change(s)); commit or clean it before switching branches`)

    const current = await currentBranch(input.exec, root)
    if (await branchExists(input.exec, root, branch)) {
      if (current === branch) return ok({ branch, base, created: false, switched: false })
      const switched = await git(input.exec, root, ['switch', branch])
      if (switched.exitCode !== 0) return fail(`cannot switch to branch "${branch}": ${tailOf(switched.stderr || switched.stdout, ERROR_TAIL)}`)
      return ok({ branch, base, created: false, switched: true })
    }

    if (!(await branchExists(input.exec, root, base))) return fail(`base branch "${base}" does not exist in this repository`)
    if (current !== base) {
      const toBase = await git(input.exec, root, ['switch', base])
      if (toBase.exitCode !== 0) return fail(`cannot switch to base branch "${base}": ${tailOf(toBase.stderr || toBase.stdout, ERROR_TAIL)}`)
    }
    const created = await git(input.exec, root, ['switch', '-c', branch])
    if (created.exitCode !== 0) return fail(`cannot create branch "${branch}": ${tailOf(created.stderr || created.stdout, ERROR_TAIL)}`)
    return ok({ branch, base, created: true, switched: true })
  } catch (error) {
    return fail(`gitEnsureBranch failed: ${messageOf(error)}`)
  }
}

/**
 * Commit only the requested files (path-scoped: nothing else can slip in).
 * @param input - `{ cwd, files, message, base, exec }` (`base` is optional; it
 *   is detected when omitted so commits to the baseline can be refused).
 * @returns `{ ok, sha, files }`.
 */
export async function gitCommit(input = {}) {
  try {
    const cwd = textOf(input.cwd).trim()
    if (cwd.length === 0) return fail('gitCommit needs a cwd (repository path)')
    const files = Array.isArray(input.files)
      ? [...new Set(input.files.map((file) => textOf(file).trim()).filter((file) => file.length > 0))]
      : []
    if (files.length === 0) return fail('git commit needs at least one file; refusing to commit an empty file set')
    const message = textOf(input.message).trim()
    if (message.length === 0) return fail('a commit needs a non-empty message')
    const root = await repoRoot(input.exec, cwd)
    if (root === null) return fail(`"${cwd}" is not a git repository`)

    const declaredBase = textOf(input.base).trim()
    const base = declaredBase.length > 0 ? declaredBase : await detectBaseBranch(input.exec, root)
    const current = await currentBranch(input.exec, root)
    if (base !== null && current === base) return fail(`refusing to commit on the base branch "${base}"; create a feature branch first`)

    const added = await git(input.exec, root, ['add', '--', ...files])
    if (added.exitCode !== 0) return fail(`cannot stage the requested files: ${tailOf(added.stderr || added.stdout, ERROR_TAIL)}`)
    const staged = await git(input.exec, root, ['diff', '--cached', '--name-only', '--', ...files])
    if (staged.exitCode !== 0) return fail('cannot inspect the staged changes')
    const stagedFiles = staged.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    if (stagedFiles.length === 0) return fail('there is nothing to commit; the requested files have no staged changes')

    // `-- <files>` keeps the commit path-scoped even if something else was staged.
    // When resolving a merge conflict (MERGE_HEAD exists), git forbids pathspecs (`-- <files>`).
    const isMerge = (await git(input.exec, root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).exitCode === 0
    const commitArgs = isMerge
      ? ['commit', '-m', message]
      : ['commit', '-m', message, '--', ...files]
    const committed = await git(input.exec, root, commitArgs)
    if (committed.exitCode !== 0) return fail(`git commit failed: ${tailOf(committed.stderr || committed.stdout, ERROR_TAIL)}`)
    const revision = await git(input.exec, root, ['rev-parse', 'HEAD'])
    const sha = revision.exitCode === 0 ? revision.stdout.trim() : null
    return ok({ sha, files: stagedFiles })
  } catch (error) {
    return fail(`gitCommit failed: ${messageOf(error)}`)
  }
}

/**
 * Run the configured verify commands through `/bin/sh -c`.
 *
 * Commands are de-duplicated by trimmed text, optionally run with bounded
 * concurrency, and results preserve first-appearance order. `failFast` skips
 * commands that have not started yet after the first disallowed failure.
 *
 * @param input - `{ cwd, commands, timeoutMs, concurrency, failFast, exec, signal }`.
 * @returns `{ ok, aborted?, results: [{ command, exitCode, outputTail, durationMs, allowedFailure?, skipped?, aborted? }] }`.
 */
export async function gitVerify(input = {}) {
  try {
    const cwd = textOf(input.cwd).trim() || process.cwd()
    const commands = normalizeVerifyCommands(input.commands)
    if (commands.length === 0) return { ok: false, error: 'no verify commands are configured', results: [] }
    const signal = input.signal ?? null
    const timeout = Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? Math.trunc(input.timeoutMs) : VERIFY_TIMEOUT_MS
    const concurrency = Number.isFinite(input.concurrency) && input.concurrency > 0 ? Math.max(1, Math.trunc(input.concurrency)) : 1
    const failFast = input.failFast === true
    const diagnostics = input.diagnostics !== false

    const runOne = async (entry) => {
      if (signal?.aborted === true) {
        return { command: entry.command, exitCode: null, outputTail: '', skipped: true, aborted: true }
      }
      const startedAt = Date.now()
      const commandTimeout = Number.isFinite(entry.timeoutSeconds) && entry.timeoutSeconds > 0 ? Math.trunc(entry.timeoutSeconds * 1000) : timeout
      const run = await runCommand(input.exec, SHELL, ['-c', entry.command], { cwd, timeout: commandTimeout, signal })
      return {
        command: entry.command,
        exitCode: run.exitCode,
        outputTail: run.exitCode === 0
          ? tailOf(`${run.stdout}${run.stderr}`)
          : failureTail(`${run.stdout}${run.stderr}`, OUTPUT_TAIL, diagnostics),
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(entry.allowedFailure === true ? { allowedFailure: true } : {}),
        ...(run.aborted === true ? { aborted: true } : {}),
      }
    }

    const results = new Array(commands.length)
    let stop = false
    if (concurrency === 1) {
      for (let index = 0; index < commands.length; index += 1) {
        if (stop) {
          results[index] = { command: commands[index].command, exitCode: null, outputTail: '', skipped: true }
          continue
        }
        results[index] = await runOne(commands[index])
        if (failFast && results[index].exitCode !== 0 && results[index].allowedFailure !== true) stop = true
      }
    } else {
      let next = 0
      const worker = async () => {
        while (true) {
          if (stop) return
          const index = next
          next += 1
          if (index >= commands.length) return
          const result = await runOne(commands[index])
          results[index] = result
          if (failFast && result.exitCode !== 0 && result.allowedFailure !== true) stop = true
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, commands.length) }, () => worker()))
      for (let index = 0; index < results.length; index += 1) {
        if (results[index] === undefined) results[index] = { command: commands[index].command, exitCode: null, outputTail: '', skipped: true }
      }
    }

    if (signal?.aborted === true || results.some((result) => result?.aborted === true)) {
      return { ok: false, aborted: true, error: 'verify aborted', results }
    }
    const failed = results.find((result) => result.exitCode !== 0 && result.allowedFailure !== true)
    if (failed === undefined) return { ok: true, results }
    return { ok: false, error: `verify command failed: ${failed.command}`, results }
  } catch (error) {
    return { ok: false, error: `gitVerify failed: ${messageOf(error)}`, results: [] }
  }
}

/**
 * Push one branch to its remote (always `push -u`, never `--force`).
 * @param input - `{ cwd, remote, branch, base, exec }` (`base` optional).
 * @returns `{ ok, remote, branch, sha }`.
 */
export async function gitPush(input = {}) {
  try {
    const cwd = textOf(input.cwd).trim()
    if (cwd.length === 0) return fail('gitPush needs a cwd (repository path)')
    const root = await repoRoot(input.exec, cwd)
    if (root === null) return fail(`"${cwd}" is not a git repository`)
    const declaredRemote = textOf(input.remote).trim()
    const remote = declaredRemote.length > 0 ? safeRefName(declaredRemote) : 'origin'
    if (remote === null) return fail(`"${declaredRemote}" is not a valid remote name`)
    const declaredBranch = textOf(input.branch).trim()
    const branch = declaredBranch.length > 0 ? safeRefName(declaredBranch) : await currentBranch(input.exec, root)
    if (branch === null) return fail(`"${declaredBranch}" is not a valid branch name`)
    if (branch.length === 0) return fail('gitPush needs a branch name (or a checked-out branch)')

    const declaredBase = textOf(input.base).trim()
    const base = declaredBase.length > 0 ? declaredBase : await detectBaseBranch(input.exec, root, remote)
    if (base !== null && branch === base) return fail(`refusing to push the base branch "${base}"; push a feature branch and open a PR instead`)

    const url = await git(input.exec, root, ['remote', 'get-url', remote])
    if (url.exitCode !== 0) return fail(`remote "${remote}" is not configured`)
    const pushed = await git(input.exec, root, ['push', '-u', remote, branch])
    if (pushed.exitCode !== 0) return fail(`git push failed: ${tailOf(pushed.stderr || pushed.stdout, ERROR_TAIL)}`)
    const revision = await git(input.exec, root, ['rev-parse', branch])
    return ok({ remote, branch, sha: revision.exitCode === 0 ? revision.stdout.trim() : null })
  } catch (error) {
    return fail(`gitPush failed: ${messageOf(error)}`)
  }
}

/**
 * Merge one branch into a target branch (`--no-ff` by default).
 * Merging into the base branch is the sanctioned release path; merging a
 * branch into itself is refused, and conflicts are aborted, never resolved.
 *
 * Internal callers that already resolved the repository root and current
 * branch may pass `root`, `currentBranch`, and `trustBranches` to skip the
 * corresponding probes; git itself still fails clearly if a ref is missing.
 *
 * @param input - `{ cwd, branch, into, method, message, exec, root?, currentBranch?, trustBranches? }`.
 * @returns `{ ok, sha }`.
 */
export async function gitMerge(input = {}) {
  try {
    const cwd = textOf(input.cwd).trim()
    if (cwd.length === 0) return fail('gitMerge needs a cwd (repository path)')
    const providedRoot = textOf(input.root).trim()
    const root = providedRoot.length > 0 ? providedRoot : await repoRoot(input.exec, cwd)
    if (root === null) return fail(`"${cwd}" is not a git repository`)
    const branch = safeRefName(input.branch)
    if (branch === null) return fail(`"${textOf(input.branch)}" is not a valid source branch name`)
    const declaredInto = textOf(input.into).trim()
    const into = declaredInto.length > 0 ? safeRefName(declaredInto) : await detectBaseBranch(input.exec, root)
    if (into === null) return fail(`"${declaredInto}" is not a valid target branch name`)
    if (branch === into) return fail(`cannot merge a branch into itself (branch === into: "${branch}")`)
    const trustBranches = input.trustBranches === true
    if (!trustBranches) {
      if (!(await branchExists(input.exec, root, branch))) return fail(`source branch "${branch}" does not exist in this repository`)
      if (!(await branchExists(input.exec, root, into))) return fail(`target branch "${into}" does not exist in this repository`)
    }

    const method = localMergeMethod(input.method)
    if (method === null) return fail(`unknown merge method "${textOf(input.method)}"; use no-ff, ff-only or squash`)
    const message = textOf(input.message).trim() || `Merge branch "${branch}" into "${into}"`

    const providedCurrent = textOf(input.currentBranch).trim()
    const current = providedCurrent.length > 0 ? providedCurrent : await currentBranch(input.exec, root)
    if (current !== into) {
      const switched = await git(input.exec, root, ['switch', into])
      if (switched.exitCode !== 0) return fail(`cannot switch to "${into}" to merge: ${tailOf(switched.stderr || switched.stdout, ERROR_TAIL)}`)
    }

    let result
    let squashSha = null
    if (method === 'squash') {
      result = await git(input.exec, root, ['merge', '--squash', '--', branch])
      if (result.exitCode === 0) {
        const committed = await git(input.exec, root, ['commit', '-m', message])
        if (committed.exitCode === 0) {
          // `git commit` prints "[branch abc1234] message"; fall back to
          // rev-parse only when the output shape is unexpected.
          const match = /\[[^\]]*\s([0-9a-f]{7,40})\]\s/.exec(committed.stdout ?? '')
          if (match !== null) squashSha = match[1]
        } else {
          result = { ...committed, stderr: [committed.stderr, committed.stdout].filter(Boolean).join('\n') }
        }
      }
    } else if (method === 'ff-only') {
      result = await git(input.exec, root, ['merge', '--ff-only', branch])
    } else {
      result = await git(input.exec, root, ['merge', '--no-ff', '-m', message, branch])
    }

    if (result.exitCode !== 0) {
      const conflicted = await hasConflicts(input.exec, root)
      if (conflicted) {
        // Never auto-resolve: abort so the worktree is left as it was.
        const aborted = await git(input.exec, root, ['merge', '--abort'])
        if (aborted.exitCode !== 0) {
          // Squash merge does not set MERGE_HEAD; clean unmerged files with checkout HEAD -- .
          await git(input.exec, root, ['checkout', 'HEAD', '--', '.'])
        }
        return fail(`merge of "${branch}" into "${into}" has conflicts; resolve them manually (the merge was aborted)`)
      }
      return fail(`git merge failed: ${failureTail(result.stderr || result.stdout, ERROR_TAIL, input.diagnostics !== false)}`)
    }
    const revision = squashSha === null ? await git(input.exec, root, ['rev-parse', 'HEAD']) : null
    return ok({ sha: squashSha ?? (revision.exitCode === 0 ? revision.stdout.trim() : null), branch, into, method })
  } catch (error) {
    return fail(`gitMerge failed: ${messageOf(error)}`)
  }
}

/**
 * Describe one remote and, for GitHub, the compare URL for a branch pair.
 * @param input - `{ cwd, remote, base, branch, exec }` (`base`/`branch` optional).
 * @returns `{ ok, remote, url, provider, compareUrl }`.
 */
export async function gitRemoteInfo(input = {}) {
  try {
    const cwd = textOf(input.cwd).trim()
    if (cwd.length === 0) return fail('gitRemoteInfo needs a cwd (repository path)')
    const root = await repoRoot(input.exec, cwd)
    if (root === null) return fail(`"${cwd}" is not a git repository`)
    const declaredRemote = textOf(input.remote).trim()
    const remote = declaredRemote.length > 0 ? safeRefName(declaredRemote) : 'origin'
    if (remote === null) return fail(`"${declaredRemote}" is not a valid remote name`)
    const url = await git(input.exec, root, ['remote', 'get-url', remote])
    if (url.exitCode !== 0) return fail(`remote "${remote}" is not configured`)
    const rawUrl = url.stdout.trim()
    const parsed = parseRemoteUrl(rawUrl)
    const base = safeRefName(input.base)
    const branch = safeRefName(input.branch)
    return ok({ remote, url: rawUrl, provider: parsed.provider, compareUrl: buildCompareUrl(parsed, base, branch) })
  } catch (error) {
    return fail(`gitRemoteInfo failed: ${messageOf(error)}`)
  }
}
