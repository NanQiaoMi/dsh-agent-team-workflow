/**
 * Low-level git helpers shared by `worktree-manager.js` and
 * `integration-gate.js` (extracted in v2.6 PR-9A to keep both modules in
 * budget without duplicating shell plumbing).
 */

import { execFile } from 'node:child_process'
import { appendFile, mkdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import * as W from './workflow.js'

export const slug = (val) => String(val).replace(/[^A-Za-z0-9._/-]+/g, '-')

/**
 * Resolve the repository's `info/exclude` file path.
 *
 * Uses `<root>/.git/info/exclude` directly when `.git` is a directory (zero
 * extra git subprocesses in standard checkouts), and falls back to
 * `git rev-parse --git-path info/exclude` for linked worktrees or submodules
 * where `.git` is a gitdir pointer file.
 */
export async function resolveExcludePath(status, cwd) {
  const base = typeof status?.root === 'string' && status.root.length > 0
    ? status.root
    : (typeof cwd === 'string' && cwd.length > 0 ? cwd : null)
  if (base === null) return null
  const dotGit = path.join(base, '.git')
  const dotGitStat = await stat(dotGit).catch(() => null)
  if (dotGitStat?.isDirectory()) return path.join(dotGit, 'info', 'exclude')
  const gitPath = await execGit(base, ['rev-parse', '--git-path', 'info/exclude'])
  if (gitPath === null) return null
  return path.resolve(base, gitPath)
}

/** Keep `.agentteam/` (worktrees, state, temp files) out of the repo's status. */
export async function ensureExcludeAgentteam(status, cwd) {
  try {
    const excludePath = await resolveExcludePath(status, cwd)
    if (excludePath === null) return
    const currentExclude = await readFile(excludePath, 'utf8').catch(() => '')
    if (!currentExclude.includes('.agentteam')) {
      await mkdir(path.dirname(excludePath), { recursive: true }).catch(() => {})
      await appendFile(excludePath, '\n.agentteam/\n', 'utf8').catch(() => {})
    }
  } catch {}
}

export function execGitRaw(cwd, args, maxBuffer = 1024 * 1024) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 5000, maxBuffer, encoding: 'utf8' }, (err, stdout) => {
      if (err) return resolve(null)
      resolve(typeof stdout === 'string' ? stdout : null)
    })
  })
}

/**
 * List dirty (staged, unstaged, or untracked) normalized file paths inside a worktree.
 * Avoids trimming the full stdout so the leading porcelain status space is preserved.
 */
export async function listDirtyWorktreeFiles(wtPath) {
  if (typeof wtPath !== 'string' || wtPath.length === 0) return []
  const raw = await execGitRaw(wtPath, ['status', '--porcelain', '-uall'])
  if (raw === null || raw.length === 0) return []
  const files = []
  for (const line of raw.split(/\r?\n/)) {
    if (line.length < 4) continue
    let entry = line.slice(3)
    const arrowIdx = entry.indexOf(' -> ')
    if (arrowIdx !== -1) entry = entry.slice(arrowIdx + 4)
    entry = entry.trim()
    if (entry.startsWith('"') && entry.endsWith('"') && entry.length >= 2) {
      entry = entry.slice(1, -1)
    }
    const normalized = W.normalizePath(entry)
    if (normalized.length === 0) continue
    if (normalized === '.agentteam' || normalized.startsWith('.agentteam/')) continue
    files.push(normalized)
  }
  return [...new Set(files)]
}

/** Run git in `cwd`; resolves to trimmed stdout or null on failure/empty. */
export async function execGit(cwd, args, maxBuffer = 1024 * 1024) {
  const raw = await execGitRaw(cwd, args, maxBuffer)
  if (raw === null) return null
  const text = raw.trim()
  return text.length > 0 ? text : null
}

/** Run git in `cwd`, capturing exit code and both streams without throwing. */
export function execGitResult(cwd, args, timeout = 15_000) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const exitCode = err === null || err === undefined ? 0 : Number.isInteger(err.code) ? err.code : 1
      resolve({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

/**
 * Read the HEAD SHA for a run branch (or workspace HEAD if runBranch is null).
 * @param cwd - git working directory.
 * @param runBranch - optional branch name.
 * @returns Promise<string | null>
 */
export async function readRunHeadSha(cwd, runBranch = null) {
  if (typeof cwd !== 'string' || cwd.length === 0) return null
  return execGit(cwd, ['rev-parse', runBranch || 'HEAD'])
}

/**
 * Read the current HEAD inside an item's isolated worktree, falling back to the
 * team workspace when worktree isolation is off.
 * @param item - workflow item.
 * @param fallbackCwd - workspace directory used when the item has no worktree.
 * @returns Promise<string | null>
 */
export async function readWorktreeHeadSha(item, fallbackCwd = null) {
  const wtPath = item?.git?.worktreePath
  const cwd = typeof wtPath === 'string' && wtPath.length > 0
    ? wtPath
    : (typeof fallbackCwd === 'string' && fallbackCwd.length > 0 ? fallbackCwd : null)
  if (cwd === null) return item?.git?.sha ?? null
  return (await execGit(cwd, ['rev-parse', 'HEAD'])) ?? item?.git?.sha ?? null
}
