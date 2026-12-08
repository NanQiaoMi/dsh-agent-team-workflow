/**
 * Snapshot cache, repo fingerprint, ETag builder, and commit details loader.
 */

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  enrichWorktrees,
  fetchCommitDiffFiles,
  fetchCommitLog,
  fetchCommitMetadata,
  fetchLocalBranches,
  fetchWorktreesPorcelain,
  resolveCommonDir,
  resolveRepoContext,
  runGit,
} from './git-runner.js'
import { layoutGitGraph } from './graph-layout.js'
import { emptyStatus, formatRelativeTime, parseGitStatus, parseWorktreeList } from './parsers.js'

/** Default reuse window for an unchanged `.git` fingerprint (ms). */
const DEFAULT_CACHE_TTL_MS = 1500
/** Upper bound on cached snapshot variants (cwd × limit). */
const MAX_CACHE_ENTRIES = 64

const snapshotCache = new Map()
const inFlightSnapshots = new Map()

/**
 * Build a zero-subprocess fingerprint of the `.git` metadata.
 *
 * Stats HEAD, the index, packed refs, ref/remote directories and the current
 * branch ref. Any change to HEAD, staged content, branch tips or refs changes
 * the fingerprint, so an unchanged fingerprint means log/branch are reusable.
 * @param {string} repoRoot
 * @param {string} gitDir
 * @param {{ stat?: Function, readFile?: Function }} [options]
 * @returns {Promise<string>}
 */
export async function computeRepoFingerprint(repoRoot, gitDir, options = {}) {
  const statFn = typeof options.stat === 'function' ? options.stat : stat
  const readFn = typeof options.readFile === 'function' ? options.readFile : readFile
  const targets = []
  const seenPaths = new Set()
  const addTarget = (label, path) => {
    if (seenPaths.has(path)) return
    seenPaths.add(path)
    targets.push([label, path])
  }
  addTarget('HEAD', join(gitDir, 'HEAD'))
  addTarget('index', join(gitDir, 'index'))

  // Linked worktrees keep refs in the common git dir; read `commondir` so a
  // commit made inside a worktree still moves the fingerprint. The worktree
  // registry itself is statted so adding/removing a worktree invalidates the
  // snapshot even when no ref moved.
  const commonDir = await resolveCommonDir(gitDir, { readFile: readFn })
  addTarget('worktrees', join(commonDir, 'worktrees'))
  addTarget('packed-refs', join(commonDir, 'packed-refs'))
  addTarget('refs/heads', join(commonDir, 'refs', 'heads'))
  addTarget('refs/remotes', join(commonDir, 'refs', 'remotes'))

  let headRef = ''
  try {
    headRef = String(await readFn(join(gitDir, 'HEAD'), 'utf8')).trim()
  } catch {
    /* detached/unreadable HEAD is still covered by the HEAD stat */
  }
  if (headRef.startsWith('ref: ')) {
    const refName = headRef.slice(5).trim()
    if (refName.length > 0) addTarget(refName, join(commonDir, refName))
  }

  const stamps = await Promise.all(
    targets.map(async ([label, path]) => {
      try {
        const info = await statFn(path)
        return `${label}:${Math.round(info.mtimeMs)}:${info.size}`
      } catch {
        return `${label}:-`
      }
    }),
  )
  return `${repoRoot}\u0000${gitDir}\u0000${stamps.join('|')}`
}

/** @returns a stable digest of the working-tree status shown in the graph. */
function statusDigest(status) {
  if (!status) return ''
  const files = Array.isArray(status.files) ? status.files : []
  return createHash('sha1')
    .update(
      JSON.stringify({
        headOid: status.headOid,
        headBranch: status.headBranch,
        upstream: status.upstream,
        ahead: status.ahead,
        behind: status.behind,
        staged: status.staged,
        unstaged: status.unstaged,
        untracked: status.untracked,
        unmerged: status.unmerged ?? 0,
        files: files.map((file) => [file.path, file.origPath ?? '', file.xy]),
      }),
    )
    .digest('hex')
}

/** Drop the in-process snapshot cache (tests / plugin reload). */
export function clearGitSnapshotCache() {
  snapshotCache.clear()
  inFlightSnapshots.clear()
}

/**
 * Build the strong ETag for one snapshot payload.
 * @param {object} snapshot
 * @param {number} limit
 * @returns {string} quoted HTTP entity tag
 */
export function snapshotEtag(snapshot, limit) {
  const status = snapshot?.status ?? {}
  const branches = Array.isArray(snapshot?.branches) ? snapshot.branches : []
  const files = Array.isArray(status.files) ? status.files : []
  const worktrees = Array.isArray(snapshot?.worktrees) ? snapshot.worktrees : []
  const material = [
    `limit=${limit}`,
    `repo=${snapshot?.isGitRepo === false ? 'no' : 'yes'}`,
    `head=${status.headOid ?? ''}`,
    `branch=${status.headBranch ?? ''}`,
    `upstream=${status.upstream ?? ''}`,
    `ab=${status.ahead ?? 0}/${status.behind ?? 0}`,
    `sut=${status.staged ?? 0}/${status.unstaged ?? 0}/${status.untracked ?? 0}/${status.unmerged ?? 0}`,
    `files=${files.map((file) => `${file.path}\u0000${file.origPath ?? ''}\u0000${file.xy}`).join('\u0001')}`,
    `branches=${branches.join('\u0001')}`,
    `worktrees=${worktrees
      .map((entry) => `${entry.path}\u0000${entry.head}\u0000${entry.branch ?? ''}\u0000${entry.dirty === true ? 1 : 0}\u0000${entry.ahead ?? 0}/${entry.behind ?? 0}\u0000${entry.locked ? 1 : 0}\u0000${entry.prunable ? 1 : 0}`)
      .join('\u0001')}`,
  ].join('\u0002')
  return `"${createHash('sha1').update(material).digest('hex').slice(0, 32)}"`
}

async function fetchWorktrees(deps) {
  const stdout = await fetchWorktreesPorcelain(deps)
  return stdout === null ? [] : parseWorktreeList(stdout)
}

/**
 * Retrieve a complete Git snapshot of current repository.
 *
 * Concurrent calls for the same `(cwd, limit)` share one in-flight build, and
 * an unchanged `.git` fingerprint reuses the previous log/branch queries.
 *
 * @param {string} cwd - Directory to inspect
 * @param {number} [limit=60] - Max commits to load
 * @param {object} [options] - `{ enableCache?, cacheTtlMs?, signal?, runGit?, now?, stat?, readFile? }`
 * @returns {Promise<object>} Complete Git snapshot
 */
export async function getGitSnapshot(cwd, limit = 60, options = {}) {
  const probeWorktrees = options.probeWorktrees !== false
  const resolvedCwd = resolve(cwd)
  const key = `${resolvedCwd}\u0000${limit}\u0000${probeWorktrees ? '1' : '0'}`
  const inFlight = inFlightSnapshots.get(key)
  if (inFlight !== undefined) return inFlight
  const task = buildGitSnapshot(cwd, limit, options).finally(() => {
    inFlightSnapshots.delete(key)
  })
  inFlightSnapshots.set(key, task)
  return task
}

async function buildGitSnapshot(cwd, limit, options) {
  const git = typeof options.runGit === 'function' ? options.runGit : runGit
  const now = typeof options.now === 'function' ? options.now : Date.now
  const statFn = typeof options.stat === 'function' ? options.stat : stat
  const enableCache = options.enableCache !== false
  const cacheTtlMs = Number.isFinite(options.cacheTtlMs) ? Math.max(0, options.cacheTtlMs) : DEFAULT_CACHE_TTL_MS
  const runOptions = options.signal ? { signal: options.signal } : undefined
  const notRepo = () => ({
    ok: true,
    isGitRepo: false,
    cwd,
    error: 'Not a git repository (or git is not installed)',
    generatedAt: new Date(now()).toISOString(),
    worktrees: [],
  })

  let repoRoot
  let gitDir
  try {
    ;({ repoRoot, gitDir } = await resolveRepoContext(cwd, { runGit: git, signal: options.signal }))
  } catch {
    return notRepo()
  }

  const commonDir = await resolveCommonDir(gitDir, options)
  const resolvedCwd = resolve(cwd)
  const probeWorktrees = options.probeWorktrees !== false
  const fetchWorktreeList = () => (probeWorktrees ? fetchWorktrees({ git, runOptions, commonDir, repoRoot, statFn }) : Promise.resolve([]))

  const cacheKey = `${resolvedCwd}\u0000${repoRoot}\u0000${gitDir}\u0000${limit}\u0000${probeWorktrees ? '1' : '0'}`
  const fingerprint = enableCache
    ? await computeRepoFingerprint(repoRoot, gitDir, options).catch(() => null)
    : null
  const cached = enableCache ? snapshotCache.get(cacheKey) : undefined
  const sameFingerprint =
    cached !== undefined &&
    fingerprint !== null &&
    cached.fingerprint === fingerprint &&
    cached.repoRoot === repoRoot &&
    cached.gitDir === gitDir &&
    cached.probeWorktrees === probeWorktrees

  // Within the reuse window an unchanged `.git` means no subprocess at all.
  // A TTL of 0 disables this fast path so status is re-checked every time.
  if (sameFingerprint && cacheTtlMs > 0 && now() - cached.at <= cacheTtlMs) {
    return cached.snapshot
  }

  const fetchStatus = async () => {
    try {
      const { stdout } = await git(['status', '--porcelain=v2', '--branch'], repoRoot, 3000, runOptions)
      return parseGitStatus(stdout)
    } catch {
      return emptyStatus()
    }
  }

  let status
  let rawCommits
  let branches
  let worktrees
  if (sameFingerprint) {
    // The refs did not move; only untracked/working-tree changes can differ.
    // Re-check status alone and reuse log/branch unless it actually changed.
    status = await fetchStatus()
    if (statusDigest(status) === cached.statusDigest) {
      cached.at = now()
      return cached.snapshot
    }
    ;[rawCommits, branches, worktrees] = await Promise.all([
      fetchCommitLog(git, repoRoot, limit, runOptions),
      fetchLocalBranches(git, repoRoot, runOptions),
      fetchWorktreeList(),
    ])
  } else {
    ;[status, rawCommits, branches, worktrees] = await Promise.all([
      fetchStatus(),
      fetchCommitLog(git, repoRoot, limit, runOptions),
      fetchLocalBranches(git, repoRoot, runOptions),
      fetchWorktreeList(),
    ])
  }
  if (worktrees.length > 0) {
    await enrichWorktrees(worktrees, { git, runOptions, repoRoot, baseBranch: status.headBranch })
  }

  if (options.signal?.aborted) {
    const error = new Error('git snapshot aborted')
    error.name = 'AbortError'
    throw error
  }

  const snapshot = {
    ok: true,
    isGitRepo: true,
    cwd,
    repoRoot,
    generatedAt: new Date(now()).toISOString(),
    status,
    branches,
    worktrees,
    graph: layoutGitGraph(rawCommits, status),
  }

  if (enableCache && fingerprint !== null) {
    if (!snapshotCache.has(cacheKey) && snapshotCache.size >= MAX_CACHE_ENTRIES) {
      snapshotCache.delete(snapshotCache.keys().next().value)
    }
    snapshotCache.set(cacheKey, {
      repoRoot,
      gitDir,
      probeWorktrees,
      fingerprint,
      at: now(),
      statusDigest: statusDigest(status),
      snapshot,
    })
  }
  return snapshot
}

/**
 * Retrieve detailed metadata and file diff for a single commit.
 *
 * @param {string} cwd - Working directory
 * @param {string} hash - Commit hash
 * @param {{ signal?: AbortSignal, runGit?: Function }} [options]
 * @returns {Promise<object>} Commit details
 */
export async function getCommitDetails(cwd, hash, options = {}) {
  if (!hash || typeof hash !== 'string' || !/^[0-9a-fA-F]{4,40}$/.test(hash)) {
    throw new Error('Invalid commit hash format')
  }

  const git = typeof options.runGit === 'function' ? options.runGit : runGit
  const runOptions = options.signal ? { signal: options.signal } : undefined

  let repoRoot = cwd
  try {
    ;({ repoRoot } = await resolveRepoContext(cwd, { runGit: git, signal: options.signal }))
  } catch {
    /* fallback to cwd */
  }

  // 1. Commit metadata & body
  const { commitHash, shortHash, author, email, date, subject, body, parents } =
    await fetchCommitMetadata(git, repoRoot, hash, runOptions)

  // 2. Changed files & numstat
  const { files, totalInsertions, totalDeletions } = await fetchCommitDiffFiles(git, repoRoot, hash, runOptions)

  return {
    ok: true,
    hash: commitHash,
    shortHash,
    author,
    email,
    date,
    relativeTime: formatRelativeTime(date),
    subject,
    body,
    parents,
    files: files.slice(0, 100),
    stats: {
      filesChanged: files.length,
      insertions: totalInsertions,
      deletions: totalDeletions,
    },
  }
}
