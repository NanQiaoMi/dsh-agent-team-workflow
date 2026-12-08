/**
 * Content-addressed verification cache (docs/43 Track A1).
 *
 * Invariant: the result of a command is reusable only when the repository
 * content (tree SHA), the command string, and the stable working directory all
 * match. A dirty worktree is never cached, because its content is not fully
 * described by HEAD's tree. Every file operation fails open: a missing,
 * corrupt, or unreadable cache behaves like an empty one.
 *
 * The cache file lives under `.agentteam/teams/<teamId>/verify-cache.json` and
 * is written atomically (temporary file + rename), matching the run store.
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { gitVerify } from './git.js'
import { normalizeVerifyCommands } from './verify-command.js'

const CACHE_VERSION = 1
const TREE_TIMEOUT_MS = 5_000
const MAX_BUFFER = 1024 * 1024
const LOCK_TIMEOUT_MS = 2_000
const STALE_LOCK_MS = 15_000
const LOCK_RETRY_MS = 15
export const DEFAULT_SUCCESS_TTL_MS = 30 * 60_000
export const DEFAULT_FAILURE_TTL_MS = 60_000
export const DEFAULT_MAX_ENTRIES = 200

/** In-process per-file lock queue, mirroring `store.js` so concurrent writers serialize. */
const cacheLocks = new Map()

function withInProcessLock(key, task) {
  const previous = cacheLocks.get(key) ?? Promise.resolve()
  const run = previous.then(() => task(), () => task())
  const settled = run.then(() => undefined, () => undefined)
  cacheLocks.set(key, settled)
  settled.then(() => {
    if (cacheLocks.get(key) === settled) cacheLocks.delete(key)
  })
  return run
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Serialize cache updates both within the current process (promise queue) and
 * across processes (atomic `wx` lockfile with stale-lock recovery). Fails open
 * if the lock cannot be acquired within `LOCK_TIMEOUT_MS`.
 */
async function withCacheLock(filePath, task) {
  return withInProcessLock(filePath, async () => {
    const lockPath = `${filePath}.lock`
    const deadline = Date.now() + LOCK_TIMEOUT_MS
    let acquired = false
    try {
      await mkdir(dirname(filePath), { recursive: true })
      while (true) {
        let handle = null
        try {
          handle = await open(lockPath, 'wx')
          await handle.writeFile(`${process.pid}:${Date.now()}\n`, 'utf8')
          acquired = true
          break
        } catch (error) {
          if (error?.code !== 'EEXIST') return
          const info = await stat(lockPath).catch(() => null)
          if (info !== null && Date.now() - info.mtimeMs > STALE_LOCK_MS) {
            await unlink(lockPath).catch(() => {})
            continue
          }
          if (Date.now() >= deadline) return
          await sleep(LOCK_RETRY_MS + Math.floor(Math.random() * LOCK_RETRY_MS))
        } finally {
          await handle?.close().catch(() => {})
        }
      }
      return await task()
    } catch {
      // fail-open: cache persistence must never break verification
    } finally {
      if (acquired) await unlink(lockPath).catch(() => {})
    }
  })
}

/** @returns a defensive empty cache. */
function emptyCache() {
  return { version: CACHE_VERSION, entries: {} }
}

/** Convert a seconds-based setting to milliseconds, with a fallback. */
export function secondsToMs(value, fallbackMs) {
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value * 1000) : fallbackMs
}

/** Run one git command and return stdout, or null on any failure. */
function gitText(cwd, args) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: TREE_TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: 'utf8' }, (error, stdout) => {
      if (error) return resolve(null)
      resolve(String(stdout ?? ''))
    })
  })
}

/**
 * Read the tree SHA and cleanliness of a worktree.
 * @param cwd - repository or worktree path.
 * @returns `{ treeSha, clean }`; `treeSha` is null when git cannot resolve it.
 */
export async function readTreeInfo(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return { treeSha: null, clean: false }
  const tree = await gitText(cwd, ['rev-parse', 'HEAD^{tree}'])
  const status = await gitText(cwd, ['status', '--porcelain'])
  return {
    treeSha: tree === null ? null : tree.trim() || null,
    // If status fails, treat the tree as dirty: better a miss than a stale hit.
    clean: status !== null && status.trim().length === 0,
  }
}

/**
 * Resolve the tree SHA of one ref (used by integration verification, which
 * verifies a committed run branch rather than a possibly dirty worktree).
 */
export async function resolveTreeSha(cwd, ref = 'HEAD') {
  if (typeof cwd !== 'string' || cwd.length === 0) return null
  const text = await gitText(cwd, ['rev-parse', `${String(ref)}^{tree}`])
  return text === null ? null : text.trim() || null
}

/**
 * Load one cache file. Invalid JSON or an unknown shape is an empty cache.
 * @param filePath - absolute cache path.
 */
export async function readCacheFile(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) return emptyCache()
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== CACHE_VERSION) return emptyCache()
    if (parsed.entries === null || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) return emptyCache()
    return { version: CACHE_VERSION, entries: { ...parsed.entries } }
  } catch {
    return emptyCache()
  }
}

async function writeCacheFileUnlocked(filePath, cache, { maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const entries = Object.entries(cache?.entries ?? {})
    .filter(([, entry]) => entry !== null && typeof entry === 'object')
    .sort((left, right) => (Number(right[1]?.verifiedAt) || 0) - (Number(left[1]?.verifiedAt) || 0))
    .slice(0, Math.max(1, Number.isFinite(maxEntries) ? Math.trunc(maxEntries) : DEFAULT_MAX_ENTRIES))
  const next = { version: CACHE_VERSION, entries: Object.fromEntries(entries) }
  await mkdir(dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(next)}\n`, 'utf8')
    await rename(temporary, filePath)
  } catch {
    await unlink(temporary).catch(() => {})
  }
}

/**
 * Atomically persist one cache file under a per-file lock, keeping the newest
 * `maxEntries` records. Failures are swallowed: the cache is an optimization,
 * never a correctness dependency.
 */
export async function writeCacheFile(filePath, cache, { maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) return
  await withCacheLock(filePath, () => writeCacheFileUnlocked(filePath, cache, { maxEntries }))
}

/**
 * Atomically read-modify-write one cache file under the per-file lock so
 * concurrent workers/reviewers merge their entries instead of clobbering each
 * other's updates.
 */
export async function updateCacheFile(filePath, mutator, { maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0 || typeof mutator !== 'function') return
  await withCacheLock(filePath, async () => {
    const current = await readCacheFile(filePath)
    mutator(current)
    await writeCacheFileUnlocked(filePath, current, { maxEntries })
  })
}

/** Build the stable cache key for one (tree, command, cwd) triple. */
export function verifyCacheKey({ treeSha, command, cwd }) {
  return createHash('sha256').update(`${treeSha}\0${command}\0${cwd}`).digest('hex')
}

/**
 * Return a non-expired cache entry, or null. Success and failure results use
 * different TTLs; a TTL of 0 disables that kind of reuse entirely.
 */
export function getCachedResult(cache, key, { now = Date.now(), successTtlMs = DEFAULT_SUCCESS_TTL_MS, failureTtlMs = DEFAULT_FAILURE_TTL_MS } = {}) {
  const entry = cache?.entries?.[key]
  if (entry === null || typeof entry !== 'object') return null
  if (!Number.isInteger(entry.exitCode)) return null
  const verifiedAt = Number.isFinite(entry.verifiedAt) ? entry.verifiedAt : null
  if (verifiedAt === null) return null
  const ttl = entry.ok === true ? successTtlMs : failureTtlMs
  if (!Number.isFinite(ttl) || ttl <= 0) return null
  if (now - verifiedAt > ttl) return null
  return entry
}

/** Record one command result in the in-memory cache. */
export function storeCachedResult(cache, key, result, { now = Date.now() } = {}) {
  if (cache === null || typeof cache !== 'object') return
  if (cache.entries === null || typeof cache.entries !== 'object' || Array.isArray(cache.entries)) cache.entries = {}
  const allowedFailure = result.allowedFailure === true
  cache.entries[key] = {
    ok: result.exitCode === 0 || allowedFailure,
    exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
    outputTail: String(result.outputTail ?? ''),
    durationMs: Number.isFinite(result.durationMs) ? result.durationMs : 0,
    allowedFailure,
    verifiedAt: now,
    hits: 0,
  }
}

/** Increment the hit counter of one cache entry in memory. */
export function markCacheHit(entry) {
  if (entry === null || typeof entry !== 'object') return
  entry.hits = (Number.isFinite(entry.hits) ? entry.hits : 0) + 1
}

/**
 * Run verify commands with dedupe, optional concurrency, and a content cache.
 *
 * @param options.cwd - directory the commands execute in.
 * @param options.commands - strings or `{ command, timeoutSeconds?, allowedFailure? }`.
 * @param options.cacheFile - cache path; pass null/empty to disable caching.
 * @param options.cacheEnabled - explicit switch; defaults to true.
 * @param options.keyCwd - stable cwd for the key when `cwd` is a temporary
 *   worktree (integration verification).
 * @param options.treeSha - explicit tree SHA (integration verification).
 * @param options.allowDirty - skip the cleanliness check for committed refs.
 * @returns `{ ok, results, cacheHits, treeSha, cacheable, error? }`.
 */
export async function verifyWithCache({
  cwd,
  commands,
  timeoutMs,
  concurrency = 1,
  failFast = false,
  cacheFile = null,
  cacheEnabled = true,
  successTtlMs = DEFAULT_SUCCESS_TTL_MS,
  failureTtlMs = DEFAULT_FAILURE_TTL_MS,
  maxEntries = DEFAULT_MAX_ENTRIES,
  now = Date.now,
  treeSha = null,
  keyCwd = cwd,
  allowDirty = false,
  diagnostics = true,
  signal = null,
} = {}) {
  const entries = normalizeVerifyCommands(commands)
  if (entries.length === 0) {
    return { ok: false, error: 'no verify commands are configured', results: [], cacheHits: 0, treeSha: treeSha ?? null, cacheable: false }
  }
  if (signal?.aborted === true) {
    return { ok: false, aborted: true, error: 'verify aborted', results: [], cacheHits: 0, treeSha: treeSha ?? null, cacheable: false }
  }

  let effectiveTreeSha = typeof treeSha === 'string' && treeSha.length > 0 ? treeSha : null
  let cacheable = cacheEnabled === true && typeof cacheFile === 'string' && cacheFile.length > 0
  if (cacheable && (effectiveTreeSha === null || allowDirty !== true)) {
    const info = await readTreeInfo(cwd)
    if (effectiveTreeSha === null) effectiveTreeSha = info.treeSha
    if (info.clean !== true && allowDirty !== true) cacheable = false
  }
  if (effectiveTreeSha === null) cacheable = false

  const cache = cacheable ? await readCacheFile(cacheFile) : emptyCache()
  const currentNow = typeof now === 'function' ? now() : Date.now()
  const results = new Array(entries.length)
  const misses = []
  const hitKeys = []
  const storedResults = []
  let cacheHits = 0

  entries.forEach((entry, index) => {
    const key = cacheable ? verifyCacheKey({ treeSha: effectiveTreeSha, command: entry.command, cwd: keyCwd }) : null
    const cached = key === null ? null : getCachedResult(cache, key, { now: currentNow, successTtlMs, failureTtlMs })
    if (cached === null) {
      misses.push({ index, entry, key })
      return
    }
    cacheHits += 1
    hitKeys.push(key)
    markCacheHit(cached)
    results[index] = {
      command: entry.command,
      exitCode: cached.exitCode,
      outputTail: cached.outputTail ?? '',
      durationMs: Number.isFinite(cached.durationMs) ? cached.durationMs : 0,
      ...(cached.allowedFailure === true ? { allowedFailure: true } : {}),
      cached: true,
      cachedAt: new Date(cached.verifiedAt).toISOString(),
    }
  })

  let executionError = null
  let aborted = false
  if (misses.length > 0) {
    const run = await gitVerify({ cwd, commands: misses.map((miss) => miss.entry), timeoutMs, concurrency, failFast, diagnostics, signal })
    aborted = run.aborted === true || signal?.aborted === true
    if (typeof run.error === 'string' && run.error.length > 0) executionError = run.error
    const runResults = Array.isArray(run.results) ? run.results : []
    misses.forEach((miss, offset) => {
      const result = runResults[offset] ?? { command: miss.entry.command, exitCode: null, outputTail: '', skipped: true }
      results[miss.index] = result
      if (aborted !== true && miss.key !== null && result.skipped !== true && Number.isInteger(result.exitCode)) {
        storedResults.push({ key: miss.key, result })
      }
    })
  }

  // A cancelled run must never persist a partial result: the next attempt has
  // to execute for real instead of trusting a killed command's exit code.
  // Merge into the latest on-disk cache under the file lock so parallel
  // workers/reviewers never clobber each other's entries.
  if (cacheable && aborted !== true && (hitKeys.length > 0 || storedResults.length > 0)) {
    await updateCacheFile(
      cacheFile,
      (latest) => {
        for (const key of hitKeys) {
          const existing = latest.entries?.[key]
          if (existing !== null && typeof existing === 'object') markCacheHit(existing)
        }
        for (const { key, result } of storedResults) {
          storeCachedResult(latest, key, result, { now: currentNow })
        }
      },
      { maxEntries },
    )
  }

  if (aborted === true) {
    return { ok: false, aborted: true, error: 'verify aborted', results, cacheHits, treeSha: effectiveTreeSha, cacheable }
  }
  const failedEntry = results.find((result) => result.exitCode !== 0 && result.allowedFailure !== true)
  const ok = failedEntry === undefined
  return {
    ok,
    ...(ok ? {} : { error: executionError ?? `verify command failed: ${failedEntry?.command ?? 'unknown'}` }),
    results,
    cacheHits,
    treeSha: effectiveTreeSha,
    cacheable,
  }
}
