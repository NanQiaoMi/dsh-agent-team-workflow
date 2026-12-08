/**
 * Run-state persistence: one JSON blackboard per Team under the working
 * directory, written atomically and mutated under a per-file in-process lock.
 *
 * Agent Teams members run in one Host process and share a filesystem, so a
 * process-local lock plus read-modify-write is sufficient to prevent lost
 * updates between members. Cross-process writers are not supported, which
 * matches the runtime: a Team lives in exactly one Host process.
 */

import { mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'

import { createRoster } from './roster.js'

/** Pending tail promise per state file, so mutations serialize in arrival order. */
const locks = new Map()

/**
 * Serialize one async operation behind the previous operation on the same key.
 * @param key - lock identity (absolute state file path).
 * @param task - operation to run exclusively.
 * @returns the operation result.
 */
export function withLock(key, task) {
  const previous = locks.get(key) ?? Promise.resolve()
  const run = previous.then(() => task(), () => task())
  const settled = run.then(
    () => undefined,
    () => undefined,
  )
  locks.set(key, settled)
  settled.then(() => {
    if (locks.get(key) === settled) locks.delete(key)
  })
  return run
}

/** Error type for a missing or unusable run state file. */
export class RunStateError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'RunStateError'
    this.code = code
  }
}

/**
 * Build the persistence layer bound to one plugin instance.
 * @param options - `{ ctx, roster, settings }` from the plugin.
 * @returns state accessors used by tool implementations.
 */
export function createStore({ ctx, roster = null, settings, decorate = null }) {
  roster = roster ?? createRoster({ ctx })
  /** Last summary per state path, used by the synchronous prompt-context hook. */
  const summaries = new Map()
  /**
   * Write-through state cache. It is the only copy when `writeArtifacts` is
   * off, and it keeps a deleted board readable without silently resetting the
   * run; disk stays authoritative whenever it has a readable value.
   */
  const memoryStates = new Map()
  /** Last observed `{ mtimeMs, size }` per state file, used by the read cache. */
  const fileStamps = new Map()
  /** Memory cache for archived item details. */
  const memoryArchives = new Map()
  /** Listeners notified after every persisted mutation (`(agent, state) => void`). */
  const stateListeners = new Set()
  /** Listeners told about a run that ended without a committed state (`(agent, state) => void`). */
  const endListeners = new Set()

  /**
   * Observe committed run state. The thinking router uses this to re-decide
   * members' next model selection as soon as the board changes; a listener
   * error never blocks or fails a write.
   * @param listener - `(agent, state) => void`, called synchronously after commit.
   * @returns disposer removing the listener.
   */
  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    stateListeners.add(listener)
    return () => {
      stateListeners.delete(listener)
    }
  }

  /**
   * Observe runs that end outside a commit (a run archived by `replace:true`):
   * the cross-run history records them (ADR-037). Errors are swallowed.
   * @returns disposer removing the listener.
   */
  function onRunEnded(listener) {
    if (typeof listener !== 'function') return () => {}
    endListeners.add(listener)
    return () => {
      endListeners.delete(listener)
    }
  }

  /** Tell run-end observers about one ended run. */
  function notifyRunEnded(agent, state) {
    for (const listener of endListeners) {
      try {
        listener(agent, state)
      } catch {
        /* advisory, like state observers */
      }
    }
  }

  /** Notify every observer about one committed state. */
  function notifyState(agent, state) {
    for (const listener of stateListeners) {
      try {
        listener(agent, state)
      } catch {
        /* observers are advisory; a failing one must not break persistence */
      }
    }
  }

  /** Deep-clone one JSON value so callers can never mutate cached state. */
  function cloneJson(value) {
    return JSON.parse(JSON.stringify(value))
  }

  /** @returns `{ mtimeMs, size }` for one file, or null when it cannot be statted. */
  async function fileStamp(path) {
    try {
      const info = await stat(path)
      return { mtimeMs: info.mtimeMs, size: info.size }
    } catch {
      return null
    }
  }

  /**
   * Resolve the Team working directory. Every member resolves the Lead's
   * directory so a teammate with a different Session cwd still sees one board.
   * @param agent - exact live Agent.
   * @returns absolute working directory.
   */
  function workingDir(agent) {
    const membership = roster.tryMembership(agent)
    const owner = membership?.root ?? agent
    const session = owner.session
    try {
      return ctx.workingDirectory.get(session)
    } catch {
      const fallback = ctx.workingDirectory.defaultDirectory
      if (typeof fallback === 'string' && fallback.length > 0) return fallback
      throw new RunStateError('the workflow plugin cannot resolve the Team working directory', 'WORKFLOW_NO_CWD')
    }
  }

  /** @returns the artifact root directory for one member. */
  function artifactRoot(agent) {
    const dir = settings.artifactsDir
    return isAbsolute(dir) ? dir : join(workingDir(agent), dir)
  }

  /**
  * Resolve the Team identity that owns one board. Every member resolves the
  * Lead's Session id, so a second top-level Session in the same workspace can
  * never read, gate, or replace another Team's run.
  * @param agent - exact live Agent.
  * @returns a filesystem-safe Team id.
  */
  function teamIdOf(agent) {
    const membership = roster.tryMembership(agent)
    const owner = membership?.root ?? agent
    return String(owner.id ?? 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
  }

  /** @returns the absolute path of the run state file for this member's Team. */
  function statePath(agent) {
    return join(artifactRoot(agent), 'teams', teamIdOf(agent), 'state.json')
  }

  /** @returns the absolute directory of one Team's board. */
  function teamDir(agent) {
    return join(artifactRoot(agent), 'teams', teamIdOf(agent))
  }

  /** @returns the absolute path of one Team's verification cache. */
  function verifyCachePath(agent) {
    return join(teamDir(agent), 'verify-cache.json')
  }

  /**
   * Read the current run state.
   * @param agent - exact live Agent.
   * @returns parsed state, or `null` when no run was planned yet.
   */
  async function readState(agent) {
    const path = statePath(agent)
    const memorized = memoryStates.get(path)
    if (!settings.writeArtifacts && memorized !== undefined) return cloneJson(memorized)
    // One Host process writes a Team's state, so an unchanged (mtime, size)
    // pair means the in-memory copy is still authoritative. The stat is taken
    // before the read: if the file changes between the two, the recorded stamp
    // is older than the content and the next read misses instead of going stale.
    const cacheEnabled = settings.stateReadCache !== false
    const stamp = cacheEnabled ? await fileStamp(path) : null
    if (cacheEnabled && stamp !== null && memorized !== undefined) {
      const recorded = fileStamps.get(path)
      if (recorded !== undefined && recorded.mtimeMs === stamp.mtimeMs && recorded.size === stamp.size) {
        return cloneJson(memorized)
      }
    }
    let raw
    try {
      raw = await readFile(path, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        fileStamps.delete(path)
        return memorized === undefined ? null : cloneJson(memorized)
      }
      throw new RunStateError(`cannot read workflow state at ${path}: ${error.message}`, 'WORKFLOW_STATE_UNREADABLE')
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new RunStateError(`workflow state at ${path} is not valid JSON: ${error.message}`, 'WORKFLOW_STATE_CORRUPT')
    }
    if (parsed === null || typeof parsed !== 'object' || typeof parsed.runId !== 'string') {
      throw new RunStateError(`workflow state at ${path} is not a workflow run record`, 'WORKFLOW_STATE_CORRUPT')
    }
    memoryStates.set(path, parsed)
    summaries.set(path, summarize(parsed))
    if (cacheEnabled) {
      if (stamp === null) fileStamps.delete(path)
      else fileStamps.set(path, stamp)
    }
    return cloneJson(parsed)
  }

  /** @returns the cached synchronous summary for prompt context, or `undefined`. */
  function cachedSummary(agent) {
    try {
      return summaries.get(statePath(agent))
    } catch {
      return undefined
    }
  }

  /**
   * Rewrite one state file atomically (temporary file + rename).
   * @param agent - exact live Agent.
   * @param state - complete next state.
   */
  async function writeState(agent, state) {
    const path = statePath(agent)
    // Commit-time decoration (docs/45 B4 timeline): folds buffered
    // observations into this write so recording never adds a revision.
    if (typeof decorate === 'function') {
      try {
        decorate(agent, memoryStates.get(path) ?? null, state)
      } catch {
        /* advisory: a decorator must never fail a write */
      }
    }
    // Monotonic revision for cheap change detection: tools, the board route
    // and clients can ask "has anything changed since rev N?" without diffing
    // the whole board. Every persisted mutation increments it exactly once.
    state.rev = Number.isInteger(state.rev) && state.rev > 0 ? state.rev + 1 : 1
    state.updatedAt = typeof state.updatedAt === 'string' ? state.updatedAt : new Date().toISOString()
    if (!settings.writeArtifacts) {
      memoryStates.set(path, cloneJson(state))
      summaries.set(path, summarize(state))
      fileStamps.delete(path)
      notifyState(agent, state)
      return
    }
    await mkdir(dirname(path), { recursive: true })
    const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    // Compact JSON keeps large boards cheap to read, clone, and write; the
    // report and status views remain the human-readable surface.
    await writeFile(temporary, `${JSON.stringify(state)}\n`, 'utf8')
    await rename(temporary, path)
    memoryStates.set(path, cloneJson(state))
    summaries.set(path, summarize(state))
    if (settings.stateReadCache !== false) {
      const stamp = await fileStamp(path)
      if (stamp === null) fileStamps.delete(path)
      else fileStamps.set(path, stamp)
    }
    notifyState(agent, state)
  }

  /**
   * Read-modify-write one run state under an exclusive lock.
   * @param agent - exact live Agent.
   * @param mutate - receives current state (or `null`); returns the next state
   *   or `undefined` to leave the file unchanged.
   * @returns the committed state.
   */
  async function mutateState(agent, mutate) {
    const path = statePath(agent)
    return withLock(path, async () => {
      const current = await readState(agent)
      const next = await mutate(current)
      const committed = next === undefined ? current : next
      if (committed === null || committed === undefined) {
        throw new RunStateError('workflow mutation produced no run state', 'WORKFLOW_NO_RUN')
      }
      await writeState(agent, committed)
      return committed
    })
  }

  /**
   * Synchronously read the last state this process read or wrote.
   *
   * The tool sandbox runs inside a synchronous guard, so it cannot await the
   * filesystem; after the first read/plan the state is cached here.
   * @param agent - exact live Agent.
   * @returns cloned state or `null` when this process has not seen it yet.
   */
  function cachedState(agent) {
    const memorized = memoryStates.get(statePath(agent))
    return memorized === undefined ? null : cloneJson(memorized)
  }

  /**
   * Read-only zero-clone access to the cached run state for synchronous guards
   * and hot-path readers. Callers MUST NOT mutate the returned object.
   * @param agent - exact live Agent.
   * @returns cached state reference or `null`.
   */
  function peekCachedState(agent) {
    return memoryStates.get(statePath(agent)) ?? null
  }

  /**
   * Write one artifact beside the state file.
   * @param agent - exact live Agent.
   * @param name - file name below the artifact root.
   * @param content - UTF-8 text.
   * @returns absolute artifact path, or `null` when artifacts are disabled.
   */
  async function writeArtifact(agent, name, content) {
    if (!settings.writeArtifacts) return null
    const directory = artifactRoot(agent)
    const target = join(directory, name)
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    await writeFile(temporary, content, 'utf8')
    await rename(temporary, target)
    return target
  }

  /** @returns the artifact root path, for messages and reports. */
  function describeRoot(agent) {
    try {
      return artifactRoot(agent)
    } catch {
      return settings.artifactsDir
    }
  }

  /** @returns the archive directory for this member's Team. */
  function archiveDir(agent) {
    return join(teamDir(agent), 'archive')
  }

  /** @returns the absolute path of one item's archive record. */
  function archivePath(agent, itemId) {
    const safeId = String(itemId ?? 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
    return join(archiveDir(agent), `${safeId}.json`)
  }

  /**
   * Persist one approved work item's detailed report and reviews to cold storage.
   * @param agent - exact live Agent.
   * @param item - the work item to archive.
   * @returns archive file path.
   */
  async function archiveItem(agent, item) {
    const path = archivePath(agent, item.id)
    const record = {
      id: item.id,
      subject: item.subject,
      owner: item.owner,
      status: item.status,
      report: cloneJson(item.report),
      reviews: cloneJson(item.reviews),
      archivedAt: new Date().toISOString(),
    }
    memoryArchives.set(path, cloneJson(record))
    if (!settings.writeArtifacts) return path
    await mkdir(archiveDir(agent), { recursive: true })
    const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
    await rename(temporary, path)
    return path
  }

  /**
   * Read one archived work item's detailed report and reviews from cold storage.
   * @param agent - exact live Agent.
   * @param itemId - work item id.
   * @returns parsed archive record or null.
   */
  async function readArchivedItem(agent, itemId) {
    const path = archivePath(agent, itemId)
    const memorized = memoryArchives.get(path)
    if (!settings.writeArtifacts && memorized !== undefined) return structuredClone(memorized)
    let raw
    try {
      raw = await readFile(path, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return memorized === undefined ? null : structuredClone(memorized)
      throw new RunStateError(`cannot read archived item at ${path}: ${error.message}`, 'WORKFLOW_ARCHIVE_UNREADABLE')
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new RunStateError(`archived item at ${path} is not valid JSON: ${error.message}`, 'WORKFLOW_ARCHIVE_CORRUPT')
    }
    memoryArchives.set(path, parsed)
    return structuredClone(parsed)
  }

  /**
   * Synchronously persist a usage snapshot onto an already-cached non-finalized
   * board during Lead disposal or plugin teardown (ADR-054). Leaves `rev` and
   * `phase` unchanged; best-effort and never throws.
   * @param agent - exact live Agent (Lead or team member).
   * @param usage - usage record produced by `computeUsage`.
   * @returns whether the snapshot was written.
   */
  function flushUsageSync(agent, usage) {
    if (usage === null || typeof usage !== 'object' || !usage.members || Object.keys(usage.members).length === 0) return false
    try {
      const path = statePath(agent)
      const current = memoryStates.get(path)
      if (current === undefined || current === null || current.phase === 'finalized') return false
      const next = cloneJson(current)
      next.usage = cloneJson(usage)
      memoryStates.set(path, next)
      if (!settings.writeArtifacts) return true
      mkdirSync(dirname(path), { recursive: true })
      const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
      writeFileSync(temporary, `${JSON.stringify(next)}\n`, 'utf8')
      renameSync(temporary, path)
      if (settings.stateReadCache !== false) {
        try {
          const info = statSync(path)
          fileStamps.set(path, { mtimeMs: info.mtimeMs, size: info.size })
        } catch {
          fileStamps.delete(path)
        }
      }
      return true
    } catch {
      return false
    }
  }

  /** Run one operation while holding this Team's board lock. */
  function lock(agent, task) {
    return withLock(statePath(agent), task)
  }

  return {
    readState,
    mutateState,
    writeState,
    flushUsageSync,
    writeArtifact,
    archiveItem,
    readArchivedItem,
    archivePath,
    archiveDir,
    artifactRoot,
    statePath,
    teamDir,
    verifyCachePath,
    teamIdOf,
    workingDir,
    cachedState,
    peekCachedState,
    cachedSummary,
    describeRoot,
    lock,
    subscribe,
    onRunEnded,
    notifyRunEnded,
  }
}

/**
 * Compact, cache-stable summary used by the injected prompt context.
 * @param state - one run state.
 * @returns at most two short lines of text.
 */
export function summarize(state) {
  return `Agent Team Workflow run ${state.runId} is active. Follow dispatched instructions directly; call team_flow_status only when diagnosing unexpected state.`
}
