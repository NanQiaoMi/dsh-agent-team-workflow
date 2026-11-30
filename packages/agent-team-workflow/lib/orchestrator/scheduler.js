/**
 * Reconcile scheduling for the orchestrator (extracted from
 * `lib/orchestrator.js`, v2.6 PR-9A): single-flight passes, the debounced
 * event-driven trigger, and the adaptive watchdog timer.
 */

import { RUN_PHASE } from '../workflow.js'
import { computeWatchdogDelayMs } from '../watchdog-scheduler.js'

/**
 * @param options.ctx - Cordis context (agents / logger).
 * @param options.roster - Team roster port (identity, Lead/teammate roles).
 * @param options.store - state store.
 * @param options.settings - resolved plugin settings.
 * @param options.now - clock.
 * @param options.metrics - process-level counters (`reconcilePasses`, ...).
 * @param options.lastRevByTeam - last seen state revision per team.
 * @param options.stallTracker - shared stall map (watchdog liveness input).
 * @param options.runPass - `(root, teamKey, options) => Promise<passResult>`.
 */
export function createOrchestratorScheduler({ ctx, roster, store, settings, now, metrics, lastRevByTeam, stallTracker, runPass }) {
  // Single-flight concurrency guards per team
  const inFlight = new Set()
  const inFlightPromises = new Map()
  const pendingRerun = new Map()
  const activeRuns = new Set()
  // Event-driven debounce timers and adaptive watchdog backoff state
  const debounceTimers = new Map()
  const idleStreaks = new Map()

  /**
   * Run a single-flight reconciliation pass on the Team belonging to `agent`.
   * @param agent - any active member or Lead in the Team.
   * @param options - execution options `{ watchdog?: boolean, force?: boolean }`.
   * @returns `{ actionsTaken: Array<{ type, target, itemId? }>, converged: boolean }`.
   */
  async function reconcile(agent, options = {}) {
    const run = (async () => {
      if (!ctx.agentTeams) return { actionsTaken: [], converged: false }
      const membership = roster.tryMembership?.(agent)
      const root = membership?.root ?? agent
      if (!root) return { actionsTaken: [], converged: false }
      const flightKey = store.teamIdOf?.(root) ?? root.id ?? 'default'

      if (inFlight.has(flightKey)) {
        if (options.force) {
          const active = inFlightPromises.get(flightKey)
          if (active) {
            const prior = await active.catch(() => null)
            if (prior?.finalized === true) return prior
          }
          if (inFlight.has(flightKey)) {
            return { actionsTaken: [], converged: false, coalesced: true }
          }
        } else {
          const prev = pendingRerun.get(flightKey)
          pendingRerun.set(flightKey, {
            agent: root,
            options: { ...options, force: Boolean(prev?.options?.force || options.force) },
          })
          return { actionsTaken: [], converged: false, coalesced: true }
        }
      }

      inFlight.add(flightKey)
      const passStartedAt = now()
      const passPromise = runPass(root, flightKey, options)
      inFlightPromises.set(flightKey, passPromise)
      let result
      try {
        result = await passPromise
      } finally {
        metrics.reconcilePasses += 1
        metrics.reconcileDurationMs += Math.max(0, now() - passStartedAt)
        inFlight.delete(flightKey)
        inFlightPromises.delete(flightKey)
      }

      if (pendingRerun.has(flightKey) && result?.finalized !== true) {
        const next = pendingRerun.get(flightKey)
        pendingRerun.delete(flightKey)
        await reconcile(next.agent, next.options).catch(() => {})
      }
      return result
    })()
    activeRuns.add(run)
    try {
      return await run
    } finally {
      activeRuns.delete(run)
    }
  }

  async function whenIdle() {
    while (activeRuns.size > 0) {
      await Promise.allSettled([...activeRuns])
    }
  }

  /**
   * Debounced event-driven orchestration trigger (e.g. on agent/status idle).
   */
  function scheduleReconcile(agent, delayMs = 200) {
    if (!ctx.agentTeams) return
    const membership = roster.tryMembership?.(agent)
    const root = membership?.root ?? agent
    if (!root) return
    const teamKey = store.teamIdOf?.(root) ?? root.id ?? 'default'
    idleStreaks.set(teamKey, 0)
    const existing = debounceTimers.get(teamKey)
    if (existing !== undefined) clearTimeout(existing)
    const wait = Number.isFinite(delayMs) && delayMs >= 0 ? Math.trunc(delayMs) : 200
    const handle = setTimeout(() => {
      debounceTimers.delete(teamKey)
      void reconcile(root).catch(() => {})
    }, wait)
    handle.unref?.()
    debounceTimers.set(teamKey, handle)
  }

  let timer = null
  let watchdogRunning = false

  function computeNextWatchdogDelayMs() {
    const baseSec = settings.watchdogIntervalSeconds
    const maxSec = Math.max(baseSec, settings.watchdogMaxIntervalSeconds ?? 180)
    const idleStreak = idleStreaks.size === 0 ? 0 : Math.min(...idleStreaks.values())
    return computeWatchdogDelayMs({ baseSec, maxSec, idleStreak, stallEntries: stallTracker.values(), nowMs: now() })
  }

  function scheduleNextWatchdogTick() {
    if (!watchdogRunning) return
    const delayMs = computeNextWatchdogDelayMs()
    timer = setTimeout(async () => {
      timer = null
      if (!watchdogRunning) return
      try {
        if (ctx.agents) {
          for (const agent of ctx.agents.list()) {
            const membership = roster?.tryMembership?.(agent)
            if (membership?.role !== 'lead') continue
            const teamKey = store.teamIdOf?.(agent) ?? agent.id
            const cached = (typeof store.peekCachedState === 'function' ? store.peekCachedState : store.cachedState)?.(agent)
            if (cached && (cached.phase === RUN_PHASE.FINALIZED || cached.phase === RUN_PHASE.ABORTED)) {
              continue
            }
            const prevRev = lastRevByTeam.get(teamKey)
            const res = await reconcile(agent, { watchdog: true })
            const currRev = lastRevByTeam.get(teamKey)
            const pendingStall = [...stallTracker.values()].some((entry) => entry.teamId === teamKey && !entry.escalated && !entry.sawRunning)
            if ((res?.actionsTaken?.length ?? 0) > 0 || (currRev !== undefined && currRev !== prevRev) || pendingStall) {
              idleStreaks.set(teamKey, 0)
            } else {
              idleStreaks.set(teamKey, (idleStreaks.get(teamKey) ?? 0) + 1)
            }
          }
        }
      } catch (err) {
        ctx.logger?.debug?.(`[orchestrator.watchdog] error: ${err?.message ?? err}`)
      } finally {
        if (watchdogRunning) scheduleNextWatchdogTick()
      }
    }, delayMs)
    timer.unref?.()
  }

  function startWatchdog() {
    if (watchdogRunning) return
    const intervalSec = settings.watchdogIntervalSeconds
    if (typeof intervalSec !== 'number' || intervalSec <= 0) return
    watchdogRunning = true
    scheduleNextWatchdogTick()
  }

  function stopWatchdog() {
    watchdogRunning = false
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    for (const handle of debounceTimers.values()) clearTimeout(handle)
    debounceTimers.clear()
  }

  return {
    reconcile,
    scheduleReconcile,
    whenIdle,
    startWatchdog,
    stopWatchdog,
    isWatchdogRunning: () => watchdogRunning,
    nextWatchdogDelayMs: () => computeNextWatchdogDelayMs(),
  }
}
