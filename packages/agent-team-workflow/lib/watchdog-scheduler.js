/**
 * Watchdog delay math for the team orchestrator.
 *
 * The watchdog normally backs off while a team is quiet, but a pending stall
 * nudge has a hard deadline: waking later than `lastSentAt + delayMs` would
 * let an inactive member wait through the whole backoff window. The scheduled
 * delay is the smallest of the adaptive delay and the earliest pending stall
 * deadline.
 */

/** Never schedule a tick in the past; a small floor avoids a busy loop. */
export const WATCHDOG_MIN_DELAY_MS = 250

const DEFAULT_STALL_DELAY_MS = 45_000

/**
 * @param input - `{ baseSec, maxSec, idleStreak, stallEntries, nowMs }`.
 * @returns delay in milliseconds, at least `WATCHDOG_MIN_DELAY_MS`.
 */
export function computeWatchdogDelayMs({
  baseSec,
  maxSec = baseSec,
  idleStreak = 0,
  stallEntries = [],
  nowMs = Date.now(),
}) {
  const base = Math.max(1, Number(baseSec) || 1)
  const ceiling = Math.max(base, Number(maxSec) || base)
  const streak = Math.max(0, Math.min(3, Math.trunc(Number(idleStreak) || 0)))
  const adaptiveMs = Math.min(ceiling, base * 2 ** streak) * 1000
  let earliestDeadline = Infinity
  for (const entry of stallEntries) {
    if (!entry || entry.escalated) continue
    const delayMs = Number.isFinite(entry.delayMs) && entry.delayMs >= 0
      ? entry.delayMs
      : DEFAULT_STALL_DELAY_MS
    const lastSentAt = Number.isFinite(entry.lastSentAt) ? entry.lastSentAt : nowMs
    earliestDeadline = Math.min(earliestDeadline, lastSentAt + delayMs)
  }
  const cappedMs = Math.min(adaptiveMs, earliestDeadline - nowMs)
  return Math.max(WATCHDOG_MIN_DELAY_MS, cappedMs)
}
