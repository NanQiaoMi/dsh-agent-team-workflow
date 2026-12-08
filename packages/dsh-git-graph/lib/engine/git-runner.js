/**
 * Native `git` subprocess runner and repository-context helpers for `dsh-git-graph`.
 */

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const RECORD_SEP = '\x1f' // Unit separator for git log format fields
/** Worktrees enriched with a live status probe (beyond this, list-only). */
const WORKTREE_ENRICH_LIMIT = 6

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
 * Add dirty/ahead/behind to the first `WORKTREE_ENRICH_LIMIT` worktrees. A
 * pruned or bare entry has no working tree to probe.
 * @param {Array<object>} worktrees - parsed entries, mutated in place
 * @param {object} deps - `{ git, runOptions, repoRoot, baseBranch }`
 */
export async function enrichWorktrees(worktrees, { git, runOptions, repoRoot, baseBranch }) {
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

/**
 * Fetch recent commit log rows for snapshot layout.
 */
export async function fetchCommitLog(git, repoRoot, limit, runOptions) {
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

/**
 * Fetch local branch names for snapshot metadata.
 */
export async function fetchLocalBranches(git, repoRoot, runOptions) {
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

/**
 * Fetch per-file name-status and numstat metrics for a single commit hash.
 */
export async function fetchCommitDiffFiles(git, repoRoot, hash, runOptions) {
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

  return { files, totalInsertions, totalDeletions }
}

/**
 * Fetch and parse commit header metadata and parents for a single commit hash.
 */
export async function fetchCommitMetadata(git, repoRoot, hash, runOptions) {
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

  return {
    commitHash: metaParts[0],
    shortHash: metaParts[1],
    author: metaParts[2],
    email: metaParts[3],
    date: metaParts[4],
    subject: metaParts[5],
    body: metaParts[6] ? metaParts[6].trim() : '',
    parents: metaParts[7] ? metaParts[7].split(' ').filter(Boolean) : [],
  }
}

/**
 * Fetch raw `git worktree list --porcelain` stdout after statting `.git/worktrees`
 * (zero subprocesses when linked worktrees are absent).
 */
export async function fetchWorktreesPorcelain({ git, runOptions, commonDir, repoRoot, statFn }) {
  try {
    const info = await statFn(join(commonDir, 'worktrees'))
    if (typeof info?.isDirectory === 'function' && !info.isDirectory()) return null
  } catch {
    return null
  }
  try {
    const { stdout } = await git(['worktree', 'list', '--porcelain'], repoRoot, 3000, runOptions)
    return stdout
  } catch {
    return null
  }
}
