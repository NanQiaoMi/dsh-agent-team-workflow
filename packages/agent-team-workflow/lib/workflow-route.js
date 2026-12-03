/**
 * Authenticated, read-only workflow catalogue route (docs/44 W3, ADR-035).
 *
 * The board's workflow view fetches it when the view opens (and on refresh,
 * never on the 1.2s poll): the project and config templates a run could name,
 * validated, plus the built-in presets. Same fence as the snapshot route:
 * registered inside Connection's Fetch fence, a live Team session is required,
 * and nothing is written. W4's editor will add a guarded POST here.
 */

import { createHash } from 'node:crypto'

import { createRoster } from './roster.js'
import { listWorkflowTemplates, summarizePresets } from './workflow-library.js'

/** Exact Fetch path the workflow view reads. */
export const WORKFLOWS_PATH = '/api/agent-team-workflow.workflows'

function jsonResponse(status, payload, etag = null) {
  const headers = { 'cache-control': 'no-store' }
  if (typeof etag === 'string') headers.etag = etag
  return Response.json(payload, { status, headers })
}

/** Register the catalogue route on one Connection service. */
export function registerWorkflowRoute({ connection, ctx, roster = null, store, settings }) {
  roster = roster ?? createRoster({ ctx })
  return connection.fetch.register({
    path: WORKFLOWS_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: (request) => handleWorkflowsRequest({ request, ctx, roster, store, settings }),
  })
}

/**
 * Answer one catalogue request; never rejects.
 * @returns `{ ok, enabled, templates, shadowed, presets }` or an error body.
 */
export async function handleWorkflowsRequest({ request, ctx, roster, store, settings }) {
  try {
    if (request.method !== 'GET') return jsonResponse(405, { ok: false, error: 'the workflow catalogue only supports GET' })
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
    const { templates, shadowed } = await listWorkflowTemplates({ settings, artifactRoot })
    const payload = { ok: true, enabled: settings?.customWorkflows === true, templates, shadowed, presets: summarizePresets() }
    const etag = `"wf-${createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16)}"`
    if (request.headers?.get?.('if-none-match') === etag) return new Response(null, { status: 304, headers: { 'cache-control': 'no-store', etag } })
    return jsonResponse(200, payload, etag)
  } catch (error) {
    return jsonResponse(500, { ok: false, error: `workflow catalogue failed: ${error instanceof Error ? error.message : String(error)}` })
  }
}
