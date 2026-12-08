/**
 * Zero-import Git repository inspection & DAG layout engine for DSH.
 *
 * Runs native `git` commands via `node:child_process` and builds a structured,
 * topological commit graph with swimlane assignments and Bezier curves.
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Default reuse window for an unchanged `.git` fingerprint (ms). */
const DEFAULT_CACHE_TTL_MS = 1500
/** Upper bound on cached snapshot variants (cwd × limit). */
const MAX_CACHE_ENTRIES = 64

/** Palette for distinct branch swimlanes in the graph */
export const LANE_PALETTE = [
  '#38bdf8', // Cyan / Sky
  '#818cf8', // Indigo
  '#34d399', // Emerald
  '#fbbf24', // Amber
  '#f472b6', // Rose
  '#a78bfa', // Violet / Purple
  '#fb923c', // Orange
  '#2dd4bf', // Teal
]

const RECORD_SEP = '\x1f' // Unit separator for git log format fields
const ROW_HEIGHT = 38
const LANE_WIDTH = 18
const LEFT_OFFSET = 18

/**
 * Execute a git command safely in target directory with timeout.
 * @param {string[]} args
 * @param {string} cwd
 * @param {number} [timeoutMs=5000]
 * @param {{ signal?: AbortSignal }} [options] - optional cooperative cancellation.
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
export async function runGit(args, cwd, timeoutMs = 5000, options = {}) {
  try {
    return await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      signal: options?.signal,
      env: {
        ...process.env,
        LC_ALL: 'C',
        GIT_OPTIONAL_LOCKS: '0',
      },
    })
  } catch (error) {
    if (error && typeof error === 'object') {
      const err = new Error(error.stderr || error.message || 'git command failed')
      err.code = error.code
      err.stdout = error.stdout || ''
      err.stderr = error.stderr || ''
      err.aborted = error.name === 'AbortError' || error.code === 'ABORT_ERR'
      throw err
    }
    throw error
  }
}

/**
 * Resolve the repository top-level and git directory in one subprocess.
 *
 * `git rev-parse --show-toplevel --git-dir` prints both values on separate
 * lines, replacing two serial probes with one.
 * @param {string} cwd
 * @param {{ runGit?: Function, signal?: AbortSignal }} [options]
 * @returns {Promise<{ repoRoot: string, gitDir: string }>}
 */
export async function resolveRepoContext(cwd, options = {}) {
  const git = typeof options.runGit === 'function' ? options.runGit : runGit
  const { stdout } = await git(
    ['rev-parse', '--show-toplevel', '--git-dir'],
    cwd,
    2000,
    options.signal ? { signal: options.signal } : undefined,
  )
  const lines = String(stdout).trim().split('\n')
  const repoRoot = lines[0]?.trim() || cwd
  const rawGitDir = lines[1]?.trim() || '.git'
  const gitDir = isAbsolute(rawGitDir) ? rawGitDir : resolve(repoRoot, rawGitDir)
  return { repoRoot, gitDir }
}

/**
 * Resolve the common git directory shared by every linked worktree.
 *
 * A linked worktree's own git dir is `<common>/worktrees/<name>`, which carries
 * a `commondir` file pointing back at the main `.git`. Returns `gitDir` itself
 * for a normal repository, or when `commondir` is unreadable.
 * @param {string} gitDir
 * @param {{ readFile?: Function }} [options]
 * @returns {Promise<string>}
 */
export async function resolveCommonDir(gitDir, options = {}) {
  const readFn = typeof options.readFile === 'function' ? options.readFile : readFile
  try {
    const relative = String(await readFn(join(gitDir, 'commondir'), 'utf8')).trim()
    if (relative.length === 0) return gitDir
    return isAbsolute(relative) ? relative : resolve(gitDir, relative)
  } catch {
    return gitDir
  }
}

/**
 * Parse `git worktree list --porcelain` into bounded descriptors.
 *
 * The first block is the main working tree. `branch` is the short branch name
 * (null when detached), `locked`/`prunable` are `false` or the recorded reason,
 * and `agentTeam` carries the run/item badge for `agentteam/*` branches.
 * @param {string} raw
 * @returns {Array<object>}
 */
export function parseWorktreeList(raw) {
  const entries = []
  let current = null
  const flush = () => {
    if (current === null) return
    const branchRef = current.branchRef ?? null
    const branch = branchRef !== null && branchRef.startsWith('refs/heads/') ? branchRef.slice('refs/heads/'.length) : null
    entries.push({
      path: current.path,
      head: current.head ?? '',
      branch,
      detached: current.detached === true || (branchRef === null && current.bare !== true),
      bare: current.bare === true,
      locked: current.locked ?? false,
      prunable: current.prunable ?? false,
      isMain: entries.length === 0,
      agentTeam: agentTeamBadgeFor(branch),
    })
    current = null
  }
  for (const line of String(raw ?? '').split('\n')) {
    if (line.trim().length === 0) {
      flush()
      continue
    }
    const space = line.indexOf(' ')
    const key = space === -1 ? line : line.slice(0, space)
    const value = space === -1 ? '' : line.slice(space + 1)
    if (key === 'worktree') {
      flush()
      current = { path: value.trim() }
    } else if (current === null) {
      continue
    } else if (key === 'HEAD') {
      current.head = value.trim()
    } else if (key === 'branch') {
      current.branchRef = value.trim()
    } else if (key === 'detached') {
      current.detached = true
    } else if (key === 'bare') {
      current.bare = true
    } else if (key === 'locked') {
      current.locked = value.trim() || true
    } else if (key === 'prunable') {
      current.prunable = value.trim() || true
    }
  }
  flush()
  return entries
}

/**
 * Map an `agentteam` branch to the run/item it belongs to.
 *
 * `agentteam-wt/<runId>/<itemId>` is a worker worktree, `agentteam/<runId>` is
 * the run branch. Anything else yields null.
 * @param {string|null} branch
 * @returns {{ kind: 'worker'|'run', run: string, item: string|null }|null}
 */
export function agentTeamBadgeFor(branch) {
  if (typeof branch !== 'string' || branch.length === 0) return null
  if (branch.startsWith('agentteam-wt/')) {
    const rest = branch.slice('agentteam-wt/'.length)
    const slash = rest.indexOf('/')
    if (slash <= 0 || slash === rest.length - 1) return null
    return { kind: 'worker', run: rest.slice(0, slash), item: rest.slice(slash + 1) }
  }
  if (branch.startsWith('agentteam/')) {
    const run = branch.slice('agentteam/'.length)
    return run.length > 0 ? { kind: 'run', run, item: null } : null
  }
  return null
}

/**
 * Check if target directory is inside a git repository.
 * @param {string} cwd
 * @returns {Promise<boolean>}
 */
export async function isGitRepository(cwd) {
  try {
    await resolveRepoContext(cwd)
    return true
  } catch {
    return false
  }
}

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

const snapshotCache = new Map()
const inFlightSnapshots = new Map()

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

/** @returns an empty status object used when `git status` fails. */
function emptyStatus() {
  return {
    headOid: '',
    headBranch: 'unknown',
    isDetached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    unmerged: 0,
    totalChanged: 0,
    isDirty: false,
    files: [],
  }
}

/**
 * Parse porcelain v2 git status into structured status metadata.
 * @param {string} rawStatus
 * @returns {object}
 */
export function parseGitStatus(rawStatus) {
  let headOid = ''
  let headBranch = ''
  let upstream = null
  let ahead = 0
  let behind = 0
  let staged = 0
  let unstaged = 0
  let untracked = 0
  let unmerged = 0
  const files = []

  const lines = String(rawStatus ?? '').split(/\r?\n/)
  for (const line of lines) {
    if (!line) continue
    if (line.startsWith('# branch.oid ')) {
      headOid = line.slice(13).trim()
    } else if (line.startsWith('# branch.head ')) {
      headBranch = line.slice(14).trim()
    } else if (line.startsWith('# branch.upstream ')) {
      upstream = line.slice(18).trim()
    } else if (line.startsWith('# branch.ab ')) {
      const match = line.match(/\+(\d+)\s+-(\d+)/)
      if (match) {
        ahead = parseInt(match[1], 10)
        behind = parseInt(match[2], 10)
      }
    } else if (line.startsWith('1 ')) {
      // Ordinary changed entry:
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const parts = line.split(' ')
      if (parts.length < 9) continue
      const xy = parts[1] || '..'
      const path = parts.slice(8).join(' ')
      const stagedChar = xy[0]
      const unstagedChar = xy[1]

      const isStaged = stagedChar !== '.' && stagedChar !== '?'
      const isUnstaged = unstagedChar !== '.' && unstagedChar !== '?'

      if (isStaged) staged++
      if (isUnstaged) unstaged++

      files.push({
        path,
        xy,
        staged: isStaged,
        unstaged: isUnstaged,
        status: translateStatus(xy),
      })
    } else if (line.startsWith('2 ')) {
      // Renamed or copied entry:
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path><sep><origPath>
      const parts = line.split(' ')
      if (parts.length < 10) continue
      const xy = parts[1] || '..'
      const rawPaths = parts.slice(9).join(' ')
      const tabIdx = rawPaths.indexOf('\t')
      const path = tabIdx === -1 ? rawPaths : rawPaths.slice(0, tabIdx)
      const origPath = tabIdx === -1 ? undefined : rawPaths.slice(tabIdx + 1)
      const stagedChar = xy[0]
      const unstagedChar = xy[1]

      const isStaged = stagedChar !== '.' && stagedChar !== '?'
      const isUnstaged = unstagedChar !== '.' && unstagedChar !== '?'

      if (isStaged) staged++
      if (isUnstaged) unstaged++

      const entry = {
        path,
        xy,
        staged: isStaged,
        unstaged: isUnstaged,
        status: translateStatus(xy),
      }
      if (origPath !== undefined) entry.origPath = origPath
      files.push(entry)
    } else if (line.startsWith('u ')) {
      // Unmerged entry:
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parts = line.split(' ')
      if (parts.length < 11) continue
      const xy = parts[1] || 'UU'
      const path = parts.slice(10).join(' ')
      unmerged++
      files.push({
        path,
        xy,
        staged: false,
        unstaged: true,
        unmerged: true,
        conflict: true,
        status: 'unmerged',
      })
    } else if (line.startsWith('? ')) {
      untracked++
      const path = line.slice(2)
      files.push({
        path,
        xy: '??',
        staged: false,
        unstaged: true,
        status: 'untracked',
      })
    }
  }

  const isDetached = headBranch === '(detached)'
  const totalChanged = staged + unstaged + untracked + unmerged

  return {
    headOid,
    headBranch: isDetached ? `DETACHED (${headOid.slice(0, 7)})` : headBranch,
    isDetached,
    upstream,
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
    unmerged,
    totalChanged,
    isDirty: totalChanged > 0,
    files: files.slice(0, 50), // Cap files list to 50 items for bounded payload
  }
}

function translateStatus(xy) {
  if (xy === '??') return 'untracked'
  const s = xy[0] !== '.' ? xy[0] : xy[1]
  switch (s) {
    case 'M': return 'modified'
    case 'A': return 'added'
    case 'D': return 'deleted'
    case 'R': return 'renamed'
    case 'C': return 'copied'
    case 'U': return 'unmerged'
    default: return 'changed'
  }
}

const DEFAULT_REMOTE_NAMES = new Set(['origin'])

function normalizeRemoteSet(remotes) {
  if (remotes === undefined || remotes === null) return DEFAULT_REMOTE_NAMES
  const out = new Set()
  for (const name of remotes) {
    if (typeof name === 'string') {
      const trimmed = name.trim().replace(/\/+$/, '')
      if (trimmed.length > 0) out.add(trimmed)
    }
  }
  return out
}

function stripRefPrefix(value, prefix) {
  return value.startsWith(prefix) ? value.slice(prefix.length) : value
}

/**
 * Parse refs decoration string (from %D, supporting both `--decorate=full` and short form)
 * into typed ref badges.
 *
 * Full ref prefixes (`refs/heads/`, `refs/remotes/`, `refs/tags/`) classify unambiguously
 * even for local slash branches (`feat/foo`, `agentteam/run-1`) and custom remote names.
 * Short ref decorations classify `<remote>/*` against `options.remotes` (default `['origin']`)
 * rather than treating every `/` as a remote ref.
 *
 * @param {string} rawRefs
 * @param {{ remotes?: Iterable<string> }} [options]
 * @returns {Array<{ type: 'head'|'branch'|'remote'|'tag', name: string }>}
 */
export function parseRefs(rawRefs, options = {}) {
  if (!rawRefs || !rawRefs.trim()) return []
  const remoteNames = normalizeRemoteSet(options?.remotes)
  const items = rawRefs.split(',').map((r) => r.trim()).filter(Boolean)
  const results = []

  for (const item of items) {
    if (item.startsWith('HEAD -> ')) {
      results.push({ type: 'head', name: stripRefPrefix(item.slice(8), 'refs/heads/') })
    } else if (item === 'HEAD') {
      results.push({ type: 'head', name: 'HEAD' })
    } else if (item.startsWith('tag: ')) {
      results.push({ type: 'tag', name: stripRefPrefix(item.slice(5), 'refs/tags/') })
    } else if (item.startsWith('refs/tags/')) {
      results.push({ type: 'tag', name: item.slice('refs/tags/'.length) })
    } else if (item.startsWith('refs/remotes/')) {
      const name = item.slice('refs/remotes/'.length)
      if (!name.endsWith('/HEAD') && !name.includes('/HEAD -> ')) {
        results.push({ type: 'remote', name })
      }
    } else if (item.startsWith('refs/heads/')) {
      results.push({ type: 'branch', name: item.slice('refs/heads/'.length) })
    } else if (item === 'refs/stash') {
      continue
    } else {
      const slashIdx = item.indexOf('/')
      const maybeRemote = slashIdx > 0 ? item.slice(0, slashIdx) : ''
      if (maybeRemote && remoteNames.has(maybeRemote)) {
        if (!item.endsWith('/HEAD') && !item.includes('/HEAD -> ')) {
          results.push({ type: 'remote', name: item })
        }
      } else {
        results.push({ type: 'branch', name: item })
      }
    }
  }
  return results
}

/**
 * Format timestamp into human-readable relative time (e.g. "5m ago").
 * @param {string} isoString
 * @param {number} [nowMs=Date.now()]
 * @returns {string}
 */
export function formatRelativeTime(isoString, nowMs = Date.now()) {
  const diffSec = Math.floor((nowMs - new Date(isoString).getTime()) / 1000)
  if (Number.isNaN(diffSec) || diffSec < 0) return 'just now'
  if (diffSec < 60) return `${diffSec}s ago`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHours = Math.floor(diffMin / 60)
  if (diffHours < 24) return `${diffHours}h ago`
  const diffDays = Math.floor(diffHours / 24)
  if (diffDays < 30) return `${diffDays}d ago`
  const diffMonths = Math.floor(diffDays / 30)
  if (diffMonths < 12) return `${diffMonths}mo ago`
  return `${Math.floor(diffDays / 365)}y ago`
}

/**
 * Topologically layout raw commits into swimlane DAG coordinates.
 *
 * @param {Array<{ hash: string, shortHash: string, parents: string[], author: string, email: string, date: string, subject: string, rawRefs: string }>} rawCommits
 * @param {object} status
 * @returns {{ nodes: any[], connections: any[], maxLane: number, totalHeight: number }}
 */
export function layoutGitGraph(rawCommits, status) {
  const commitMap = new Map()
  const childrenMap = new Map()

  for (const c of rawCommits) {
    commitMap.set(c.hash, c)
    for (const p of c.parents) {
      if (!childrenMap.has(p)) childrenMap.set(p, [])
      childrenMap.get(p).push(c.hash)
    }
  }

  // Active lanes tracker: index is column slot, value is expected next parent hash
  const activeLanes = []
  const nodes = []
  const connections = []
  let maxLane = 0

  let rowIndex = 0

  // 1. If repository is dirty, prepend a Working Changes virtual node at rowIndex 0
  if (status && status.isDirty) {
    const workingLane = 0
    const workingX = LEFT_OFFSET + workingLane * LANE_WIDTH
    const workingY = Math.round(ROW_HEIGHT * (rowIndex + 0.5))
    maxLane = Math.max(maxLane, workingLane)

    nodes.push({
      hash: 'working-tree',
      shortHash: 'changes',
      isWorkingTree: true,
      parents: status.headOid ? [status.headOid] : [],
      author: 'Working Directory',
      email: '',
      date: new Date().toISOString(),
      relativeTime: 'now',
      subject: `Uncommitted Changes (${status.staged} staged, ${status.unstaged} unstaged, ${status.untracked} untracked${status.unmerged ? `, ${status.unmerged} unmerged` : ''})`,
      refs: [{ type: 'head', name: status.headBranch || 'working tree' }],
      isHead: false,
      isMerge: false,
      lane: workingLane,
      color: '#f59e0b', // Amber/Yellow
      x: workingX,
      y: workingY,
    })

    // Reserve lane 0 for head connection
    activeLanes[0] = status.headOid
    rowIndex++
  }

  // 2. Layout regular commits
  for (const c of rawCommits) {
    // Find if this commit was expected in any active lane
    let assignedLane = activeLanes.indexOf(c.hash)

    if (assignedLane === -1) {
      // Find the first free slot
      const freeIdx = activeLanes.indexOf(null)
      if (freeIdx !== -1) {
        assignedLane = freeIdx
      } else {
        assignedLane = activeLanes.length
      }
    }

    maxLane = Math.max(maxLane, assignedLane)

    // Clear all occurrences of current commit from active lanes
    for (let i = 0; i < activeLanes.length; i++) {
      if (activeLanes[i] === c.hash) activeLanes[i] = null
    }

    const isHead = c.hash === status?.headOid
    const isMerge = c.parents.length > 1
    const refs = parseRefs(c.rawRefs)
    const color = LANE_PALETTE[assignedLane % LANE_PALETTE.length]
    const x = LEFT_OFFSET + assignedLane * LANE_WIDTH
    const y = Math.round(ROW_HEIGHT * (rowIndex + 0.5))

    nodes.push({
      hash: c.hash,
      shortHash: c.shortHash,
      isWorkingTree: false,
      parents: c.parents,
      author: c.author,
      email: c.email,
      date: c.date,
      relativeTime: formatRelativeTime(c.date),
      subject: c.subject,
      refs,
      isHead,
      isMerge,
      lane: assignedLane,
      color,
      x,
      y,
    })

    // Update active lanes for parents
    for (let pIdx = 0; pIdx < c.parents.length; pIdx++) {
      const parentHash = c.parents[pIdx]
      // Avoid duplicate lanes for the same parent commit
      if (activeLanes.includes(parentHash)) continue

      if (pIdx === 0 && (activeLanes[assignedLane] === null || activeLanes[assignedLane] === undefined)) {
        // Primary parent continues straight down the same lane
        activeLanes[assignedLane] = parentHash
      } else {
        // Fork/Merge parent takes the first available free lane
        const nextFree = activeLanes.indexOf(null)
        if (nextFree !== -1) {
          activeLanes[nextFree] = parentHash
          maxLane = Math.max(maxLane, nextFree)
        } else {
          activeLanes.push(parentHash)
          maxLane = Math.max(maxLane, activeLanes.length - 1)
        }
      }
    }

    // Compress trailing empty lanes
    while (activeLanes.length > 0 && activeLanes[activeLanes.length - 1] === null) {
      activeLanes.pop()
    }

    rowIndex++
  }

  // 3. Generate clean, tight connection curves between child node and parent node
  const nodeLookup = new Map()
  for (const n of nodes) nodeLookup.set(n.hash, n)

  for (const n of nodes) {
    for (const pHash of n.parents) {
      const parentNode = nodeLookup.get(pHash)
      if (parentNode) {
        const x1 = n.x
        const y1 = n.y
        const x2 = parentNode.x
        const y2 = parentNode.y

        let path = ''
        if (x1 === x2) {
          // Direct straight vertical track
          path = `M ${x1} ${y1} L ${x2} ${y2}`
        } else if (y2 <= y1 + ROW_HEIGHT) {
          // Direct smooth transition over single row
          const cy = (y1 + y2) / 2
          path = `M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${y2}`
        } else {
          // Smooth 1-row lane change transition, then clean vertical line down to target
          const midY = y1 + ROW_HEIGHT
          const cy = y1 + ROW_HEIGHT * 0.5
          path = `M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${midY} L ${x2} ${y2}`
        }

        connections.push({
          fromHash: n.hash,
          toHash: pHash,
          color: n.color,
          path,
          isMerge: n.isMerge && n.parents.indexOf(pHash) > 0,
        })
      }
    }
  }

  return {
    nodes,
    connections,
    maxLane,
    totalWidth: LEFT_OFFSET * 2 + (maxLane + 1) * LANE_WIDTH,
    totalHeight: ROW_HEIGHT * (rowIndex + 1),
  }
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

/** Worktrees enriched with a live status probe (beyond this, list-only). */
const WORKTREE_ENRICH_LIMIT = 6

/**
 * One `git worktree list --porcelain` costs nothing in a repository without
 * linked worktrees: the `.git/worktrees` registry is statted first (zero
 * subprocesses), and the probe returns [] when it is absent.
 *
 * @param {object} deps - `{ git, runOptions, commonDir, repoRoot, statFn }`
 * @returns {Promise<Array<object>>}
 */
async function fetchWorktrees({ git, runOptions, commonDir, repoRoot, statFn }) {
  try {
    const info = await statFn(join(commonDir, 'worktrees'))
    if (typeof info?.isDirectory === 'function' && !info.isDirectory()) return []
  } catch {
    return []
  }
  try {
    const { stdout } = await git(['worktree', 'list', '--porcelain'], repoRoot, 3000, runOptions)
    return parseWorktreeList(stdout)
  } catch {
    return []
  }
}

/**
 * Add dirty/ahead/behind to the first `WORKTREE_ENRICH_LIMIT` worktrees. A
 * pruned or bare entry has no working tree to probe.
 * @param {Array<object>} worktrees - parsed entries, mutated in place
 * @param {object} deps - `{ git, runOptions, repoRoot, baseBranch }`
 */
async function enrichWorktrees(worktrees, { git, runOptions, repoRoot, baseBranch }) {
  const base = typeof baseBranch === 'string' && baseBranch.length > 0 && !baseBranch.startsWith('DETACHED') ? baseBranch : 'main'
  const targets = worktrees.filter((entry) => entry.prunable === false && entry.bare !== true && entry.path.length > 0).slice(0, WORKTREE_ENRICH_LIMIT)
  await Promise.all(
    targets.map(async (entry) => {
      const probeStatus = async () => {
        try {
          const { stdout } = await git(['status', '--porcelain'], entry.path, 1500, runOptions)
          entry.dirty = String(stdout).trim().length > 0
        } catch {
          entry.dirty = null
        }
      }
      const probeAheadBehind = async () => {
        if (entry.detached === true || entry.head.length === 0) return
        try {
          const { stdout } = await git(['rev-list', '--left-right', '--count', `${base}...${entry.head}`], repoRoot, 1500, runOptions)
          const [behind, ahead] = String(stdout).trim().split(/\s+/).map((value) => parseInt(value, 10))
          entry.ahead = Number.isInteger(ahead) ? ahead : 0
          entry.behind = Number.isInteger(behind) ? behind : 0
        } catch {
          /* no base branch (or shallow clone): leave the counters absent */
        }
      }
      await Promise.all([probeStatus(), probeAheadBehind()])
    }),
  )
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
  const fetchLog = async () => {
    const format = `%H${RECORD_SEP}%h${RECORD_SEP}%P${RECORD_SEP}%an${RECORD_SEP}%ae${RECORD_SEP}%aI${RECORD_SEP}%s${RECORD_SEP}%D`
    try {
      const { stdout } = await git(
        ['log', `-${limit}`, '--all', '--decorate=full', '--date=iso-strict', `--format=${format}`],
        repoRoot,
        4000,
        runOptions,
      )
      const commits = []
      for (const line of String(stdout).trim().split('\n')) {
        if (!line) continue
        const fields = line.split(RECORD_SEP)
        if (fields.length >= 7) {
          commits.push({
            hash: fields[0],
            shortHash: fields[1],
            parents: fields[2] ? fields[2].split(' ').filter(Boolean) : [],
            author: fields[3],
            email: fields[4],
            date: fields[5],
            subject: fields[6],
            rawRefs: fields[7] || '',
          })
        }
      }
      return commits
    } catch {
      return []
    }
  }
  const fetchBranches = async () => {
    try {
      const { stdout } = await git(['branch', '--list', '--no-color'], repoRoot, 2000, runOptions)
      return String(stdout)
        .split('\n')
        .map((b) => b.replace(/^\*?\s+/, '').trim())
        .filter((b) => b && !b.startsWith('('))
    } catch {
      return []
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
    ;[rawCommits, branches, worktrees] = await Promise.all([fetchLog(), fetchBranches(), fetchWorktreeList()])
  } else {
    ;[status, rawCommits, branches, worktrees] = await Promise.all([fetchStatus(), fetchLog(), fetchBranches(), fetchWorktreeList()])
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
  const format = `%H${RECORD_SEP}%h${RECORD_SEP}%an${RECORD_SEP}%ae${RECORD_SEP}%aI${RECORD_SEP}%s${RECORD_SEP}%b${RECORD_SEP}%P`
  const { stdout: metaRaw } = await git(
    ['log', '-1', '--date=iso-strict', `--format=${format}`, hash],
    repoRoot,
    3000,
    runOptions,
  )

  const metaParts = metaRaw.trim().split(RECORD_SEP)
  if (metaParts.length < 6) {
    throw new Error(`Commit ${hash} not found`)
  }

  const commitHash = metaParts[0]
  const shortHash = metaParts[1]
  const author = metaParts[2]
  const email = metaParts[3]
  const date = metaParts[4]
  const subject = metaParts[5]
  const body = metaParts[6] ? metaParts[6].trim() : ''
  const parents = metaParts[7] ? metaParts[7].split(' ').filter(Boolean) : []

  // 2. Name-status of changed files
  const fileStatusMap = new Map()
  try {
    const { stdout: nameStatusOut } = await git(
      ['show', '-m', '--name-status', '--format=', hash],
      repoRoot,
      3000,
      runOptions,
    )
    for (const line of nameStatusOut.split('\n')) {
      if (!line.trim()) continue
      const parts = line.split('\t')
      const code = parts[0]?.trim() || 'M'
      const filePath = parts[parts.length - 1]?.trim()
      if (filePath) {
        fileStatusMap.set(filePath, code)
      }
    }
  } catch {
    /* name-status best-effort */
  }

  // 3. Numstat of changed files
  const files = []
  let totalInsertions = 0
  let totalDeletions = 0

  try {
    const { stdout: numstatOut } = await git(
      ['show', '-m', '--numstat', '--format=', hash],
      repoRoot,
      3000,
      runOptions,
    )
    for (const line of numstatOut.split('\n')) {
      if (!line.trim()) continue
      const parts = line.split('\t')
      if (parts.length >= 3) {
        const ins = parts[0] === '-' ? 0 : parseInt(parts[0], 10) || 0
        const del = parts[1] === '-' ? 0 : parseInt(parts[1], 10) || 0
        const filePath = parts.slice(2).join('\t').trim()
        totalInsertions += ins
        totalDeletions += del

        files.push({
          path: filePath,
          status: fileStatusMap.get(filePath) || 'M',
          insertions: ins,
          deletions: del,
        })
      }
    }
  } catch {
    /* numstat best-effort */
  }

  // If numstat was empty (e.g. empty commit or file rename only), fallback to fileStatusMap
  if (files.length === 0 && fileStatusMap.size > 0) {
    for (const [filePath, status] of fileStatusMap.entries()) {
      files.push({
        path: filePath,
        status,
        insertions: 0,
        deletions: 0,
      })
    }
  }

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

