/**
 * Team Orchestrator — autonomous event-driven coordinator and deadlock watchdog
 * for Agent Teams.
 *
 * It bridges the gap between passive tools and an active autonomous team:
 * 1. Auto-dispatch: When an item's dependencies are satisfied, wake the assigned
 *    worker or announce to the open queue.
 * 2. Auto-review: When a worker reports progress, ensure the reviewer is woken.
 * 3. Auto-convergence: When all items in a run are approved, notify the Lead
 *    that the team has converged and quality gate is ready for finalization.
 * 4. Watchdog: Periodically monitors active teams to ensure no item or member
 *    is stalled without progress.
 *
 * This module composes the reconcile pass and lifecycle; scheduling lives in
 * `orchestrator/scheduler.js`, convergence in `orchestrator/convergence.js`,
 * stall handling in `orchestrator/stall.js`, notice bookkeeping in
 * `orchestrator/notifications.js`, dispatch primitives in
 * `orchestrator/dispatch.js`, pre-dispatch guards & Lead alerts in
 * `orchestrator/pass-guards.js`, and worker/reviewer dispatch phases in
 * `orchestrator/pass-dispatch.js` (ADR-019, Track H2b).
 */

import { RUN_PHASE } from './workflow.js'
import { createWorkerDispatchGovernor } from './dispatch-governor.js'
import { createRoster } from './roster.js'
import { computeUsage } from './telemetry.js'
import { createNotificationTracker, itemProgressFingerprint } from './orchestrator/notifications.js'
import { createActiveStallController, createStallController, createStallEventRecorder } from './orchestrator/stall.js'
import { createOrchestratorScheduler } from './orchestrator/scheduler.js'
import { createLazySpawner, createPassDiffCache, flushDispatches } from './orchestrator/dispatch.js'
import {
  checkLiveBudgetBreaker,
  checkWaveExternalCheckpoint,
  notifyLeadAlerts,
  provisionUnblockedWorktrees,
} from './orchestrator/pass-guards.js'
import {
  createLazySpawnTimeoutController,
  runReviewerDispatchPhase,
  runWorkerDispatchPhase,
} from './orchestrator/pass-dispatch.js'
import { runConvergencePhase } from './orchestrator/convergence.js'

/**
 * Build an orchestrator instance bound to the plugin context and store.
 * @param options - `{ ctx, store, settings, tokenUsage }`
 * @returns orchestrator interface.
 */
export function createOrchestrator({ ctx, roster = null, store, settings, tokenUsage = () => null, thinkingRouter = null, surfaceMetrics = null, usageLedger = null, timeline = null, now = () => Date.now() }) {
  roster = roster ?? createRoster({ ctx })
  if (!settings?.autoOrchestrate) {
    return {
      reconcile: async () => ({ actionsTaken: [], converged: false }),
      scheduleReconcile: () => {},
      markNotified: () => {},
      whenIdle: async () => {},
      startWatchdog: () => {},
      stopWatchdog: () => {},
      isWatchdogRunning: () => false,
      nextWatchdogDelayMs: () => null,
      metricsSnapshot: () => ({ reconcilePasses: 0, reconcileDurationMs: 0, dispatchSuppressed: 0 }),
      trackedSizes: () => ({ earlyStarted: 0, lazySpawns: 0, stalls: 0, sentForRev: 0, cooldowns: 0 }),
    }
  }

  // Process-level counters, snapshotted into the run state at gate/finalize
  // time so reliability metrics can report orchestrator pressure without
  // writing an event on every pass.
  const metrics = { reconcilePasses: 0, reconcileDurationMs: 0, dispatchSuppressed: 0 }
  // `${teamId}:${itemId}` of items dispatched under earlyDownstreamStart; the
  // first pass that sees all their dependencies approved sends a release notice.
  const earlyStarted = new Set()
  const runIdByTeam = new Map()

  /** @returns a defensive copy of the process-level orchestrator counters. */
  function metricsSnapshot() {
    return { ...metrics }
  }

  const tracker = createNotificationTracker({ now, settings })
  const {
    sentForRev,
    lastRevByTeam,
    stallTracker,
    lazySpawnTracker,
    cooldowns,
    isThrottled,
    alreadySentForRev,
    markSentForRev,
    markNotified,
    clearNotice,
    clearTeam,
    refreshStallTracking,
  } = tracker

  const clearTeamState = (teamId) => {
    if (!teamId) return
    const prefix = `${teamId}:`
    for (const key of earlyStarted) if (key.startsWith(prefix)) earlyStarted.delete(key)
    clearTeam(teamId)
    runIdByTeam.delete(teamId)
  }
  const trackedSizes = () => ({ earlyStarted: earlyStarted.size, lazySpawns: lazySpawnTracker.size, stalls: stallTracker.size, sentForRev: sentForRev.size, cooldowns: cooldowns.size })

  store?.subscribe?.((agent, state) => {
    if (!state) return
    const ids = new Set([state.teamId, store.teamIdOf?.(agent), agent?.id].filter(Boolean))
    if (state.phase === RUN_PHASE.FINALIZED || state.phase === RUN_PHASE.ABORTED) {
      for (const tid of ids) clearTeamState(tid)
      return
    }
    for (const tid of ids) if (runIdByTeam.has(tid) && runIdByTeam.get(tid) !== state.runId) clearTeamState(tid)
  })
  store?.onRunEnded?.((agent, state) => {
    for (const tid of new Set([state?.teamId, store.teamIdOf?.(agent), agent?.id].filter(Boolean))) clearTeamState(tid)
  })

  /**
   * Read the Host token-meter projection for every member. Used by the
   * autonomous finalize path and the live budget breaker; a missing projection
   * yields null and never blocks the run.
   */
  function readUsage(members, state = null, extras = {}) {
    const read = typeof tokenUsage === 'function' ? tokenUsage() : null
    if (typeof read !== 'function') return null
    const teamId = extras.teamId ?? state?.teamId ?? null
    const ledger = teamId === null ? null : (usageLedger?.entries?.(teamId, state?.runId) ?? null)
    return computeUsage({ members, read, state, metrics: surfaceMetrics, ledger, ...extras })
  }

  async function sendNotice(root, target, message) {
    try {
      await roster.sendMessage(root, {
        target,
        content: [{ type: 'text', text: message }],
        signal: AbortSignal.timeout(10_000),
      })
      return true
    } catch (err) {
      ctx.logger?.warn?.(`[orchestrator] failed to send notice to "${target}": ${err?.message ?? err}`)
      return false
    }
  }

  async function runReconcilePass(root, teamKey, options = {}) {
    let state
    try {
      state = await store.readState(root)
    } catch {
      return { actionsTaken: [], converged: false }
    }
    if (!state || !Array.isArray(state.items) || state.items.length === 0) {
      return { actionsTaken: [], converged: false }
    }

    const teamId = state.teamId ?? teamKey ?? root.id
    if (state.phase === RUN_PHASE.FINALIZED || state.phase === RUN_PHASE.ABORTED) {
      clearTeamState(teamId)
      return { actionsTaken: [], converged: false, skipped: 'inactive-run' }
    }
    if (runIdByTeam.has(teamId) && runIdByTeam.get(teamId) !== state.runId) clearTeamState(teamId)
    runIdByTeam.set(teamId, state.runId)
    const effectiveSettings = state.settings ? { ...settings, ...Object.fromEntries(Object.entries(state.settings).filter(([, v]) => v !== undefined)) } : settings
    const actionsTaken = []
    let members = []
    try {
      members = (await roster.listMembers(root)).map((member) => ({
        ...member,
        agent: (() => {
          try {
            return ctx.agents?.get?.(member.id)
          } catch {
            return undefined
          }
        })(),
      }))
    } catch {
      members = []
    }
    const memberMap = new Map(members.map((m) => [m.name, m]))
    let stateRev = Number.isInteger(state.rev) ? state.rev : 0
    lastRevByTeam.set(teamId, stateRev)
    tracker.setStallDelay(teamId, (state.settings?.stallNudgeDelaySeconds ?? settings.stallNudgeDelaySeconds ?? 45) * 1000)

    // Refresh stall tracking against current item progress and member activity
    refreshStallTracking({ teamId, items: state.items, memberMap, nowMs: now() })

    const recordStallEvent = createStallEventRecorder({
      store,
      root,
      teamId,
      sentForRev,
      stallTracker,
      lastRevByTeam,
      getStateRev: () => stateRev,
      setStateRev: (rev) => { stateRev = rev },
    })

    const maybeHandleStall = createStallController({
      root,
      teamId,
      settings,
      now,
      members,
      actionsTaken,
      stallTracker,
      cooldowns,
      sendNotice,
      recordEvent: recordStallEvent,
      getRunSettings: () => state.settings,
    })

    const maybeHandleActiveStall = createActiveStallController({
      root,
      teamId,
      settings,
      now,
      members,
      actionsTaken,
      stallTracker,
      sendNotice,
      recordEvent: recordStallEvent,
      getRunSettings: () => state.settings,
    })

    const maybeHandleLazySpawnTimeout = createLazySpawnTimeoutController({
      root, teamId, settings, now, members, actionsTaken, lazySpawnTracker, stallTracker, cooldowns,
      clearNotice, markSentForRev, sendNotice, recordEvent: recordStallEvent,
      getRunSettings: () => state.settings, getStateRev: () => stateRev,
    })

    // Live budget breaker: sampling the projection is cheap and lets the team
    // stop spending before the gate, instead of only failing at finalize.
    const budgetResult = await checkLiveBudgetBreaker({
      root,
      teamId,
      state,
      stateRev,
      settings,
      members,
      readUsage,
      alreadySentForRev,
      markNotified,
      sendNotice,
    })
    if (budgetResult !== null) return budgetResult

    const lazyEnabled = Boolean(state.settings?.lazyStaffing ?? settings.lazyStaffing)

    // External review checkpoint (wave boundary): pause before provisioning or
    // dispatching the next wave so an external reviewer can inspect and approve
    // or reject completed wave items. `scope === 'finalize'` is handled inside
    // `runConvergencePhase` after approved worktrees have merged cleanly.
    const waveCheckpointResult = await checkWaveExternalCheckpoint({
      store,
      root,
      teamId,
      state,
      stateRev,
      settings,
      members,
      actionsTaken,
      lastRevByTeam,
      alreadySentForRev,
      markNotified,
      sendNotice,
    })
    if (waveCheckpointResult !== null) return waveCheckpointResult

    // Provision every newly unblocked worktree in one batch before dispatch.
    ;({ state, stateRev } = await provisionUnblockedWorktrees({
      store,
      root,
      teamId,
      state,
      stateRev,
      settings,
      lastRevByTeam,
    }))

    // Caps how many workers are awake on unfinished items; over-cap items stay READY.
    const workerGovernor = createWorkerDispatchGovernor({ items: state.items, members, maxActiveWorkers: state.settings?.maxActiveWorkers ?? settings.maxActiveWorkers ?? 0, onSuppressed: () => { metrics.dispatchSuppressed += 1 } })

    const tryLazySpawn = createLazySpawner({
      ctx,
      roster,
      settings: effectiveSettings,
      root,
      teamId,
      members,
      memberMap,
      workerGovernor,
      actionsTaken,
      isThrottled,
      alreadySentForRev,
      markNotified,
      getStateRev: () => stateRev,
      itemProgressFingerprint,
      lazyEnabled,
      force: Boolean(options.force),
    })

    const computeDiffForItem = createPassDiffCache({ store, settings: effectiveSettings, root, getState: () => state })

    // Per-member queue so multiple unblocked/review assignments coalesce into 1 digest
    const queuedDispatches = new Map()
    const enqueueDispatch = (targetName, entry) => {
      if (entry.kind === 'wake-worker' && !workerGovernor.acquire(targetName)) return false
      const list = queuedDispatches.get(targetName) ?? []
      list.push(entry)
      queuedDispatches.set(targetName, list)
      return true
    }

    // 1. Check unblocked tasks and wake or lazy-spawn assigned workers
    if (effectiveSettings.autoWakeUnblocked) {
      await runWorkerDispatchPhase({
        ctx, store, root, teamId, state, stateRev, settings, options, memberMap, lazyEnabled, earlyStarted,
        isThrottled, alreadySentForRev, tryLazySpawn, enqueueDispatch,
        maybeHandleStall, maybeHandleActiveStall, maybeHandleLazySpawnTimeout,
      })
    }

    // 2. Check pending reviews and wake or lazy-spawn assigned reviewers
    if (effectiveSettings.autoWakeReviewers) {
      await runReviewerDispatchPhase({
        store, root, teamId, state, stateRev, settings, options, memberMap, lazyEnabled,
        isThrottled, alreadySentForRev, computeDiffForItem, tryLazySpawn, enqueueDispatch,
        maybeHandleStall, maybeHandleActiveStall, maybeHandleLazySpawnTimeout,
      })
    }

    // One audit write for every stall nudge/escalation sent in this pass.
    await recordStallEvent.flush()

    // Flush coalesced per-member dispatches (1 message per member) in parallel.
    await flushDispatches({
      queuedDispatches,
      runId: state.runId,
      teamId,
      stateRev,
      sendNotice: (target, message) => sendNotice(root, target, message),
      markNotified,
      actionsTaken,
    })
    // Dispatch is a message, not a board change: hand it to the timeline
    // recorder, which stamps the item on the next commit (docs/45 B4).
    if (timeline !== null) {
      const boardTeam = store.teamIdOf?.(root)
      for (const action of actionsTaken) {
        if (action?.type === 'wake-worker' || action?.type === 'lazy-spawn-worker') timeline.dispatched(boardTeam, action.itemId)
      }
    }

    // 3–4. Escalated items arbitration and worktree auto-merge conflict notices
    await notifyLeadAlerts({
      root,
      teamId,
      state,
      stateRev,
      options,
      members,
      memberMap,
      actionsTaken,
      isThrottled,
      alreadySentForRev,
      markNotified,
      sendNotice,
    })

    // 5. Check team convergence (merges approved worktrees, then finalizes)
    const convergence = await runConvergencePhase({
      ctx,
      store,
      settings,
      now,
      teamId,
      root,
      state,
      stateRev,
      options,
      members,
      actionsTaken,
      readUsage,
      metricsSnapshot,
      thinkingRouter,
      isThrottled,
      alreadySentForRev,
      markNotified,
      sendNotice,
    })
    if (convergence.terminal !== null) {
      if (convergence.terminal.finalized === true) clearTeamState(teamId)
      return convergence.terminal
    }
    return { actionsTaken, converged: convergence.converged }
  }

  const scheduler = createOrchestratorScheduler({
    ctx,
    roster,
    store,
    settings,
    now,
    metrics,
    lastRevByTeam,
    stallTracker,
    runPass: runReconcilePass,
  })

  return {
    reconcile: scheduler.reconcile,
    scheduleReconcile: scheduler.scheduleReconcile,
    markNotified,
    whenIdle: scheduler.whenIdle,
    startWatchdog: scheduler.startWatchdog,
    stopWatchdog: scheduler.stopWatchdog,
    isWatchdogRunning: scheduler.isWatchdogRunning,
    nextWatchdogDelayMs: scheduler.nextWatchdogDelayMs,
    metricsSnapshot,
    trackedSizes,
  }
}
