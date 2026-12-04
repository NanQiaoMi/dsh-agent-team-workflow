/**
 * Authenticated workflow catalogue route (docs/44 W3 ADR-035, W4 ADR-036).
 *
 * GET: the board's workflow view fetches it when the view opens (and on
 * refresh, never on the 1.2s poll): the project and config templates a run
 * could name (project, config, then the built-in settings-only templates,
 * ADR-043), validated, plus the built-in presets in their legacy shape.
 *
 * POST (W4 editor): save or delete one project template. Refused unless the
 * `workflowEditor` switch is on and the caller is the Team's Lead session; the
 * write itself is confined by `lib/workflow-editor.js`.
 *
 * Same fence as the snapshot route: registered inside Connection's Fetch
 * fence, and a live Team session is required.
 */

import { createHash } from 'node:crypto'

import { createRoster } from './roster.js'
import { WorkflowEditError, deleteWorkflowTemplate, saveWorkflowTemplate } from './workflow-editor.js'
import { listWorkflowTemplates, summarizePresets } from './workflow-library.js'

/** Exact Fetch path the workflow view reads and the editor writes. */
export const WORKFLOWS_PATH = '/api/agent-team-workflow.workflows'

/** Largest editor request body (a template is at most 32 KB once stored). */
export const MAX_EDIT_BODY_BYTES = 64 * 1024

const EDIT_STATUS = { invalid: 422, conflict: 409, not_found: 404, unsafe: 403 }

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
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: (request) => handleWorkflowsRequest({ request, ctx, roster, store, settings }),
  })
}

/**
 * Answer one catalogue or editor request; never rejects.
 * @returns GET: `{ ok, enabled, editable, templates, shadowed, shadowedBuiltin, presets }`;
 *   POST: `{ ok, action, name, hash? }`; or an error body.
 */
export async function handleWorkflowsRequest({ request, ctx, roster, store, settings }) {
  try {
    if (request.method !== 'GET' && request.method !== 'POST') return jsonResponse(405, { ok: false, error: 'the workflow catalogue supports GET and POST only' })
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
    // Only the Team's root (the Lead's own session) may edit: a worker must not
    // rewrite the rules of the run it is working in.
    const isLead = membership.root === agent
    const editable = settings?.workflowEditor === true && isLead
    if (request.method === 'POST') {
      if (settings?.workflowEditor !== true) return jsonResponse(403, { ok: false, error: 'the workflowEditor switch is off; templates are read-only on the board' })
      if (!isLead) return jsonResponse(403, { ok: false, error: 'only the Lead session can edit workflow templates' })
      return await handleEdit(request, artifactRoot)
    }
    const { templates, shadowed, shadowedBuiltin } = await listWorkflowTemplates({ settings, artifactRoot })
    const payload = { ok: true, enabled: settings?.customWorkflows === true, editable, templates, shadowed, shadowedBuiltin, presets: summarizePresets() }
    const etag = `"wf-${createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16)}"`
    if (request.headers?.get?.('if-none-match') === etag) return new Response(null, { status: 304, headers: { 'cache-control': 'no-store', etag } })
    return jsonResponse(200, payload, etag)
  } catch (error) {
    return jsonResponse(500, { ok: false, error: `workflow catalogue failed: ${error instanceof Error ? error.message : String(error)}` })
  }
}

/** Apply one editor change: `{ action: 'save' | 'delete', name, template?, expectedHash }`. */
async function handleEdit(request, artifactRoot) {
  const text = await request.text()
  if (Buffer.byteLength(text, 'utf8') > MAX_EDIT_BODY_BYTES) return jsonResponse(413, { ok: false, error: `the request body must be at most ${MAX_EDIT_BODY_BYTES} bytes` })
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return jsonResponse(400, { ok: false, error: 'the request body must be JSON' })
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return jsonResponse(400, { ok: false, error: 'the request body must be a JSON object' })
  const expectedHash = body.expectedHash === undefined ? null : body.expectedHash
  try {
    if (body.action === 'save') {
      const saved = await saveWorkflowTemplate({ artifactRoot, name: body.name, template: body.template, expectedHash })
      return jsonResponse(200, { ok: true, action: 'save', name: saved.name, hash: saved.hash, created: saved.created })
    }
    if (body.action === 'delete') {
      const deleted = await deleteWorkflowTemplate({ artifactRoot, name: body.name, expectedHash })
      return jsonResponse(200, { ok: true, action: 'delete', name: deleted.name })
    }
    return jsonResponse(400, { ok: false, error: 'action must be "save" or "delete"' })
  } catch (error) {
    if (error instanceof WorkflowEditError) return jsonResponse(EDIT_STATUS[error.code] ?? 400, { ok: false, code: error.code, error: error.message, errors: error.errors })
    throw error
  }
}
