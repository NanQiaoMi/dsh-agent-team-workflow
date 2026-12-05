/**
 * Efficiency view data (docs/44 B1, ADR-032): where a run's wall-clock went.
 *
 * Pure and total: every number is derived from timestamps the engine already
 * records (run `createdAt`/`finalizedAt`, item `createdAt`/`approvedAt`,
 * review `requestedAt`/`submittedAt`, `git.earlyStartFrom`), plus the live
 * routing snapshot (model calls) and the per-member token ledger. It never
 * throws and returns null when there is nothing to measure.
 *
 * Phases, for one item:
 * - wait: from the item's creation until its dependencies allow it to start;
 * - implement: from ready until the first report;
 * - review: each report round, first review request until the last verdict
 *   (or approval, for the round that approved);
 * - rework: from a change-requesting verdict until the next report.
 * The run-level split walks the critical path (the dependency chain that
 * ended last) and adds planning before it and finalization after it, so the
 * phases add up to the run's wall-clock.
 *
 * Recorded timeline (docs/45 B4, ADR-041): when the board carries
 * `item.timeline` / `state.timeline`, implementation starts at the real
 * dispatch, items get real phase segments, members get their measured active
 * time and wake count (the Lead's busy time comes only from here), and the
 * token curve comes from the persisted sample ring. Without them every number
 * falls back to the inference above.
 */

import { MAX_ITEMS, MAX_MEMBERS, isApprovingVerdict, isRecord, parseAt, recordList, textOf } from './shared.js'
import { buildSwitchEffects } from './switches.js'

/** Phases of the run-level split, in pipeline order. */
export const EFFICIENCY_PHASES = Object.freeze(['plan', 'wait', 'implement', 'review', 'rework', 'finalize'])

/** Events are capped on the board (constants MAX_EVENTS); counts from a full log are lower bounds. */
const EVENT_LOG_CAP = 200

const nonNegative = (value) => (Number.isFinite(value) && value > 0 ? Math.round(value) : 0)
const span = (start, end) => (start > 0 && end > start ? end - start : 0)
const share = (part, whole) => (whole > 0 ? Math.round((part / whole) * 10000) / 10000 : 0)

/** Item timeline status → Gantt segment phase; statuses not listed draw nothing. */
const SEGMENT_PHASE = Object.freeze({ dispatched: 'implement', running: 'implement', in_review: 'review', changes_requested: 'rework', escalated: 'escalated' })
/** Mirrors lib/timeline.js TIMELINE_LIMITS (the dashboard layer does not import engine modules). */
const MAX_SEGMENTS = 16
const MAX_TOKEN_SAMPLES = 120

/** @returns the recorded timeline entries of one item, oldest first (empty when absent or off). */
function readTimeline(raw, enabled) {
  if (!enabled || !Array.isArray(raw.timeline)) return []
  return recordList(raw.timeline)
    .map((entry) => ({ s: textOf(entry.s), at: parseAt(entry.at) }))
    .filter((entry) => entry.s.length > 0 && entry.at > 0)
    .sort((left, right) => left.at - right.at)
    .slice(-MAX_SEGMENTS)
}

/** Real phase segments `[phase, startOffsetMs, endOffsetMs]` from one item's timeline. */
function segmentsOf(entries, runStart, nowMs, approved) {
  const out = []
  entries.forEach((entry, index) => {
    const phase = SEGMENT_PHASE[entry.s]
    if (phase === undefined) return
    const next = entries[index + 1]
    const end = next !== undefined ? next.at : approved > 0 ? approved : nowMs
    if (end > entry.at) out.push([phase, span(runStart, entry.at), span(runStart, end)])
  })
  return out
}

/** @returns the review rounds of one item, grouped by report sequence and ordered. */
function reviewRounds(raw, nowMs) {
  const bySeq = new Map()
  for (const review of recordList(raw.reviews)) {
    const requested = parseAt(review.requestedAt)
    if (requested === 0) continue
    const seq = Number.isInteger(review.reportSeq) ? review.reportSeq : 0
    const submitted = parseAt(review.submittedAt)
    const round = bySeq.get(seq) ?? { seq, start: requested, end: 0, open: false, changesRequested: false, reviews: [] }
    round.start = Math.min(round.start, requested)
    if (submitted > 0) round.end = Math.max(round.end, submitted)
    else if (textOf(review.status) === 'pending') round.open = true
    if (submitted > 0 && !isApprovingVerdict(textOf(review.verdict))) round.changesRequested = true
    round.reviews.push({ reviewer: textOf(review.reviewer), start: requested, end: submitted > 0 ? submitted : round.open ? nowMs : requested })
    bySeq.set(seq, round)
  }
  return [...bySeq.values()].sort((left, right) => left.start - right.start)
}

/** Read one item into the shape the timeline needs; null for an unusable record. */
function readItem(raw, runStart, nowMs, timelineOn) {
  const id = textOf(raw.id).trim()
  if (id.length === 0) return null
  const rounds = reviewRounds(raw, nowMs)
  const reported = parseAt(raw.reportedAt)
  const firstReport = rounds.length > 0 ? Math.min(rounds[0].start, reported > 0 ? reported : Number.POSITIVE_INFINITY) : reported
  const approved = textOf(raw.status) === 'approved' ? parseAt(raw.approvedAt) : 0
  const entries = readTimeline(raw, timelineOn)
  const early = Array.isArray(raw.git?.earlyStartFrom) ? raw.git.earlyStartFrom.map((entry) => textOf(entry)) : []
  return {
    id,
    owner: textOf(raw.owner),
    status: textOf(raw.status),
    created: parseAt(raw.createdAt) || runStart,
    deps: Array.isArray(raw.blockedBy) ? raw.blockedBy.map((entry) => textOf(entry)).filter((entry) => entry.length > 0) : [],
    early: new Set(early),
    rounds,
    firstReport: Number.isFinite(firstReport) ? firstReport : 0,
    approved,
    approvedBy: textOf(raw.approvedBy),
    autoApproved: isRecord(raw.report?.autoApproved) || textOf(raw.approvedBy) === 'host:low-risk',
    entries,
    dispatched: entries.find((entry) => entry.s === 'dispatched')?.at ?? 0,
  }
}

/** Resolve when every item could start, in dependency order (cycles fall back to creation). */
function resolveReady(items, byId, nowMs) {
  const visiting = new Set()
  const ready = (item) => {
    if (item.ready !== undefined) return item.ready
    if (visiting.has(item.id)) return item.created
    visiting.add(item.id)
    let at = item.created
    let gate = null
    for (const depId of item.deps) {
      const dep = byId.get(depId)
      if (dep === undefined) continue
      ready(dep)
      const released = item.early.has(depId) && dep.firstReport > 0 ? dep.firstReport : dep.approved > 0 ? dep.approved : nowMs
      if (released > at) {
        at = released
        gate = depId
      }
    }
    // An item that already reported was demonstrably able to start.
    if (item.firstReport > 0 && at > item.firstReport) at = item.firstReport
    visiting.delete(item.id)
    item.ready = at
    item.gate = gate
    // A recorded dispatch is when work really began; the gap after the
    // dependencies released it is staffing/dispatch wait.
    const dispatched = item.dispatched
    item.start = dispatched >= at && (item.firstReport === 0 || dispatched <= item.firstReport) ? dispatched : at
    return at
  }
  for (const item of items) ready(item)
}

/** Split one item into phase durations and per-member busy spans. */
function measureItem(item, nowMs) {
  const end = item.approved > 0 ? item.approved : nowMs
  const started = item.start <= nowMs
  const implementEnd = item.firstReport > 0 ? item.firstReport : item.rounds.length === 0 && started ? end : item.start
  const implement = span(item.start, implementEnd)
  let review = 0
  let rework = 0
  const busy = []
  if (implement > 0 && item.owner.length > 0) busy.push({ member: item.owner, kind: 'implement', ms: implement })
  item.rounds.forEach((round, index) => {
    const isLast = index === item.rounds.length - 1
    const roundEnd = isLast && item.approved > 0 ? Math.max(round.end, item.approved) : round.open ? nowMs : round.end
    review += span(round.start, roundEnd)
    for (const entry of round.reviews) {
      const ms = span(entry.start, entry.end)
      if (ms > 0 && entry.reviewer.length > 0) busy.push({ member: entry.reviewer, kind: 'review', ms })
    }
    const next = item.rounds[index + 1]
    if (round.changesRequested && round.end > 0) {
      const ms = span(round.end, next === undefined ? (item.approved > 0 ? round.end : nowMs) : next.start)
      rework += ms
      if (ms > 0 && item.owner.length > 0) busy.push({ member: item.owner, kind: 'rework', ms })
    }
  })
  return { wait: span(item.created, item.start), implement, review, rework, end, busy }
}

/** Walk back from the item that ended last through the dependency that gated each start. */
function criticalPath(items, byId) {
  let last = null
  for (const item of items) if (last === null || item.measure.end > last.measure.end) last = item
  const path = []
  const seen = new Set()
  for (let cursor = last; cursor !== null && cursor !== undefined && !seen.has(cursor.id); cursor = cursor.gate === null ? null : byId.get(cursor.gate)) {
    seen.add(cursor.id)
    path.unshift(cursor)
  }
  return path
}

/** Count the P2–P5 optimizations that left a trace on the board. */
function optimizationCounters(items, events) {
  let verifyCacheHits = 0
  let hostVerifyRuns = 0
  for (const event of events) {
    const type = textOf(event.type)
    if (type === 'verify/cache-hit') verifyCacheHits += 1
    else if (type === 'git/host-verified') hostVerifyRuns += 1
  }
  return {
    autoApproved: items.filter((item) => item.autoApproved).length,
    fastPath: items.filter((item) => item.approvedBy === 'host:fast-path').length,
    earlyStarted: items.filter((item) => item.early.size > 0).length,
    verifyCacheHits,
    hostVerifyRuns,
    eventsTruncated: events.length >= EVENT_LOG_CAP,
  }
}

/** Total tokens of one normalized totals record. */
function tokensOf(totals) {
  if (!isRecord(totals)) return 0
  return nonNegative(totals.uncachedInputTokens) + nonNegative(totals.outputTokens) + nonNegative(totals.cacheReadTokens) + nonNegative(totals.cacheWriteTokens)
}

/** Per-member tokens: the larger of the gate capture and the live ledger (both only grow). */
function memberTokens(state, ledger) {
  const out = new Map()
  const merge = (name, total) => {
    if (typeof name !== 'string' || name.length === 0 || total <= 0) return
    out.set(name, Math.max(out.get(name) ?? 0, total))
  }
  if (isRecord(state.usage?.members)) for (const [name, totals] of Object.entries(state.usage.members)) merge(name, tokensOf(totals))
  for (const entry of Array.isArray(ledger) ? ledger : []) merge(textOf(entry?.name), tokensOf(entry?.totals))
  return out
}

/** Measured member activity from `state.timeline.members`: `name → { role, activeMs, wakes }`. */
function measuredActivity(timeline, nowMs, wallMs) {
  const out = new Map()
  if (!isRecord(timeline) || !isRecord(timeline.members)) return out
  for (const [name, record] of Object.entries(timeline.members).slice(0, MAX_MEMBERS)) {
    if (name.length === 0 || !isRecord(record)) continue
    const since = parseAt(record.busySince)
    const activeMs = Math.min(wallMs, nonNegative(record.busyMs) + span(since, nowMs))
    out.set(name, { role: textOf(record.role) || null, activeMs, wakes: nonNegative(record.wakes) })
  }
  return out
}

/** The persisted token ring as `[[offsetMs, total]]`, or null when none was recorded. */
function tokenSeries(timeline) {
  if (!isRecord(timeline) || !Array.isArray(timeline.tokens)) return null
  const series = timeline.tokens
    .filter((point) => Array.isArray(point) && point.length === 2 && Number.isFinite(point[0]) && Number.isFinite(point[1]) && point[0] >= 0 && point[1] > 0)
    .slice(-MAX_TOKEN_SAMPLES)
    .map(([offsetSec, total]) => [Math.round(offsetSec * 1000), Math.round(total)])
  return series.length > 0 ? series : null
}

/**
 * Build the efficiency block of one run snapshot.
 * @param state - raw blackboard run.
 * @param context - `{ now, routing, ledger, enabled }`: snapshot time (ISO),
 *   the live routing snapshot (`{ member: { role, calls } }`), ledger entries,
 *   and the plugin's `boardEfficiency` switch (false returns null); `timeline`
 *   is the `boardEfficiencyTimeline` switch (false ignores recorded data).
 * @returns the efficiency summary, or null when disabled or unmeasurable.
 */
export function buildEfficiency(state, context = {}) {
  if (!isRecord(state) || context.enabled === false) return null
  const runStart = parseAt(state.createdAt)
  if (runStart === 0) return null
  const finalized = parseAt(state.finalizedAt)
  const nowMs = finalized > 0 ? finalized : parseAt(context.now) || Date.now()
  const wallMs = span(runStart, nowMs)
  const timelineOn = context.timeline !== false

  const items = []
  const byId = new Map()
  for (const raw of recordList(state.items).slice(0, MAX_ITEMS)) {
    const item = readItem(raw, runStart, nowMs, timelineOn)
    if (item === null || byId.has(item.id)) continue
    items.push(item)
    byId.set(item.id, item)
  }
  resolveReady(items, byId, nowMs)
  for (const item of items) item.measure = measureItem(item, nowMs)

  const path = criticalPath(items, byId)
  const onPath = new Set(path.map((item) => item.id))
  const phases = { plan: 0, wait: 0, implement: 0, review: 0, rework: 0, finalize: 0 }
  if (path.length > 0) {
    phases.plan = span(runStart, path[0].created)
    let previousEnd = path[0].created
    for (const item of path) {
      // The gap between the upstream finishing and this item starting is
      // dispatch/staffing wait, not work.
      phases.wait += span(Math.max(previousEnd, item.created), item.start)
      phases.implement += item.measure.implement
      phases.review += item.measure.review
      phases.rework += item.measure.rework
      previousEnd = item.measure.end
    }
    phases.finalize = span(previousEnd, nowMs)
  } else {
    phases.plan = wallMs
  }
  let bottleneck = null
  for (const phase of EFFICIENCY_PHASES) {
    if (phases[phase] > 0 && (bottleneck === null || phases[phase] > bottleneck.ms)) bottleneck = { phase, ms: phases[phase], share: share(phases[phase], wallMs) }
  }

  const totals = { wait: 0, implement: 0, review: 0, rework: 0 }
  const busy = new Map()
  for (const item of items) {
    for (const key of Object.keys(totals)) totals[key] += item.measure[key]
    for (const entry of item.measure.busy) {
      const member = busy.get(entry.member) ?? { implement: 0, review: 0, rework: 0 }
      member[entry.kind] += entry.ms
      busy.set(entry.member, member)
    }
  }

  const routing = isRecord(context.routing) ? context.routing : {}
  const tokens = memberTokens(state, context.ledger)
  const active = timelineOn ? measuredActivity(state.timeline, nowMs, wallMs) : new Map()
  const names = new Set([...busy.keys(), ...Object.keys(routing), ...tokens.keys(), ...active.keys()])
  const members = []
  let leadCalls = 0
  let totalCalls = 0
  for (const name of names) {
    const entry = isRecord(routing[name]) ? routing[name] : {}
    const calls = Number.isInteger(entry.calls) && entry.calls > 0 ? entry.calls : 0
    const measured = active.get(name) ?? null
    const role = textOf(entry.role) || measured?.role || (name === textOf(state.lead) || name === 'lead' ? 'lead' : '')
    totalCalls += calls
    if (role === 'lead') leadCalls += calls
    const spent = busy.get(name) ?? { implement: 0, review: 0, rework: 0 }
    // The Lead owns no items: its busy time exists only as measured activity.
    const inferred = Math.min(wallMs, spent.implement + spent.review + spent.rework)
    const busyMs = role === 'lead' && measured !== null ? measured.activeMs : inferred
    members.push({
      name,
      role: role || null,
      busyMs,
      implementMs: spent.implement,
      reviewMs: spent.review,
      reworkMs: spent.rework,
      idleMs: Math.max(0, wallMs - busyMs),
      busyShare: share(busyMs, wallMs),
      modelCalls: calls,
      tokens: tokens.get(name) ?? 0,
      activeMs: measured?.activeMs ?? null,
      wakes: measured?.wakes ?? null,
    })
  }
  members.sort((left, right) => right.busyMs - left.busyMs || right.tokens - left.tokens || left.name.localeCompare(right.name))
  const totalTokens = [...tokens.values()].reduce((sum, value) => sum + value, 0)
  const leadActivity = [...active.values()].find((entry) => entry.role === 'lead') ?? active.get('lead') ?? null
  const recorded = items.some((item) => item.entries.length > 0) || active.size > 0

  return {
    wallMs,
    finished: finalized > 0,
    recorded,
    criticalPath: { items: path.map((item) => item.id), ms: path.length > 0 ? span(runStart, path[path.length - 1].measure.end) : 0 },
    phases,
    bottleneck,
    totals,
    items: items.map((item) => ({
      id: item.id,
      owner: item.owner || null,
      readyOffsetMs: span(runStart, item.ready),
      endOffsetMs: item.approved > 0 ? span(runStart, item.approved) : null,
      waitMs: item.measure.wait,
      implementMs: item.measure.implement,
      reviewMs: item.measure.review,
      reworkMs: item.measure.rework,
      gatedBy: item.gate,
      critical: onPath.has(item.id),
      segments: item.entries.length > 0 ? segmentsOf(item.entries, runStart, nowMs, item.approved) : null,
    })),
    members: members.slice(0, MAX_MEMBERS),
    modelCalls: { lead: leadCalls, total: totalCalls, leadShare: share(leadCalls, totalCalls) },
    leadWakes: leadActivity?.wakes ?? null,
    tokens: {
      total: totalTokens,
      tokensPerMinute: wallMs > 0 ? Math.round((totalTokens / wallMs) * 60_000) : 0,
      series: timelineOn ? tokenSeries(state.timeline) : null,
    },
    optimizations: optimizationCounters(items, recordList(state.events)),
    switches: buildSwitchEffects(state),
  }
}
