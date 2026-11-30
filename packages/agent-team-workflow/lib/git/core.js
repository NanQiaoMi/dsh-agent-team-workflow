/**
 * Git / PR primitives for the Agent Team workflow (docs/16 §2.1).
 *
 * Zero external dependencies: only Node built-ins (`node:child_process`).
 * Every exported function is **total**: it never throws, it never rejects, and
 * every failure is reported as `{ ok: false, error }` with a one-line,
 * human-readable reason the Lead or a member can act on.
 *
 * Safety rules this module enforces (it is the whole point of the module):
 * - git is always invoked as `git <args array>` via `execFile`, never through a
 *   shell string, so a branch name or file path cannot inject flags;
 * - only `git push -u <remote> <branch>` is available — never `--force`;
 * - no `--amend`, no local `rebase`, no history rewriting, no hard resets;
 * - commits are path-scoped (`git commit -m msg -- <files>`), so a report can
 *   only commit the files it declared;
 * - work on the base branch is refused (no direct commits/pushes to `main`);
 * - a conflicting merge is aborted and reported, never auto-resolved.
 *
 * The only shell usage is `gitVerify`, which runs the *configured* verify
 * commands through `/bin/sh -c` exactly as docs/16 §2.1 specifies.
 */

import { runCommand } from '../exec.js'
import { diagnoseFailureOutput } from '../verify-diagnostics.js'

/** Timeout for one git/gh command. */
export const GIT_TIMEOUT_MS = 60_000
/** How much command output is kept in one verify result / error message. */
export const OUTPUT_TAIL = 2_000
export const ERROR_TAIL = 600

/** @returns whether one value is a plain object (not null, not an array). */
export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Coerce a value to text without ever throwing. */
export function textOf(value, fallback = '') {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback
}

/** @returns a short message for any thrown value. */
export function messageOf(error) {
  if (error instanceof Error) return error.message
  return textOf(error, 'unknown error')
}

/** Keep the tail of long command output (the interesting part of a failure). */
export function tailOf(value, max = OUTPUT_TAIL) {
  const text = textOf(value).replace(/\r\n/g, '\n').trim()
  if (text.length <= max) return text
  return `…${text.slice(-max)}`
}

/**
 * Failure excerpt under the same budget as `tailOf`, but keeping the lines
 * that name the failure (assertions, stack frames, conflict markers) instead
 * of only the last `max` characters. `diagnostics === false` restores the
 * blind tail (`structuredFailureDiagnostics: false`).
 */
export function failureTail(value, max = OUTPUT_TAIL, diagnostics = true) {
  if (diagnostics === false) return tailOf(value, max)
  return diagnoseFailureOutput(textOf(value), { max })
}

/** Build a success result. */
export function ok(data) {
  return { ok: true, ...data }
}

/** Build a failure result (never throws). */
export function fail(error, extra = {}) {
  return { ok: false, error: textOf(error, 'git operation failed'), ...extra }
}

/**
 * Validate one git ref-ish name (branch, base, remote) before it is passed as a
 * positional argv entry. This blocks argv injection (`--force` as a branch
 * name) as well as git's own invalid names.
 * @param value - raw name.
 * @returns the safe name, or null when it must be refused.
 */
export function safeRefName(value) {
  const name = textOf(value).trim()
  if (name.length === 0 || name.length > 200) return null
  if (name.startsWith('-')) return null
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name)) return null
  if (name.includes('..') || name.endsWith('/') || name.includes('//')) return null
  return name
}

/**
 * Run one git command.
 * @param exec - injected runner (optional).
 * @param cwd - working directory.
 * @param args - git argv.
 * @param timeout - timeout in ms.
 * @returns normalized process result.
 */
export function git(exec, cwd, args, timeout = GIT_TIMEOUT_MS) {
  return runCommand(exec, 'git', args, { cwd, timeout })
}

/** @returns the repository root, or null when `cwd` is not inside a repository. */
export async function repoRoot(exec, cwd) {
  const result = await git(exec, cwd, ['rev-parse', '--show-toplevel'])
  if (result.exitCode !== 0) return null
  const root = result.stdout.trim()
  return root.length > 0 ? root : null
}

/** @returns the current branch name (`HEAD` when detached), or ''. */
export async function currentBranch(exec, cwd) {
  const result = await git(exec, cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])
  return result.exitCode === 0 ? result.stdout.trim() : ''
}

/** @returns whether one local branch exists. */
export async function branchExists(exec, cwd, branch) {
  const name = safeRefName(branch)
  if (name === null) return false
  const result = await git(exec, cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])
  return result.exitCode === 0
}

/**
 * Detect the repository's base branch without asking the caller: the remote
 * HEAD symbolic ref first, then `init.defaultBranch`, then a local `main` /
 * `master` ref.
 * @returns base branch name, or null when it cannot be determined.
 */
export async function detectBaseBranch(exec, cwd, remote = 'origin') {
  const remoteName = safeRefName(remote)
  if (remoteName !== null) {
    const symbolic = await git(exec, cwd, ['symbolic-ref', '--quiet', `refs/remotes/${remoteName}/HEAD`])
    if (symbolic.exitCode === 0) {
      const ref = symbolic.stdout.trim()
      const prefix = `refs/remotes/${remoteName}/`
      if (ref.startsWith(prefix) && ref.length > prefix.length) return ref.slice(prefix.length)
    }
  }
  const configured = await git(exec, cwd, ['config', '--get', 'init.defaultBranch'])
  if (configured.exitCode === 0 && configured.stdout.trim().length > 0) return configured.stdout.trim()
  for (const candidate of ['main', 'master']) {
    if (await branchExists(exec, cwd, candidate)) return candidate
  }
  return null
}

/**
 * Read the `git status --porcelain=v2 --branch` summary.
 * @returns parsed status, or null when the command failed.
 */
export async function porcelainSummary(exec, cwd) {
  const result = await git(exec, cwd, ['status', '--porcelain=v2', '--branch'])
  if (result.exitCode !== 0) return null
  const summary = { branch: '', upstream: null, ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0 }
  for (const rawLine of result.stdout.split('\n')) {
    const line = rawLine.trimEnd()
    if (line.length === 0) continue
    if (line.startsWith('# branch.head ')) {
      summary.branch = line.slice('# branch.head '.length).trim()
      continue
    }
    if (line.startsWith('# branch.upstream ')) {
      summary.upstream = line.slice('# branch.upstream '.length).trim() || null
      continue
    }
    if (line.startsWith('# branch.ab ')) {
      const match = line.match(/\+(\d+)\s+-(\d+)/)
      if (match !== null) {
        summary.ahead = Number(match[1])
        summary.behind = Number(match[2])
      }
      continue
    }
    if (line.startsWith('1 ') || line.startsWith('2 ') || line.startsWith('u ')) {
      const xy = line.slice(2, 4)
      if (xy.length < 2) continue
      if (xy[0] !== '.') summary.staged += 1
      if (xy[1] !== '.') summary.unstaged += 1
      continue
    }
    if (line.startsWith('? ')) summary.untracked += 1
  }
  return summary
}

/** @returns the plain changed-path lister used for dirty checks (`--porcelain` v1). */
export async function dirtyEntries(exec, cwd) {
  const result = await git(exec, cwd, ['status', '--porcelain'])
  if (result.exitCode !== 0) return null
  return result.stdout
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
}

/** @returns whether the worktree has unmerged (conflicted) paths. */
export async function hasConflicts(exec, cwd) {
  const result = await git(exec, cwd, ['diff', '--name-only', '--diff-filter=U'])
  return result.exitCode === 0 && result.stdout.trim().length > 0
}

/**
 * Resolve the remote name a checkout pushes to: the current branch's upstream,
 * then `origin`, then the first configured remote.
 * @returns remote name, or null.
 */
export async function resolveRemote(exec, cwd, upstream) {
  if (typeof upstream === 'string' && upstream.includes('/')) {
    const name = safeRefName(upstream.split('/')[0])
    if (name !== null) return name
  }
  const listed = await git(exec, cwd, ['remote'])
  if (listed.exitCode !== 0) return null
  const names = listed.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (names.includes('origin')) return 'origin'
  return names.length > 0 ? names[0] : null
}

/**
 * Parse one git remote URL into provider information.
 *
 * Supported shapes: `git@host:owner/repo.git` (scp-like), `ssh://git@host:port/
 * owner/repo.git`, `https://host/owner/repo.git`, `http://`, `git://`. Local
 * paths (`/tmp/remote.git`, `file://...`) yield no provider.
 * @param raw - remote URL as printed by `git remote get-url`.
 * @returns `{ provider, host, owner, repo, webBase }` (nulls when unparseable).
 */
export function parseRemoteUrl(raw) {
  const value = textOf(raw).trim().replace(/\/+$/, '')
  if (value.length === 0) return { provider: null, host: null, owner: null, repo: null, webBase: null }
  let host = null
  let path = ''
  const withScheme = value.match(/^(?:ssh|git|https?|git\+ssh):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/)
  if (withScheme !== null) {
    host = withScheme[1]
    path = withScheme[2]
  } else if (!value.startsWith('/') && !value.startsWith('file://')) {
    const scpLike = value.match(/^(?:[^@/]+@)?([^:/]+):(.+)$/)
    if (scpLike !== null) {
      host = scpLike[1]
      path = scpLike[2]
    }
  }
  if (host === null) return { provider: null, host: null, owner: null, repo: null, webBase: null }
  const cleaned = path
    .replace(/^\/+/, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
  const segments = cleaned.split('/').filter((segment) => segment.length > 0)
  if (segments.length < 2) return { provider: null, host, owner: null, repo: null, webBase: null }
  const repo = segments[segments.length - 1]
  const owner = segments.slice(0, -1).join('/')
  const normalizedHost = host.toLowerCase().replace(/^www\./, '')
  const provider = normalizedHost === 'github.com' ? 'github' : normalizedHost === 'gitlab.com' ? 'gitlab' : normalizedHost === 'bitbucket.org' ? 'bitbucket' : 'other'
  const webBase = `https://${host}/${owner}/${repo}`
  return { provider, host, owner, repo, webBase }
}

/**
 * Build the provider "compare" URL for a branch pair.
 * Only GitHub produces a usable URL (docs/16 §2.1: non-GitHub → null).
 * @param remoteInfo - `parseRemoteUrl` output.
 * @param base - base branch or null.
 * @param branch - head branch or null.
 * @returns compare URL or null.
 */
export function buildCompareUrl(remoteInfo, base, branch) {
  if (remoteInfo === null || remoteInfo.provider !== 'github' || remoteInfo.webBase === null) return null
  const encodeRef = (ref) => ref.split('/').map((part) => encodeURIComponent(part)).join('/')
  if (branch === null) return `${remoteInfo.webBase}/compare`
  if (base === null) return `${remoteInfo.webBase}/compare/${encodeRef(branch)}`
  return `${remoteInfo.webBase}/compare/${encodeRef(base)}...${encodeRef(branch)}`
}

/** @returns the env handed to a child process, merging an optional override. */
export function processEnv(env) {
  if (!isRecord(env)) return undefined
  return { ...process.env, ...env }
}

/** @returns the options bag for one gh invocation. */
function ghOptions(input, cwd) {
  return { cwd, timeout: GIT_TIMEOUT_MS, env: processEnv(input.env) }
}

/**
 * Normalize a pull request number.
 * @returns positive integer, or null.
 */
function prNumber(value) {
  if (Number.isInteger(value) && value > 0) return value
  const parsed = Number.parseInt(textOf(value), 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null
}

/**
 * Map a workflow review verdict onto a gh review action.
 * @returns `'approve' | 'request-changes' | 'comment'`, or null.
 */
function reviewActionOf(verdict) {
  const value = textOf(verdict).trim().toLowerCase()
  if (value === 'approve' || value === 'approved' || value === 'approve_with_nits' || value === 'approve-with-nits') return 'approve'
  if (value === 'request_changes' || value === 'request-changes' || value === 'requestchanges' || value === 'block' || value === 'blocked') return 'request-changes'
  if (value === 'comment' || value === 'note') return 'comment'
  return null
}

/**
 * Map a merge method onto a local `git merge` strategy.
 * @returns `'no-ff' | 'ff-only' | 'squash'` (default `no-ff`), or null.
 */
export function localMergeMethod(method) {
  const value = textOf(method).trim().toLowerCase()
  if (value === '') return 'no-ff'
  if (value === 'no-ff' || value === 'noff' || value === 'merge' || value === 'merge-commit') return 'no-ff'
  if (value === 'ff' || value === 'ff-only' || value === 'fast-forward') return 'ff-only'
  if (value === 'squash') return 'squash'
  return null
}

/**
 * Map a merge method onto the `gh pr merge` flag.
 * @returns `'squash' | 'merge' | 'rebase'` (default `squash`), or null.
 */
function ghMergeMethod(method) {
  const value = textOf(method).trim().toLowerCase()
  if (value === '') return 'squash'
  if (value === 'squash') return 'squash'
  if (value === 'merge' || value === 'no-ff' || value === 'noff' || value === 'merge-commit') return 'merge'
  // A rebase here is the *GitHub* merge strategy, not a local history rewrite.
  if (value === 'rebase') return 'rebase'
  return null
}
