/**
 * Notice de-duplication and stall-bookkeeping maps for the orchestrator
 * (extracted from `lib/orchestrator.js`, v2.6 PR-9A).
 *
 * Pure bookkeeping: no messaging, no state I/O. The owner (the orchestrator
 * pass) supplies `now` and `settings` and keeps the returned maps by reference.
 */

import { ITEM_STATUS } from '../workflow.js'

/** Minimum gap between two notices for the same (team, action, target, item). */
export const COOLDOWN_MS = 30_000

/** @returns a fingerprint of one item's workflow progress (stall detection). */
export function itemProgressFingerprint(item) {
  if (!item) return ''
  const submittedCount = Array.isArray(item.reviews)
    ? item.reviews.filter((r) => r.status === 'submitted').length
    : 0
  return `${item.status ?? ''}:${item.report?.seq ?? 0}:${item.reviews?.length ?? 0}:${submittedCount}:${item.owner ?? ''}`
}

/**
 * Build the cooldown/notice/stall maps and the operations over them.
 * @param options.now - monotonic-ish clock (`() => number`).
 * @param options.settings - resolved plugin settings (default nudge delay).
 */
export function createNotificationTracker({ now, settings }) {
  // Cooldown map: key = `${teamId}:${action}:${target}:${itemId}` -> timestamp
  const cooldowns = new Map()
  // Last state revision an action was sent for, so a slow member that still
  // reports `inactive` is not woken again while its turn is queued.
  const sentForRev = new Map()
  const lastRevByTeam = new Map()
  // Per-(team, action, target, item) stall tracking for graduated nudging & Lead escalation
  const stallTracker = new Map()
  // Per-(team, action, target, item) tracking for lazy-spawned members awaiting roster arrival
  const lazySpawnTracker = new Map()
  // Per-team nudge delay captured from run settings, used to schedule the next tick
  const stallDelayByTeam = new Map()

  /** @returns whether one notice is inside its cooldown window. */
  function isThrottled(teamId, action, target, itemId = '') {
    const key = `${teamId}:${action}:${target}:${itemId}`
    const currentNow = now()
    const last = cooldowns.get(key) ?? 0
    return currentNow - last < COOLDOWN_MS
  }

  /** @returns whether this exact notice was already sent for the same revision. */
  function alreadySentForRev(teamId, action, target, itemId, rev) {
    const key = `${teamId}:${action}:${target}:${itemId}`
    const previous = sentForRev.get(key)
    return previous !== undefined && previous === rev
  }

  /** Remember that one notice went out for this revision/member/action. */
  function markSentForRev(teamId, action, target, itemId, rev) {
    sentForRev.set(`${teamId}:${action}:${target}:${itemId}`, rev)
    // A bounded map is enough: one entry per (team, action, target, item) and
    // teams/items are bounded by the run size.
    if (sentForRev.size > 5000) {
      const first = sentForRev.keys().next().value
      if (first !== undefined) sentForRev.delete(first)
    }
    lastRevByTeam.set(teamId, rev)
  }

  /**
   * Unified deduplication registration called both by the orchestrator after
   * sending notices and by tools after direct peer sends.
   */
  function markNotified(teamId, action, target, itemId = '', rev = null, progress = null) {
    if (!teamId || !action || !target) return
    const key = `${teamId}:${action}:${target}:${itemId}`
    const currentNow = now()
    cooldowns.set(key, currentNow)
    if (cooldowns.size > 5000) {
      const first = cooldowns.keys().next().value
      if (first !== undefined) cooldowns.delete(first)
    }
    if (Number.isInteger(rev)) {
      markSentForRev(teamId, action, target, itemId, rev)
    }
    if ((action === 'wake-worker' || action === 'wake-reviewer') && itemId) {
      const existing = stallTracker.get(key)
      const progressChanged = progress !== null && existing && existing.progress !== null && existing.progress !== progress
      const revChanged = progress === null && Number.isInteger(rev) && existing && existing.rev !== rev
      if (!existing || progressChanged || revChanged) {
        stallTracker.set(key, {
          teamId,
          action,
          target,
          itemId,
          rev: Number.isInteger(rev) ? rev : (existing?.rev ?? null),
          progress,
          firstWokenAt: currentNow,
          lastSentAt: currentNow,
          delayMs: stallDelayByTeam.get(teamId) ?? (settings.stallNudgeDelaySeconds ?? 45) * 1000,
          nudgesSent: 0,
          sawRunning: false,
          runningSince: null,
          activeWarned: false,
          escalated: false,
        })
        if (stallTracker.size > 5000) {
          const first = stallTracker.keys().next().value
          if (first !== undefined) stallTracker.delete(first)
        }
      } else if (progress !== null && existing.progress === null) {
        existing.progress = progress
      }
    }
    if ((action === 'lazy-spawn-worker' || action === 'lazy-spawn-reviewer') && itemId) {
      const existing = lazySpawnTracker.get(key)
      const progressChanged = progress !== null && existing && existing.progress !== null && existing.progress !== progress
      const revChanged = progress === null && Number.isInteger(rev) && existing && existing.rev !== rev
      if (!existing || progressChanged || revChanged) {
        lazySpawnTracker.set(key, {
          teamId,
          action,
          target,
          itemId,
          rev: Number.isInteger(rev) ? rev : (existing?.rev ?? null),
          progress,
          firstSpawnedAt: currentNow,
          lastSpawnedAt: currentNow,
          retries: 0,
          escalated: false,
        })
        if (lazySpawnTracker.size > 5000) {
          const first = lazySpawnTracker.keys().next().value
          if (first !== undefined) lazySpawnTracker.delete(first)
        }
      } else {
        existing.lastSpawnedAt = currentNow
        if (Number.isInteger(rev)) existing.rev = rev
        if (progress !== null && existing.progress === null) existing.progress = progress
      }
    }
  }

  /** Clear cached revision/cooldown gates for one notice so a retry can proceed. */
  function clearNotice(teamId, action, target, itemId = '') {
    const key = `${teamId}:${action}:${target}:${itemId}`
    sentForRev.delete(key)
    cooldowns.delete(key)
  }

  /** Remove all per-team tracking entries when a run finishes or resets. */
  function clearTeam(teamId) {
    if (!teamId) return
    const prefix = `${teamId}:`
    for (const map of [cooldowns, sentForRev, stallTracker, lazySpawnTracker]) {
      for (const key of map.keys()) {
        if (key.startsWith(prefix)) map.delete(key)
      }
    }
    lastRevByTeam.delete(teamId)
    stallDelayByTeam.delete(teamId)
  }

  /** Record the run's configured nudge delay for one team. */
  function setStallDelay(teamId, delayMs) {
    stallDelayByTeam.set(teamId, delayMs)
  }

  /**
   * Drop stall entries whose item was approved or whose progress moved, and
   * refresh member activity for the entries that remain.
   */
  function refreshStallTracking({ teamId, items, memberMap, nowMs }) {
    const itemById = new Map(items.map((it) => [it.id, it]))
    for (const [key, entry] of stallTracker.entries()) {
      if (entry.teamId !== teamId) continue
      const trackedItem = itemById.get(entry.itemId)
      if (!trackedItem || trackedItem.status === ITEM_STATUS.APPROVED) {
        stallTracker.delete(key)
        continue
      }
      const currProg = itemProgressFingerprint(trackedItem)
      if (entry.progress !== null && entry.progress !== currProg) {
        stallTracker.delete(key)
        continue
      }
      if (entry.progress === null) entry.progress = currProg
      entry.delayMs = stallDelayByTeam.get(teamId) ?? entry.delayMs
      const trackedMember = memberMap.get(entry.target)
      if (trackedMember?.status === 'running') {
        entry.sawRunning = true
        entry.lastSentAt = nowMs
        if (!Number.isFinite(entry.runningSince)) entry.runningSince = nowMs
      } else if (trackedMember) {
        entry.sawRunning = false
        entry.runningSince = null
        entry.activeWarned = false
      }
    }
    for (const [key, entry] of lazySpawnTracker.entries()) {
      if (entry.teamId !== teamId) continue
      if (memberMap.has(entry.target)) {
        lazySpawnTracker.delete(key)
        continue
      }
      const trackedItem = itemById.get(entry.itemId)
      if (!trackedItem || trackedItem.status === ITEM_STATUS.APPROVED) {
        lazySpawnTracker.delete(key)
        continue
      }
      const currProg = itemProgressFingerprint(trackedItem)
      if (entry.progress !== null && entry.progress !== currProg) {
        lazySpawnTracker.delete(key)
        continue
      }
      if (entry.progress === null) entry.progress = currProg
    }
  }

  return {
    cooldowns,
    sentForRev,
    lastRevByTeam,
    stallTracker,
    lazySpawnTracker,
    stallDelayByTeam,
    isThrottled,
    alreadySentForRev,
    markSentForRev,
    markNotified,
    clearNotice,
    clearTeam,
    setStallDelay,
    refreshStallTracking,
  }
}
