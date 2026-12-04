/**
 * Efficiency timeline recorder (docs/45 B4, ADR-041).
 *
 * Observations the board could only estimate before — when an item really
 * changed phase, when a worker was dispatched, how long each member (the Lead
 * included) was actually busy, how often the Lead was woken, and how the run's
 * token total grew — are buffered in memory and folded into the next state
 * commit (`store.writeState` calls `apply`). Nothing here writes on its own, so
 * recording never adds a board revision, a reconcile pass or a client poll.
 *
 * Persisted shape (every field absent on older boards, read as null):
 * - `item.timeline`: `[{ s, at }]`, one entry per status change plus
 *   `s: 'dispatched'` when the orchestrator wakes or spawns the owner;
 *   at most `itemEntries` (the first entry is kept, then the most recent).
 * - `state.timeline.members[name]`: `{ role, busyMs, wakes, busySince }`;
 *   `busySince` is the ISO start of a span still open at commit time.
 * - `state.timeline.tokens`: `[[offsetSec, total]]` run-total samples, at most
 *   `tokenSamples`; when full every other point is dropped and the sampling
 *   gap (`tokenGapSec`) doubles, so the ring always spans the whole run.
 *
 * The recorder never throws into a commit: `apply` is total over any input.
 */

/** Hard bounds that keep `state.json` and the snapshot small. */
export const TIMELINE_LIMITS = Object.freeze({
  itemEntries: 16,
  tokenSamples: 120,
  members: 16,
  /** First token sampling gap; doubles at each ring compaction. */
  tokenGapSec: 10,
})

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const parseAt = (value) => {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(ms) ? ms : 0
}
const count = (value) => (Number.isFinite(value) && value > 0 ? Math.round(value) : 0)

/** @returns the total tokens of one normalized ledger totals record. */
export function tokenTotalOf(totals) {
  if (!isRecord(totals)) return 0
  return count(totals.uncachedInputTokens) + count(totals.outputTokens) + count(totals.cacheReadTokens) + count(totals.cacheWriteTokens)
}

/** Append one entry to an item timeline, keeping the first and the most recent ones. */
export function pushItemEntry(item, entry, limit = TIMELINE_LIMITS.itemEntries) {
  const list = Array.isArray(item.timeline) ? item.timeline.filter(isRecord) : []
  list.push(entry)
  if (list.length > limit) list.splice(1, list.length - limit)
  item.timeline = list
}

/**
 * Add one run-total token sample to the ring.
 * @param timeline - `state.timeline` (mutated).
 * @param offsetSec - seconds since the run started.
 * @param total - run token total at that moment.
 */
export function pushTokenSample(timeline, offsetSec, total, limit = TIMELINE_LIMITS.tokenSamples) {
  if (!Number.isFinite(offsetSec) || offsetSec < 0 || !Number.isFinite(total) || total <= 0) return false
  const samples = Array.isArray(timeline.tokens) ? timeline.tokens.filter((point) => Array.isArray(point) && point.length === 2) : []
  const gap = count(timeline.tokenGapSec) || TIMELINE_LIMITS.tokenGapSec
  const last = samples[samples.length - 1]
  if (last !== undefined && (total <= last[1] || offsetSec - last[0] < gap)) {
    timeline.tokens = samples
    return false
  }
  samples.push([Math.round(offsetSec), Math.round(total)])
  if (samples.length > limit) {
    const kept = samples.filter((_, index) => index % 2 === 0)
    if (kept[kept.length - 1] !== samples[samples.length - 1]) kept.push(samples[samples.length - 1])
    timeline.tokens = kept
    timeline.tokenGapSec = gap * 2
  } else {
    timeline.tokens = samples
    timeline.tokenGapSec = gap
  }
  return true
}

/**
 * Create the per-process recorder.
 * @param options - `{ now, tokensTotal }`: clock (ms) and
 *   `(teamId, runId) => number` reading the run's live token total.
 */
export function createTimelineRecorder({ now = () => Date.now(), tokensTotal = () => 0 } = {}) {
  /** teamId -> { members: Map(name -> pending), dispatched: Map(itemId -> ms) } */
  const teams = new Map()

  const teamOf = (teamId) => {
    let team = teams.get(teamId)
    if (team === undefined) {
      team = { members: new Map(), dispatched: new Map(), runId: null }
      teams.set(teamId, team)
    }
    return team
  }

  /**
   * Observe one member status transition (`agent/status`).
   * @param teamId - board owner.
   * @param member - `{ name, role }`.
   * @param status - Host status; anything but `idle` counts as busy except a terminal one.
   */
  function memberStatus(teamId, member, status) {
    if (typeof teamId !== 'string' || !isRecord(member) || typeof member.name !== 'string' || member.name.length === 0) return
    const team = teamOf(teamId)
    const at = now()
    const busy = typeof status === 'string' && status !== 'idle' && status !== 'disposed' && status !== 'error'
    let pending = team.members.get(member.name)
    if (pending === undefined) {
      if (team.members.size >= TIMELINE_LIMITS.members) return
      pending = { role: typeof member.role === 'string' ? member.role : null, busyMs: 0, wakes: 0, busySince: 0 }
      team.members.set(member.name, pending)
    }
    if (busy && pending.busySince === 0) {
      pending.busySince = at
      pending.wakes += 1
    } else if (!busy && pending.busySince > 0) {
      pending.busyMs += Math.max(0, at - pending.busySince)
      pending.busySince = 0
    }
  }

  /** Observe the orchestrator waking or spawning an item's owner. */
  function dispatched(teamId, itemId) {
    if (typeof teamId !== 'string' || typeof itemId !== 'string' || itemId.length === 0) return
    const team = teamOf(teamId)
    if (!team.dispatched.has(itemId)) team.dispatched.set(itemId, now())
  }

  /**
   * Fold buffered observations into the next committed state (mutated in place).
   * @param teamId - board owner.
   * @param previous - last committed state (read only; may be null).
   * @param next - state about to be written.
   */
  function apply(teamId, previous, next) {
    if (!isRecord(next) || typeof next.runId !== 'string' || !Array.isArray(next.items)) return
    const team = teamOf(teamId)
    const at = now()
    const iso = new Date(at).toISOString()
    const runStart = parseAt(next.createdAt) || at
    const sameRun = isRecord(previous) && previous.runId === next.runId
    // After a process restart the recorder has no run yet: keep what it
    // buffered when the commit continues the same board.
    const newRun = team.runId === null ? !sameRun : team.runId !== next.runId
    if (newRun) {
      // A new run: dispatches of an older board are stale, and spans opened
      // before the run existed (the Lead planning) count from its creation.
      team.dispatched.clear()
      for (const pending of team.members.values()) {
        pending.busyMs = 0
        pending.wakes = pending.busySince > 0 ? 1 : 0
        if (pending.busySince > 0) pending.busySince = Math.max(pending.busySince, runStart)
      }
    }
    team.runId = next.runId

    const before = new Map()
    if (sameRun && Array.isArray(previous.items)) for (const item of previous.items) if (isRecord(item)) before.set(item.id, item.status)
    for (const item of next.items) {
      if (!isRecord(item) || typeof item.id !== 'string') continue
      const dispatchedAt = team.dispatched.get(item.id)
      if (dispatchedAt !== undefined) {
        pushItemEntry(item, { s: 'dispatched', at: new Date(dispatchedAt).toISOString() })
        team.dispatched.delete(item.id)
      }
      const was = before.get(item.id)
      if (typeof item.status === 'string' && item.status !== was) pushItemEntry(item, { s: item.status, at: iso })
    }

    const timeline = isRecord(next.timeline) ? next.timeline : {}
    const members = isRecord(timeline.members) ? timeline.members : {}
    for (const [name, pending] of team.members) {
      const record = isRecord(members[name]) ? members[name] : null
      if (record === null && Object.keys(members).length >= TIMELINE_LIMITS.members) continue
      members[name] = {
        role: pending.role ?? record?.role ?? null,
        busyMs: count(record?.busyMs) + count(pending.busyMs),
        wakes: count(record?.wakes) + count(pending.wakes),
        busySince: pending.busySince > 0 ? new Date(pending.busySince).toISOString() : null,
      }
      pending.busyMs = 0
      pending.wakes = 0
    }
    timeline.members = members
    let total = 0
    try {
      total = Number(tokensTotal(teamId, next.runId)) || 0
    } catch {
      total = 0
    }
    pushTokenSample(timeline, (at - runStart) / 1000, total)
    next.timeline = timeline
  }

  /** Forget one team (run ended and nothing open), bounding process memory. */
  function forget(teamId) {
    teams.delete(teamId)
  }

  return { memberStatus, dispatched, apply, forget }
}
