/**
 * Pure parsers for porcelain git status, worktree lists, ref decorations,
 * `agentteam` branch badges, and relative timestamps.
 */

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

/** @returns an empty status object used when `git status` fails. */
export function emptyStatus() {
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
