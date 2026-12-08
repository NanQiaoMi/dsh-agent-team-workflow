/**
 * Authenticated HTTP route for Git Graph snapshot.
 *
 * Registered inside DSH Connection's Fetch fence:
 * `ctx.connection.fetch.register({ path, methods: ['GET'], requestBody: 'buffered', fetch })`
 */

import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  getGitSnapshot,
  getCommitDetails,
  parseWorktreeList,
  runGit,
  snapshotEtag,
} from './git-engine.js'

export const GIT_GRAPH_SNAPSHOT_PATH = '/api/git-graph.snapshot'

function jsonResponse(status, payload, extraHeaders = {}) {
  return Response.json(payload, {
    status,
    headers: {
      'cache-control': 'no-store',
      'content-type': 'application/json',
      ...extraHeaders,
    },
  })
}

/** @returns whether an `If-None-Match` header matches the current strong ETag. */
function etagMatches(header, etag) {
  if (typeof header !== 'string' || header.length === 0) return false
  return header
    .split(',')
    .map((entry) => entry.trim().replace(/^W\//, ''))
    .some((entry) => entry === etag)
}

/**
 * Check whether `targetPath` is equal to or strictly inside `rootPath`,
 * using path-segment semantics (never naive string prefix checks).
 * Both arguments should already be canonicalized absolute paths.
 *
 * @param {string} targetPath
 * @param {string} rootPath
 * @returns {boolean}
 */
export function isPathWithin(targetPath, rootPath) {
  const rel = relative(rootPath, targetPath)
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../')
}

function isUsableWorkspaceRoot(candidate) {
  if (typeof candidate !== 'string') return false
  const trimmed = candidate.trim()
  if (trimmed.length === 0 || trimmed.includes('\0')) return false
  const resolved = resolve(trimmed)
  // Never treat filesystem root or a macOS .app bundle as a workspace boundary.
  if (dirname(resolved) === resolved) return false
  if (trimmed.includes('.app')) return false
  return true
}

/**
 * Canonicalize a path via `realpath`, walking up to the nearest existing
 * ancestor when the leaf does not yet exist so symlinked ancestors and
 * symlink escapes are still resolved accurately.
 *
 * @param {string} targetPath
 * @returns {Promise<string>}
 */
async function canonicalizePath(targetPath) {
  const abs = resolve(targetPath)
  try {
    return await realpath(abs)
  } catch {
    const pending = []
    let current = abs
    while (true) {
      const parent = dirname(current)
      if (parent === current) return abs
      pending.unshift(basename(current))
      current = parent
      try {
        const base = await realpath(current)
        return join(base, ...pending)
      } catch {
        /* continue walking up */
      }
    }
  }
}

async function resolveWorkspaceRoots({ ctx, sessionId, config }) {
  const roots = []
  const addRoot = (candidate) => {
    if (isUsableWorkspaceRoot(candidate)) {
      const trimmed = candidate.trim()
      if (!roots.includes(trimmed)) roots.push(trimmed)
    }
  }

  if (typeof config?.workspaceRoot === 'string') {
    addRoot(config.workspaceRoot)
    if (roots.length > 0) return roots
  }

  if (sessionId && ctx?.agents?.get && ctx?.workingDirectory?.ensure) {
    const agent = ctx.agents.get(sessionId)
    if (agent) {
      try {
        addRoot(await ctx.workingDirectory.ensure(agent))
      } catch {
        /* fallback */
      }
    }
    if (roots.length > 0) return roots
  }

  if (ctx?.agents?.list && ctx?.workingDirectory?.ensure) {
    try {
      const list = ctx.agents.list()
      if (Array.isArray(list)) {
        for (const agent of list) {
          try {
            addRoot(await ctx.workingDirectory.ensure(agent))
          } catch {
            /* ignore individual agent failure */
          }
        }
      }
    } catch {
      /* ignore */
    }
    if (roots.length > 0) return roots
  }

  if (typeof ctx?.workingDirectory?.ensure === 'function') {
    try {
      addRoot(await ctx.workingDirectory.ensure())
    } catch {
      /* fallback */
    }
    if (roots.length > 0) return roots
  }

  addRoot(process.env.DSH_WORKSPACE_DIR || process.cwd())
  return roots
}

/**
 * Validate a client-supplied `?cwd=` against the configured workspace root(s),
 * their subdirectories, and registered git worktrees of those repositories.
 *
 * @param {string} requestedCwd
 * @param {string[]} workspaceRoots
 * @param {{ signal?: AbortSignal, runGit?: Function }} [options]
 * @returns {Promise<{ ok: true, cwd: string } | { ok: false, status: number, error: string }>}
 */
export async function validateRequestedCwd(requestedCwd, workspaceRoots, options = {}) {
  if (typeof requestedCwd !== 'string' || requestedCwd.includes('\0')) {
    return { ok: false, status: 400, error: 'Invalid cwd parameter' }
  }
  const trimmed = requestedCwd.trim()
  if (trimmed.length === 0) {
    return { ok: false, status: 400, error: 'Invalid cwd parameter' }
  }

  const canonicalRoots = []
  for (const root of workspaceRoots) {
    if (isUsableWorkspaceRoot(root)) {
      canonicalRoots.push(await canonicalizePath(root))
    }
  }
  if (canonicalRoots.length === 0) {
    return { ok: false, status: 403, error: 'No valid workspace boundary configured' }
  }

  const candidatePath = isAbsolute(trimmed) ? resolve(trimmed) : resolve(canonicalRoots[0], trimmed)
  const canonicalTarget = await canonicalizePath(candidatePath)

  // Fast path: requested directory is within an allowed workspace root (zero git subprocesses).
  for (const root of canonicalRoots) {
    if (isPathWithin(canonicalTarget, root)) {
      return { ok: true, cwd: canonicalTarget }
    }
  }

  // Slow path: allow registered git worktrees belonging to an allowed workspace repository.
  const git = typeof options.runGit === 'function' ? options.runGit : runGit
  const runOptions = options.signal ? { signal: options.signal } : undefined
  for (const root of canonicalRoots) {
    try {
      const { stdout } = await git(['worktree', 'list', '--porcelain'], root, 2000, runOptions)
      const worktrees = parseWorktreeList(stdout)
      for (const entry of worktrees) {
        if (!entry.path || entry.bare === true || entry.prunable !== false) continue
        const canonicalWt = await canonicalizePath(entry.path)
        if (isPathWithin(canonicalTarget, canonicalWt)) {
          return { ok: true, cwd: canonicalTarget }
        }
      }
    } catch {
      /* root is not a git repo or worktree list unavailable */
    }
  }

  return { ok: false, status: 403, error: 'Requested cwd is outside the workspace boundary' }
}

/**
 * Register the git-graph snapshot route.
 * @param {object} options - `{ connection, ctx, config }`
 * @returns {() => void} Disposer
 */
export function registerGitGraphRoute({ connection, ctx, config = {} }) {
  if (!connection?.fetch?.register) {
    return () => {}
  }

  return connection.fetch.register({
    path: GIT_GRAPH_SNAPSHOT_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      try {
        if (request.method !== 'GET') {
          return jsonResponse(405, { ok: false, error: 'Only GET is supported' })
        }

        const url = new URL(request.url, 'http://gitgraph.invalid')
        const sessionId = url.searchParams.get('session') ?? ''
        const customCwdRaw = url.searchParams.get('cwd')
        const limitRaw = url.searchParams.get('limit')
        const limit = limitRaw && /^\d+$/.test(limitRaw) ? Math.min(parseInt(limitRaw, 10), 100) : 50

        const workspaceRoots = await resolveWorkspaceRoots({ ctx, sessionId, config })
        let cwd = workspaceRoots[0] || process.env.DSH_WORKSPACE_DIR || process.cwd()

        if (customCwdRaw !== null && customCwdRaw.length > 0) {
          const check = await validateRequestedCwd(customCwdRaw, workspaceRoots, {
            signal: request.signal,
          })
          if (!check.ok) {
            return jsonResponse(check.status, {
              ok: false,
              isGitRepo: false,
              error: check.error,
              generatedAt: new Date().toISOString(),
            })
          }
          cwd = check.cwd
        }

        const commitHash = url.searchParams.get('commit')
        if (commitHash) {
          const details = await getCommitDetails(cwd, commitHash, { signal: request.signal })
          return jsonResponse(200, details)
        }

        const snapshot = await getGitSnapshot(cwd, limit, {
          enableCache: config.enableCache !== false,
          cacheTtlMs: config.cacheTtlMs,
          probeWorktrees: config.worktreeAwareness !== false,
          signal: request.signal,
        })
        const etag = snapshotEtag(snapshot, limit)
        const ifNoneMatch = typeof request.headers?.get === 'function' ? request.headers.get('if-none-match') : null
        if (etagMatches(ifNoneMatch, etag)) {
          // Unchanged repo: no body, no JSON parse, no client re-render.
          return new Response(null, {
            status: 304,
            headers: { etag, 'cache-control': 'no-store' },
          })
        }
        return jsonResponse(200, snapshot, { etag })
      } catch (error) {
        return jsonResponse(200, {
          ok: false,
          isGitRepo: false,
          error: error?.message || 'Failed to inspect Git repository',
          generatedAt: new Date().toISOString(),
        })
      }
    },
  })
}
