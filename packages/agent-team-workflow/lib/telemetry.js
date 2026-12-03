/**
 * Telemetry and token attribution for Agent Teams.
 *
 * Computes per-role breakdown (Lead, Worker, Reviewer) and token shares
 * to provide fine-grained cost visibility without external dependencies.
 */

/**
 * Resolve the attribution role of a team member.
 *
 * @param {object} member - team member object `{ name, role }`.
 * @param {object} [state] - current run state with items.
 * @returns {'lead'|'worker'|'reviewer'|string}
 */
export function resolveAttributionRole(member, state = null) {
  const normRole = String(member?.role ?? '').toLowerCase().trim()
  if (normRole === 'lead') return 'lead'
  if (normRole === 'reviewer') return 'reviewer'

  if (state?.items && Array.isArray(state.items)) {
    const isOwner = state.items.some((item) => item.owner === member.name)
    const isReviewer = state.items.some((item) => Array.isArray(item.reviewers) && item.reviewers.includes(member.name))
    if (isReviewer && !isOwner) return 'reviewer'
    if (isOwner) return 'worker'
  }

  if (normRole === 'worker' || normRole === 'implementer' || normRole === 'teammate') return 'worker'
  if (normRole === 'verifier') return 'reviewer'
  return normRole || 'worker'
}

/**
 * Prefix-cache hit ratio on the input side: cached reads over every input
 * token the provider billed (read + uncached + write). Output is excluded
 * because it is never cacheable. Returns a 4-decimal fraction in [0, 1].
 */
export function cacheHitRatioOf({ cacheReadTokens = 0, uncachedInputTokens = 0, cacheWriteTokens = 0 } = {}) {
  const denominator = cacheReadTokens + uncachedInputTokens + cacheWriteTokens
  if (!Number.isFinite(denominator) || denominator <= 0) return 0
  return Math.round((cacheReadTokens / denominator) * 10000) / 10000
}

/**
 * Count model/thinking switches recorded by the thinking router. A switch is
 * any turn whose resolved provider/model/effort differs from the member's
 * previous turn — each one reprices the prompt prefix.
 */
export function countRoutingSwitches(routing = null) {
  if (routing === null || typeof routing !== 'object') return 0
  let total = 0
  for (const entry of Object.values(routing)) {
    if (Number.isInteger(entry?.switches) && entry.switches > 0) total += entry.switches
  }
  return total
}

const TOKEN_FIELDS = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']

/**
 * Normalize one raw token-meter projection (`{ totals }` or a flat record)
 * into the four cumulative counters. Returns null when nothing is readable.
 */
export function normalizeTokenTotals(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  const totals = raw.totals !== undefined && raw.totals !== null && typeof raw.totals === 'object' ? raw.totals : raw
  let seen = false
  const out = {}
  for (const key of TOKEN_FIELDS) {
    if (Number.isFinite(totals[key])) {
      out[key] = totals[key]
      seen = true
    } else {
      out[key] = 0
    }
  }
  return seen ? out : null
}

/**
 * Field-wise maximum of two cumulative counter records. Host projections are
 * cumulative per session, so the larger value is always the fresher sample.
 */
function maxTotals(a, b) {
  if (a === null || a === undefined) return b === null || b === undefined ? null : { ...b }
  if (b === null || b === undefined) return { ...a }
  const out = {}
  for (const key of TOKEN_FIELDS) out[key] = Math.max(a[key] ?? 0, b[key] ?? 0)
  return out
}

/** A specific role beats the runtime's generic `teammate` placeholder. */
function preferRole(current, next) {
  const known = (role) => typeof role === 'string' && role.length > 0 && role !== 'teammate'
  if (known(next)) return next
  if (known(current)) return current
  return next ?? current ?? null
}

/**
 * In-memory per-member token ledger (P0 measurement fix).
 *
 * The Host projection is only readable while a member's session is live, so a
 * worker that finished before the gate used to vanish from `state.usage`.
 * The plugin samples every member on status transitions and right before
 * disposal; `computeUsage` merges these samples with live reads.
 */
export function createUsageLedger({ now = () => new Date().toISOString() } = {}) {
  /** teamId -> Map(name -> { name, role, runId, totals, samples, sampledAt }) */
  const teams = new Map()

  function note(teamId, runId, member, raw) {
    const name = member?.name
    if (typeof teamId !== 'string' || teamId.length === 0 || typeof name !== 'string' || name.length === 0) return false
    const totals = normalizeTokenTotals(raw)
    if (totals === null) return false
    let team = teams.get(teamId)
    if (team === undefined) {
      team = new Map()
      teams.set(teamId, team)
    }
    const prev = team.get(name)
    const sameRun = prev !== undefined && (prev.runId ?? null) === (runId ?? null)
    team.set(name, {
      name,
      role: preferRole(sameRun ? prev.role : null, member.role),
      runId: runId ?? null,
      totals: sameRun ? maxTotals(prev.totals, totals) : totals,
      samples: sameRun ? prev.samples + 1 : 1,
      sampledAt: now(),
    })
    return true
  }

  function sample(teamId, runId, member, agent, read) {
    if (typeof read !== 'function' || agent === null || agent === undefined) return false
    let raw = null
    try {
      raw = read(agent)
    } catch {
      return false
    }
    return note(teamId, runId, member, raw)
  }

  /** @returns copies of the team's entries, optionally limited to one run. */
  function entries(teamId, runId = undefined) {
    const team = teams.get(teamId)
    if (team === undefined) return []
    const out = []
    for (const entry of team.values()) {
      if (runId !== undefined && runId !== null && entry.runId !== null && entry.runId !== runId) continue
      out.push({ ...entry, totals: { ...entry.totals } })
    }
    return out
  }

  function clearTeam(teamId) {
    teams.delete(teamId)
  }

  return { note, sample, entries, clearTeam }
}

/**
 * Members the run board says should have spent tokens: the Lead plus every
 * item owner and reviewer. Empty when the state carries no items.
 */
export function expectedUsageMembers(state = null) {
  const items = Array.isArray(state?.items) ? state.items : []
  if (items.length === 0) return []
  const names = new Set(['lead'])
  for (const item of items) {
    if (typeof item?.owner === 'string' && item.owner.length > 0) names.add(item.owner)
    for (const reviewer of Array.isArray(item?.reviewers) ? item.reviewers : []) {
      if (typeof reviewer === 'string' && reviewer.length > 0) names.add(reviewer)
    }
  }
  return [...names]
}

/**
 * Calculate token usage attribution grouped by member and role.
 *
 * Sources are merged field-wise by maximum (counters are cumulative): live
 * projection reads, the plugin's usage ledger (members that already left), and
 * the previously persisted `state.usage.members` (survives plugin reloads).
 *
 * @param {object} options
 * @param {Array<object>} options.members - list of member objects `{ name, role, agent }`.
 * @param {Function|null} options.read - function `read(agent)` returning raw token totals.
 * @param {object|null} [options.state] - current workflow run state.
 * @param {string} [options.now] - timestamp ISO string.
 * @param {object|null} [options.routing] - thinking-router snapshot for switch counting.
 * @param {object|null} [options.metrics] - plugin metrics `{ toolSurfaceMutations }`.
 * @param {Array<object>|null} [options.ledger] - usage-ledger entries `{ name, role, totals }`.
 * @returns {object} usage record with `{ capturedAt, members, totals, byRole, tokenShare, cacheHitRatio, metrics, coverage }`.
 */
export function computeUsage({ members = [], read = null, state = null, now = new Date().toISOString(), routing = null, metrics = null, ledger = null } = {}) {
  const usage = {
    capturedAt: now,
    members: {},
    totals: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRatio: 0 },
    byRole: {},
    tokenShare: {},
    cacheHitRatio: 0,
    metrics: {
      toolSurfaceMutations: Number.isInteger(metrics?.toolSurfaceMutations) ? metrics.toolSurfaceMutations : 0,
      thinkingModelSwitches: countRoutingSwitches(routing),
    },
  }

  /** name -> { member: { name, role }, totals, sources: Set } */
  const merged = new Map()
  const mergeIn = (member, totals, source) => {
    if (totals === null || typeof member?.name !== 'string' || member.name.length === 0) return
    const prev = merged.get(member.name)
    if (prev === undefined) {
      merged.set(member.name, { member: { name: member.name, role: member.role ?? null }, totals: { ...totals }, sources: new Set([source]) })
      return
    }
    prev.member.role = preferRole(prev.member.role, member.role)
    prev.totals = maxTotals(prev.totals, totals)
    prev.sources.add(source)
  }

  if (typeof read === 'function') {
    for (const member of members) {
      let raw = null
      try {
        raw = read(member?.agent)
      } catch {
        raw = null
      }
      mergeIn(member, normalizeTokenTotals(raw), 'live')
    }
  }
  for (const entry of Array.isArray(ledger) ? ledger : []) {
    mergeIn({ name: entry?.name, role: entry?.role }, normalizeTokenTotals(entry?.totals), 'ledger')
  }
  const previous = state?.usage?.members
  if (previous !== null && previous !== undefined && typeof previous === 'object') {
    for (const [name, totals] of Object.entries(previous)) {
      const live = members.find((m) => m?.name === name)
      mergeIn({ name, role: live?.role ?? null }, normalizeTokenTotals(totals), 'previous')
    }
  }

  const fromLedger = []
  for (const { member, totals, sources } of merged.values()) {
    if (!sources.has('live')) fromLedger.push(member.name)
    const { uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = totals
    const memberTotal = uncachedInputTokens + outputTokens + cacheReadTokens + cacheWriteTokens

    usage.members[member.name] = {
      uncachedInputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheHitRatio: cacheHitRatioOf({ cacheReadTokens, uncachedInputTokens, cacheWriteTokens }),
    }

    usage.totals.uncachedInputTokens += uncachedInputTokens
    usage.totals.outputTokens += outputTokens
    usage.totals.cacheReadTokens += cacheReadTokens
    usage.totals.cacheWriteTokens += cacheWriteTokens

    const role = resolveAttributionRole(member, state)
    if (!usage.byRole[role]) {
      usage.byRole[role] = {
        uncachedInputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
      }
    }
    usage.byRole[role].uncachedInputTokens += uncachedInputTokens
    usage.byRole[role].outputTokens += outputTokens
    usage.byRole[role].cacheReadTokens += cacheReadTokens
    usage.byRole[role].cacheWriteTokens += cacheWriteTokens
    usage.byRole[role].totalTokens += memberTotal
  }

  const grandTotal =
    usage.totals.uncachedInputTokens +
    usage.totals.outputTokens +
    usage.totals.cacheReadTokens +
    usage.totals.cacheWriteTokens

  for (const [role, data] of Object.entries(usage.byRole)) {
    usage.tokenShare[role] = grandTotal > 0 ? Math.round((data.totalTokens / grandTotal) * 10000) / 10000 : 0
    data.cacheHitRatio = cacheHitRatioOf(data)
  }
  usage.totals.cacheHitRatio = cacheHitRatioOf(usage.totals)
  usage.cacheHitRatio = usage.totals.cacheHitRatio

  // Coverage makes an incomplete capture visible in state.json itself, so a
  // summarizer can refuse to compare token totals that silently miss members.
  const expected = expectedUsageMembers(state)
  if (expected.length > 0) {
    const recorded = Object.keys(usage.members)
    const missing = expected.filter((name) => !Object.hasOwn(usage.members, name))
    usage.coverage = { expected, recorded, missing, fromLedger, complete: missing.length === 0 }
  }

  return usage
}

/**
 * Compute run-level reliability and efficiency attribution metrics from blackboard state.
 * Safe and total on null or partial state objects.
 *
 * @param {object|null} [state]
 * @returns {object}
 */
export function computeReliabilityMetrics(state = null) {
  const items = Array.isArray(state?.items) ? state.items : []
  const events = Array.isArray(state?.events) ? state.events : []

  let approvedItems = 0
  let firstPassApproved = 0
  let reworkRounds = 0

  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const reviews = Array.isArray(item.reviews) ? item.reviews : []
    let hadRework = false
    for (const review of reviews) {
      if (!review || review.status !== 'submitted') continue
      if (review.verdict !== 'approve' && review.verdict !== 'approve_with_nits') {
        reworkRounds += 1
        hadRework = true
      }
    }
    if (item.status === 'approved') {
      approvedItems += 1
      if (!hadRework) firstPassApproved += 1
    }
  }

  let stallNudges = 0
  let stallEscalations = 0
  let autoCommits = 0
  let autoPresyncs = 0
  let mergeConflicts = 0
  let hostVerifiedPasses = 0
  let hostVerifiedFailures = 0
  let verifyRuns = 0
  let verifyCacheHits = 0
  let integrationGateRuns = 0

  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const type = event.type
    if (type === 'member/stall-nudge') stallNudges += 1
    else if (type === 'member/stall-escalated') stallEscalations += 1
    else if (type === 'git/auto-commit') autoCommits += 1
    else if (type === 'git/worktree-presynced') autoPresyncs += 1
    else if (type === 'git/worktree-merge-conflict') mergeConflicts += 1
    else if (type === 'git/host-verified') {
      verifyRuns += 1
      const detail = String(event.detail ?? '')
      if (/\bpassed\b/i.test(detail)) hostVerifiedPasses += 1
      else if (/\bfailed\b/i.test(detail)) hostVerifiedFailures += 1
    } else if (type === 'verify/cache-hit') {
      verifyCacheHits += 1
    } else if (type === 'gate/integration-passed' || type === 'gate/integration-failed') {
      integrationGateRuns += 1
    }
  }

  const rawIntegration = state?.integrationGate
  const integrationGate =
    rawIntegration !== null && rawIntegration !== undefined && typeof rawIntegration === 'object'
      ? {
          pass: rawIntegration.pass === true,
          durationMs: Number.isFinite(rawIntegration.durationMs) ? rawIntegration.durationMs : 0,
          ranAt: typeof rawIntegration.ranAt === 'string' && rawIntegration.ranAt.trim().length > 0 ? rawIntegration.ranAt : null,
        }
      : null
  // Orchestrator passes are process-level counters snapshotted at gate/finalize
  // time; reading them from state keeps this function pure and total.
  const rawOrchestratorMetrics = state?.orchestratorMetrics
  const reconcilePasses = Number.isFinite(rawOrchestratorMetrics?.reconcilePasses) ? rawOrchestratorMetrics.reconcilePasses : 0
  const reconcileDurationMs = Number.isFinite(rawOrchestratorMetrics?.reconcileDurationMs) ? rawOrchestratorMetrics.reconcileDurationMs : 0
  const dispatchSuppressed = Number.isFinite(rawOrchestratorMetrics?.dispatchSuppressed) ? rawOrchestratorMetrics.dispatchSuppressed : 0

  return {
    totalItems: items.length,
    approvedItems,
    firstPassApproved,
    firstPassApproveRate: approvedItems > 0 ? Math.round((firstPassApproved / approvedItems) * 10000) / 10000 : null,
    reworkRounds,
    stallNudges,
    stallEscalations,
    autoCommits,
    autoPresyncs,
    mergeConflicts,
    hostVerifiedPasses,
    hostVerifiedFailures,
    verifyRuns,
    verifyCacheHits,
    integrationGateRuns,
    reconcilePasses,
    reconcileDurationMs,
    dispatchSuppressed,
    integrationGate,
  }
}

/**
 * Did the run's token capture include every member the board expected?
 * Prefers the persisted `usage.coverage` (P0); older states are checked
 * against the item owners/reviewers so their gaps are visible too.
 * @returns `{ complete, expected, recorded, missing }` or null when unknown.
 */
// Moved from bench/summarize-ab-runs.mjs so bin/ never imports bench/ (ADR-039).
export function usageCoverage(state) {
  const usage = state?.usage
  if (!usage || typeof usage !== 'object') return null
  // No per-member record at all: coverage is unknown, not incomplete.
  if (!usage.members || typeof usage.members !== 'object') return null
  const recorded = Object.keys(usage.members)
  const expected = Array.isArray(usage.coverage?.expected) ? usage.coverage.expected : expectedUsageMembers(state)
  if (expected.length === 0) return null
  const missing = expected.filter((name) => !recorded.includes(name))
  return { complete: missing.length === 0, expected, recorded, missing }
}
