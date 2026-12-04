/**
 * Authenticated snapshot route for the live Agent Team board.
 *
 * The route is registered inside Connection's Fetch fence, so only the
 * application's own browser principal can read it; the Web view then polls it
 * to render the live board. Responses are derived from the Team board and the
 * native roster; with `routeCaching` on, an unchanged board is answered from
 * the zero-copy state cache or a serialized body cache (ETag/304), and the
 * devkit lookup never writes to the workspace.
 */

import { createRoster } from './roster.js'
import { createHash } from 'node:crypto'

import { SNAPSHOT_VERSION, buildSnapshot } from './dashboard.js'
import { readDevkitSummaryReadOnly } from './devkit.js'
import { settleExpiredProposals } from './workflow.js'

/** Exact Fetch path the Web view polls. Connection requires the `/api/` channel. */
export const SNAPSHOT_PATH = '/api/agent-team-workflow.snapshot'

/** Build one JSON response with the live-fact cache policy. */
function jsonResponse(status, payload, etag = null) {
  const headers = { 'cache-control': 'no-store' }
  if (typeof etag === 'string') headers.etag = etag
  return Response.json(payload, { status, headers })
}

/** Build one response from an already serialized body (no re-encoding). */
function bodyResponse(body, etag = null) {
  const headers = { 'cache-control': 'no-store', 'content-type': 'application/json' }
  if (typeof etag === 'string') headers.etag = etag
  return new Response(body, { status: 200, headers })
}

/** @returns a 400 response for one malformed request. */
function badRequest(message) {
  return jsonResponse(400, { ok: false, error: message })
}

/** @returns a 304 response that reuses the entity tag. */
function notModified(etag) {
  return new Response(null, { status: 304, headers: { etag, 'cache-control': 'no-store' } })
}

/** @returns whether an `If-None-Match` header matches the current strong ETag. */
function etagMatches(header, etag) {
  if (typeof header !== 'string' || header.length === 0) return false
  return header
    .split(',')
    .map((entry) => entry.trim().replace(/^W\//, ''))
    .some((entry) => entry === etag)
}

/** @returns the run's token-ledger entries for the efficiency view (empty when it is off). */
function ledgerFor(usageLedger, settings, teamId, runId) {
  if (settings.boardEfficiency === false || typeof teamId !== 'string') return []
  try {
    return usageLedger?.entries?.(teamId, runId ?? null) ?? []
  } catch {
    return []
  }
}

/** @returns a digest of everything the board response depends on besides `rev`. */
function signatureFor({ sessionId, sections, rev, members, tasks, routing, devkitDigest, ledger = [] }) {
  const memberText = members.map((m) => `${m.name}\u0001${m.role}\u0001${m.status}\u0001${m.context ?? ''}`).join('\u0002')
  const taskText = tasks.map((t) => `${t.id}\u0001${t.revision}\u0001${t.status}\u0001${t.ownerName ?? ''}`).join('\u0002')
  const routingText =
    routing === null
      ? ''
      : Object.keys(routing)
          .sort()
          .map((name) => `${name}\u0001${routing[name]?.calls ?? 0}`)
          .join('\u0002')
  // Ledger samples move the efficiency view's token figures between board revisions.
  const ledgerText = ledger.map((entry) => `${entry.name}\u0001${entry.samples ?? 0}`).sort().join('\u0002')
  return createHash('sha1')
    .update([sessionId, sections, String(rev), memberText, taskText, routingText, devkitDigest, ledgerText].join('\u0003'))
    .digest('hex')
    .slice(0, 12)
}

/** @returns an ETag that changes when the revision or any live input changes. */
function etagFor(sessionId, rev, signature) {
  return `"atw-${sessionId}-${rev}-${signature}"`
}

/** @returns a digest of the read-only devkit summary (or 'none'). */
function devkitDigestOf(summary) {
  if (summary === null || summary === undefined || summary.found !== true) return 'none'
  const modules = Object.keys(summary.modules)
    .sort()
    .map((name) => `${name}:${summary.modules[name]?.entry ?? ''}`)
    .join(',')
  const contracts = summary.contracts.map((contract) => `${contract.id}:${contract.version}`).join(',')
  return `${modules}\u0001${contracts}`
}

/** @returns whether proposal settlement could change this state on read. */
function hasPendingProposals(state) {
  return Array.isArray(state?.proposals) && state.proposals.length > 0
}

/**
 * Register the snapshot route on one Connection service instance.
 * @param options - `{ connection, ctx, roster, store, settings }`.
 * @returns the route disposer.
 */
export function registerDashboardRoute({ connection, ctx, roster = null, store, settings, thinkingRouter = null, usageLedger = null }) {
  roster = roster ?? createRoster({ ctx })
  // One serialized body per session+sections: an unchanged 1.2s poll becomes a
  // bodyless 304, and a cache hit reuses the exact bytes without parsing them.
  const cache = new Map()
  return connection.fetch.register({
    path: SNAPSHOT_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: (request) => handleSnapshotRequest({ request, ctx, roster, store, settings, thinkingRouter, usageLedger, cache }),
  })
}

/**
 * Answer one snapshot request.
 * @param options - request plus the plugin's context, store, and settings.
 * @returns a `Response` that never rejects.
 */
async function handleSnapshotRequest({ request, ctx, roster, store, settings, thinkingRouter = null, usageLedger = null, cache }) {
  try {
    if (request.method !== 'GET') {
      return jsonResponse(405, { ok: false, error: 'the live board snapshot only supports GET' })
    }
    const url = new URL(request.url, 'http://dashboard.invalid')
    const sessionId = url.searchParams.get('session') ?? ''
    if (!/^[A-Za-z0-9._-]{1,160}$/.test(sessionId)) return badRequest('a valid ?session=<sessionId> query parameter is required')
    const sections = url.searchParams.get('sections') === 'core' ? 'core' : 'full'
    const sinceRevRaw = url.searchParams.get('since_rev')
    const sinceRev = sinceRevRaw !== null && /^\d+$/.test(sinceRevRaw) ? Number.parseInt(sinceRevRaw, 10) : null
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) return jsonResponse(404, { ok: false, error: 'that session is not live right now' })

    const diagnostics = { boardSource: 'missing', warnings: [] }
    let membership = null
    try {
      membership = roster.tryMembership(agent) ?? null
    } catch (error) {
      diagnostics.warnings.push(`team membership unavailable: ${messageOf(error)}`)
    }

    const members = []
    const tasks = []
    if (membership !== null) {
      try {
        for (const member of await roster.listMembers(agent)) {
          members.push({ name: member.name, role: member.role, status: member.status, context: member.context })
        }
      } catch (error) {
        diagnostics.warnings.push(`roster unavailable: ${messageOf(error)}`)
      }
      try {
        for (const task of ctx.agentTeams.listTasks(agent)) {
          tasks.push({ id: task.id, revision: task.revision, status: task.status, subject: task.subject, ownerName: task.ownerName ?? null })
        }
      } catch (error) {
        diagnostics.warnings.push(`shared task board unavailable: ${messageOf(error)}`)
      }
    }

    const routeCaching = settings.routeCaching !== false
    const ifNoneMatch = request.headers?.get?.('if-none-match') ?? null
    const cacheKey = `${sessionId}:${sections}`
    const cwd = safeWorkingDir(store, agent)
    const devkitSummary = cwd === null ? null : await readDevkitSummaryReadOnly(cwd).catch(() => null)
    const devkit = devkitSummary !== null && devkitSummary.found === true ? devkitSummary : null
    const devkitDigest = devkitDigestOf(devkitSummary)

    // Zero-copy precheck: the write-through cache holds the last state this
    // process read/wrote. Unless proposals may need settling on read, answer an
    // unchanged board without cloning 300 KB of state.
    const peeked = routeCaching && typeof store.peekCachedState === 'function' ? store.peekCachedState(agent) : null
    if (peeked !== null && !hasPendingProposals(peeked)) {
      const rev = revOf(peeked)
      const peekTeamId = peeked.teamId ?? membership?.root?.id ?? sessionId
      const routing = thinkingRouter?.snapshot?.(peekTeamId) ?? null
      const ledger = ledgerFor(usageLedger, settings, peekTeamId, peeked.runId)
      const signature = signatureFor({ sessionId, sections, rev, members, tasks, routing, devkitDigest, ledger })
      const etag = etagFor(sessionId, rev, signature)
      if (etagMatches(ifNoneMatch, etag)) return notModified(etag)
      const cached = cache.get(cacheKey)
      if (cached !== undefined && cached.signature === signature) {
        // Delta fast path: the caller already saw this revision and nothing
        // else that feeds the board changed; answer without a body.
        if (sinceRev !== null && sinceRev === rev) return jsonResponse(200, { ok: true, rev, unchanged: true, sessionId }, etag)
        return bodyResponse(cached.body, etag)
      }
    }

    let state = null
    try {
      state = await store.readState(agent)
      if (state !== null) {
        // Proposals settle lazily; the board must show the decision without
        // waiting for the next tool call, so settle while snapshotting and
        // persist only when something changed.
        try {
          const settled = settleExpiredProposals(state, { now: new Date().toISOString(), settings: state.settings, members })
          if (settled.length > 0) await store.writeState(agent, state)
        } catch (error) {
          diagnostics.warnings.push(`proposal settlement failed: ${messageOf(error)}`)
        }
      }
    } catch (error) {
      diagnostics.warnings.push(`workflow board unreadable: ${messageOf(error)}`)
    }
    diagnostics.boardSource = state === null ? 'missing' : settings.writeArtifacts ? 'file' : 'memory'

    const rev = revOf(state)
    const routingTeamId = state?.teamId ?? membership?.root?.id ?? sessionId
    const liveRouting = thinkingRouter?.snapshot?.(routingTeamId) ?? null
    const ledger = ledgerFor(usageLedger, settings, routingTeamId, state?.runId)
    const signature = signatureFor({ sessionId, sections, rev, members, tasks, routing: liveRouting, devkitDigest, ledger })
    const etag = routeCaching ? etagFor(sessionId, rev, signature) : null
    if (routeCaching && etagMatches(ifNoneMatch, etag)) return notModified(etag)
    const cached = routeCaching ? cache.get(cacheKey) : undefined
    if (cached !== undefined && cached.signature === signature) {
      // Delta fast path: the caller already saw this revision and nothing else
      // that feeds the board changed; answer without a body.
      if (sinceRev !== null && sinceRev === rev) return jsonResponse(200, { ok: true, rev, unchanged: true, sessionId }, etag)
      return bodyResponse(cached.body, etag)
    }

    const artifacts = artifactPaths({ agent, store, settings, state })
    const snapshot = buildSnapshot({
      state,
      sessionId,
      team: {
        me: membership === null ? null : { name: membership.name, role: membership.role },
        members,
        tasks,
      },
      devkit,
      artifacts,
      routing: liveRouting,
      ledger,
      efficiency: settings.boardEfficiency !== false,
      timeline: settings.boardEfficiencyTimeline !== false,
      now: new Date().toISOString(),
      diagnostics,
    })
    // The request's session id is authoritative: the board's team id is the
    // Lead's session, which would be wrong for a teammate polling its own view.
    const payload = { ok: true, ...snapshot, version: SNAPSHOT_VERSION, sessionId }
    // `sections=core` keeps the board chrome (run/team/counts) but drops the
    // replay panels; clients that render those panels ask for the full view.
    if (sections === 'core' && payload.run !== null && typeof payload.run === 'object') {
      payload.run = { ...payload.run, events: [], collaboration: { open_queue: [], review_invites: [], handoffs_to_me: [], proposals_awaiting_vote: [], questions_to_me: [], proposals_open: [], channel_tail: [] } }
    }
    const body = JSON.stringify(payload)
    if (routeCaching) {
      cache.set(cacheKey, { rev, signature, etag, body })
      if (cache.size > 32) {
        const first = cache.keys().next().value
        if (first !== undefined) cache.delete(first)
      }
    }
    return bodyResponse(body, etag)
  } catch (error) {
    ctx.logger?.warn?.(`agent-team-workflow: live board snapshot failed: ${messageOf(error)}`)
    return jsonResponse(500, { ok: false, error: 'the live board snapshot failed; retry after the next change' })
  }
}

/** @returns the board revision, or 0 when no run exists. */
function revOf(state) {
  return state !== null && Number.isInteger(state.rev) ? state.rev : 0
}

/** @returns the Team working directory, or null when it cannot be resolved. */
function safeWorkingDir(store, agent) {
  try {
    return store.workingDir(agent) || null
  } catch {
    return null
  }
}

/** Collect artifact paths without letting an unresolvable cwd break the response. */
function artifactPaths({ agent, store, settings, state }) {
  const artifacts = { root: null, statePath: null, reportPath: state?.artifacts?.reportPath ?? null }
  try {
    artifacts.root = store.describeRoot(agent)
    artifacts.statePath = settings.writeArtifacts ? store.statePath(agent) : null
  } catch (error) {
    /* a board that cannot resolve its path simply has no artifact links */
  }
  return artifacts
}

/** @returns a short message for any thrown value. */
function messageOf(error) {
  if (error instanceof Error) return error.message
  return String(error)
}
