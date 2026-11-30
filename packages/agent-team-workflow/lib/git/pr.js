/**
 * GitHub CLI (`gh`) pull-request operations. Extracted from `lib/git.js`
 * (v2.6 PR-9A).
 */

import { runCommand } from '../exec.js'
import { gitRemoteInfo } from './repo.js'
import { ERROR_TAIL, GIT_TIMEOUT_MS, buildCompareUrl, currentBranch, detectBaseBranch, fail, git, isRecord, messageOf, ok, parseRemoteUrl, processEnv, repoRoot, resolveRemote, safeRefName, tailOf, textOf } from './core.js'

/**
 * Build `gh` invocation options, sharing the git timeout and env passthrough.
 * @param input - caller input with an optional `env`.
 * @param cwd - working directory for `gh`.
 */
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

/**
 * Probe the GitHub CLI: installed (`gh --version`) and logged in
 * (`gh auth status`). Never throws; a probe is always "ok".
 * @param input - `{ exec, env }`.
 * @returns `{ installed, authenticated, version }`.
 */
export async function ghAvailable(input = {}) {
  try {
    const options = ghOptions(input)
    const version = await runCommand(input.exec, 'gh', ['--version'], options)
    if (version.exitCode !== 0) return { installed: false, authenticated: false, version: null }
    const match = version.stdout.match(/gh version\s+(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/)
    const parsedVersion = match !== null ? match[1] : null
    const auth = await runCommand(input.exec, 'gh', ['auth', 'status'], options)
    return { installed: true, authenticated: auth.exitCode === 0, version: parsedVersion }
  } catch {
    return { installed: false, authenticated: false, version: null }
  }
}

/**
 * Create or update the pull request for one branch.
 * With a usable gh this creates/edits the PR; otherwise it returns
 * `mode: 'manual'` with a GitHub compare URL the Lead can open by hand.
 * @param input - `{ cwd, branch, base, title, body, remote, exec, env }`.
 * @returns `{ ok, mode: 'gh'|'manual', url, number }`.
 */
export async function gitPrCreateOrUpdate(input = {}) {
  try {
    const cwd = textOf(input.cwd).trim()
    if (cwd.length === 0) return fail('gitPrCreateOrUpdate needs a cwd (repository path)')
    const root = await repoRoot(input.exec, cwd)
    if (root === null) return fail(`"${cwd}" is not a git repository`)
    const branch = safeRefName(input.branch) ?? (await currentBranch(input.exec, root))
    if (branch === null || branch.length === 0) return fail('gitPrCreateOrUpdate needs a branch name')
    const declaredBase = textOf(input.base).trim()
    const base = declaredBase.length > 0 ? safeRefName(declaredBase) : await detectBaseBranch(input.exec, root)
    if (base === null) return fail(`"${declaredBase}" is not a valid base branch name`)
    if (branch === base) return fail(`refusing to open a PR from the base branch "${base}"`)
    const title = textOf(input.title).trim() || `agentteam: ${branch}`
    const body = textOf(input.body)

    const remoteInfo = await gitRemoteInfo({ cwd: root, remote: input.remote, base, branch, exec: input.exec })
    if (!remoteInfo.ok || remoteInfo.provider !== 'github') {
      return ok({
        mode: 'manual',
        url: remoteInfo.ok ? remoteInfo.compareUrl : null,
        number: null,
        reason: remoteInfo.ok ? `remote "${remoteInfo.remote}" is not a GitHub host` : 'no usable remote',
      })
    }
    const gh = await ghAvailable({ exec: input.exec, env: input.env })
    if (!gh.installed || !gh.authenticated) {
      return ok({
        mode: 'manual',
        url: remoteInfo.compareUrl,
        number: null,
        reason: gh.installed ? 'gh is not authenticated' : 'gh is not installed',
      })
    }

    const options = ghOptions(input, root)
    const existing = await runCommand(input.exec, 'gh', ['pr', 'view', branch, '--json', 'number,url'], options)
    if (existing.exitCode === 0) {
      let parsed = null
      try {
        parsed = JSON.parse(existing.stdout)
      } catch {
        parsed = null
      }
      const number = prNumber(parsed?.number)
      const url = textOf(parsed?.url).trim() || null
      if (number === null) return fail('gh found a pull request but reported no usable number')
      const edited = await runCommand(input.exec, 'gh', ['pr', 'edit', String(number), '--title', title, '--body', body, '--base', base], options)
      if (edited.exitCode !== 0) return fail(`gh pr edit failed: ${tailOf(edited.stderr || edited.stdout, ERROR_TAIL)}`)
      return ok({ mode: 'gh', url, number, updated: true })
    }

    const created = await runCommand(input.exec, 'gh', ['pr', 'create', '--head', branch, '--base', base, '--title', title, '--body', body], options)
    if (created.exitCode !== 0) return fail(`gh pr create failed: ${tailOf(created.stderr || created.stdout, ERROR_TAIL)}`)
    const url = created.stdout.trim().split('\n').map((line) => line.trim()).filter((line) => line.length > 0).pop() ?? null
    const numberMatch = typeof url === 'string' ? url.match(/\/pull\/(\d+)/) : null
    return ok({ mode: 'gh', url, number: numberMatch !== null ? Number(numberMatch[1]) : null, updated: false })
  } catch (error) {
    return fail(`gitPrCreateOrUpdate failed: ${messageOf(error)}`)
  }
}

/**
 * Submit a review verdict on a pull request (manual mode records the intent).
 * @param input - `{ cwd, number, verdict, body, exec, env }`.
 * @returns `{ ok, mode: 'gh'|'manual', action, number }`.
 */
export async function gitPrReview(input = {}) {
  try {
    const number = prNumber(input.number)
    if (number === null) return fail('gitPrReview needs a pull request number')
    const action = reviewActionOf(input.verdict)
    if (action === null) return fail(`unknown review verdict "${textOf(input.verdict)}"; expected approve / approve_with_nits / request_changes / block / comment`)
    const gh = await ghAvailable({ exec: input.exec, env: input.env })
    if (!gh.installed || !gh.authenticated) {
      return ok({ mode: 'manual', action, number, reason: gh.installed ? 'gh is not authenticated' : 'gh is not installed' })
    }
    const body = textOf(input.body).trim()
    const args = ['pr', 'review', String(number), `--${action}`]
    if (body.length > 0) args.push('--body', body)
    const reviewed = await runCommand(input.exec, 'gh', args, ghOptions(input, textOf(input.cwd).trim() || undefined))
    if (reviewed.exitCode !== 0) return fail(`gh pr review failed: ${tailOf(reviewed.stderr || reviewed.stdout, ERROR_TAIL)}`)
    return ok({ mode: 'gh', action, number })
  } catch (error) {
    return fail(`gitPrReview failed: ${messageOf(error)}`)
  }
}

/**
 * Merge a pull request (manual mode hands the local merge to the caller).
 * @param input - `{ cwd, number, method, exec, env }`.
 * @returns `{ ok, mode: 'gh'|'manual', sha }`.
 */
export async function gitPrMerge(input = {}) {
  try {
    const number = prNumber(input.number)
    if (number === null) return fail('gitPrMerge needs a pull request number')
    const method = ghMergeMethod(input.method)
    if (method === null) return fail(`unknown merge method "${textOf(input.method)}"; use squash, merge or rebase`)
    const gh = await ghAvailable({ exec: input.exec, env: input.env })
    if (!gh.installed || !gh.authenticated) {
      return ok({ mode: 'manual', number, method, sha: null, reason: gh.installed ? 'gh is not authenticated' : 'gh is not installed' })
    }
    const options = ghOptions(input, textOf(input.cwd).trim() || undefined)
    const merged = await runCommand(input.exec, 'gh', ['pr', 'merge', String(number), `--${method}`], options)
    if (merged.exitCode !== 0) return fail(`gh pr merge failed: ${tailOf(merged.stderr || merged.stdout, ERROR_TAIL)}`)
    const view = await runCommand(input.exec, 'gh', ['pr', 'view', String(number), '--json', 'mergeCommit,headRefOid'], options)
    let sha = null
    if (view.exitCode === 0) {
      try {
        const parsed = JSON.parse(view.stdout)
        sha = textOf(parsed?.mergeCommit?.oid).trim() || textOf(parsed?.headRefOid).trim() || null
      } catch {
        sha = null
      }
    }
    return ok({ mode: 'gh', number, method, sha })
  } catch (error) {
    return fail(`gitPrMerge failed: ${messageOf(error)}`)
  }
}

/**
 * Inspect a pull request via `gh pr view` and optional `gh pr diff`.
 * Falls back to `{ ok: true, mode: 'manual', available: false }` when `gh`
 * is missing or unauthenticated.
 *
 * @param input - `{ cwd, number?, branch?, includeDiff?, maxDiffBytes?, exec, env }`.
 * @returns `{ ok, mode: 'gh'|'manual', available, pr, files, reviews, checks, diff, diffTruncated }`.
 */
export async function gitPrInspect(input = {}) {
  try {
    const cwd = textOf(input.cwd).trim()
    if (cwd.length === 0) return fail('gitPrInspect needs a cwd (repository path)')
    const root = await repoRoot(input.exec, cwd)
    if (root === null) return fail(`"${cwd}" is not a git repository`)

    const remoteInfo = await gitRemoteInfo({ cwd: root, remote: input.remote, exec: input.exec })
    if (!remoteInfo.ok || remoteInfo.provider !== 'github') {
      return ok({
        mode: 'manual',
        available: false,
        reason: remoteInfo.ok ? `remote "${remoteInfo.remote}" is not a GitHub host` : 'no usable remote',
        pr: null,
        files: [],
        reviews: [],
        checks: [],
        diff: null,
        diffTruncated: false,
      })
    }

    const gh = await ghAvailable({ exec: input.exec, env: input.env })
    if (!gh.installed || !gh.authenticated) {
      return ok({
        mode: 'manual',
        available: false,
        reason: gh.installed ? 'gh is not authenticated' : 'gh is not installed',
        pr: null,
        files: [],
        reviews: [],
        checks: [],
        diff: null,
        diffTruncated: false,
      })
    }

    const num = prNumber(input.number)
    const target = num !== null ? String(num) : (safeRefName(input.branch) ?? (await currentBranch(input.exec, root)))
    if (!target || target.length === 0) return fail('gitPrInspect needs a PR number or branch name')

    const options = ghOptions(input, root)
    const fields = 'number,title,body,url,state,isDraft,baseRefName,headRefName,headRefOid,additions,deletions,changedFiles,files,reviews,statusCheckRollup,author,labels'
    const viewed = await runCommand(input.exec, 'gh', ['pr', 'view', target, '--json', fields], options)
    if (viewed.exitCode !== 0) return fail(`gh pr view failed: ${tailOf(viewed.stderr || viewed.stdout, ERROR_TAIL)}`)

    let parsed = null
    try {
      parsed = JSON.parse(viewed.stdout)
    } catch {
      return fail('gh pr view returned invalid JSON')
    }
    if (!isRecord(parsed)) return fail('gh pr view returned unexpected payload')

    const files = (Array.isArray(parsed.files) ? parsed.files : []).map((f) => ({
      path: textOf(f?.path).trim(),
      additions: Number.isFinite(f?.additions) ? f.additions : 0,
      deletions: Number.isFinite(f?.deletions) ? f.deletions : 0,
    })).filter((f) => f.path.length > 0)

    const reviews = (Array.isArray(parsed.reviews) ? parsed.reviews : []).map((r) => ({
      author: textOf(r?.author?.login).trim() || null,
      state: textOf(r?.state).trim() || null,
      submittedAt: textOf(r?.submittedAt).trim() || null,
      body: textOf(r?.body).slice(0, 1000),
    }))

    const checks = (Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : []).map((c) => ({
      name: textOf(c?.name || c?.context).trim() || 'check',
      status: textOf(c?.status || c?.state).trim() || null,
      conclusion: textOf(c?.conclusion || c?.state).trim() || null,
    }))

    let diff = null
    let diffTruncated = false
    if (input.includeDiff !== false) {
      const diffRes = await runCommand(input.exec, 'gh', ['pr', 'diff', target], options)
      if (diffRes.exitCode === 0) {
        const rawDiff = textOf(diffRes.stdout)
        const rawMax = Number.isInteger(input.maxDiffBytes) ? input.maxDiffBytes : 24576
        const maxDiffBytes = Math.min(131072, Math.max(0, rawMax))
        if (maxDiffBytes > 0 && rawDiff.length > maxDiffBytes) {
          diff = rawDiff.slice(0, maxDiffBytes)
          diffTruncated = true
        } else {
          diff = rawDiff
        }
      }
    }

    return ok({
      mode: 'gh',
      available: true,
      pr: {
        number: prNumber(parsed.number),
        title: textOf(parsed.title).trim(),
        body: textOf(parsed.body).slice(0, 8000),
        url: textOf(parsed.url).trim() || null,
        state: textOf(parsed.state).trim() || null,
        isDraft: parsed.isDraft === true,
        baseBranch: textOf(parsed.baseRefName).trim() || null,
        headBranch: textOf(parsed.headRefName).trim() || null,
        headSha: textOf(parsed.headRefOid).trim() || null,
        author: textOf(parsed.author?.login).trim() || null,
        labels: (Array.isArray(parsed.labels) ? parsed.labels : []).map((l) => textOf(l?.name).trim()).filter(Boolean),
        additions: Number.isFinite(parsed.additions) ? parsed.additions : 0,
        deletions: Number.isFinite(parsed.deletions) ? parsed.deletions : 0,
        changedFiles: Number.isFinite(parsed.changedFiles) ? parsed.changedFiles : files.length,
      },
      files,
      reviews,
      checks,
      diff,
      diffTruncated,
    })
  } catch (error) {
    return fail(`gitPrInspect failed: ${messageOf(error)}`)
  }
}
