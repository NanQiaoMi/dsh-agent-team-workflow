/**
 * Authenticated cross-run history route (docs/44 B3, ADR-037).
 *
 * GET only: the board's history view fetches it when the view opens and on
 * refresh (never on the 1.2s poll). It returns the summary lines of
 * `<artifactRoot>/history.jsonl` (plus its rotation), oldest first. The board
 * never writes history: lines come from the run recorder and from
 * `bin/import-history.mjs`.
 *
 * Same fence as the snapshot and workflow routes: registered inside
 * Connection's Fetch fence, and a live Team session is required.
 */

import { createHash } from 'node:crypto'

import { createRoster } from './roster.js'
import { MAX_HISTORY_LINES, readRunHistory } from './run-history.js'

/** Exact Fetch path the history view reads. */
export const HISTORY_PATH = '/api/agent-team-workflow.history'

function jsonResponse(status, payload, etag = null) {
  const headers = { 'cache-control': 'no-store' }
  if (typeof etag === 'string') headers.etag = etag
  return Response.json(payload, { status, headers })
}

/** Register the history route on one Connection service. */
export function registerHistoryRoute({ connection, ctx, roster = null, store, settings }) {
  roster = roster ?? createRoster({ ctx })
  return connection.fetch.register({
    path: HISTORY_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: (request) => handleHistoryRequest({ request, ctx, roster, store, settings }),
  })
}

/**
 * Answer one history request; never rejects.
 * @returns `{ ok, enabled, entries, skipped, total, cap }` or an error body.
 */
export async function handleHistoryRequest({ request, ctx, roster, store, settings }) {
  try {
    if (request.method !== 'GET') return jsonResponse(405, { ok: false, error: 'the run history supports GET only' })
    const url = new URL(request.url, 'http://dashboard.invalid')
    const sessionId = url.searchParams.get('session') ?? ''
    if (!/^[A-Za-z0-9._-]{1,160}$/.test(sessionId)) return jsonResponse(400, { ok: false, error: 'a valid ?session=<sessionId> query parameter is required' })
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) return jsonResponse(404, { ok: false, error: 'that session is not live right now' })
    let membership = null
    try {
      membership = roster.tryMembership(agent) ?? null
    } catch {
      membership = null
    }
    if (membership === null) return jsonResponse(400, { ok: false, error: 'that session is not a Team member' })
    let artifactRoot = null
    try {
      artifactRoot = store.artifactRoot(agent)
    } catch {
      artifactRoot = null
    }
    const history = await readRunHistory(artifactRoot)
    const enabled = settings?.runHistory === true
    const etag = `"hist-${createHash('sha256').update(`${enabled}|${history.stamp}`).digest('hex').slice(0, 16)}"`
    if (request.headers?.get?.('if-none-match') === etag) return new Response(null, { status: 304, headers: { 'cache-control': 'no-store', etag } })
    return jsonResponse(200, { ok: true, enabled, entries: history.entries, skipped: history.skipped, total: history.total, cap: MAX_HISTORY_LINES }, etag)
  } catch (error) {
    return jsonResponse(500, { ok: false, error: `run history failed: ${error instanceof Error ? error.message : String(error)}` })
  }
}
