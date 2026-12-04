/**
 * Read-only workflow view (docs/44 W3, ADR-035): the snapshot's run pipeline
 * progress, the template catalogue, and the authenticated catalogue route.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { WORKFLOW_PRESET_NAMES, resolveSettings } from '../lib/config.js'
import { buildSnapshot } from '../lib/dashboard.js'
import { MAX_WORKFLOW_PARENTS, buildRunWorkflow } from '../lib/dashboard/workflow.js'
import * as W from '../lib/workflow.js'
import { listWorkflowTemplates, summarizePresets } from '../lib/workflow-library.js'
import { WORKFLOWS_PATH, handleWorkflowsRequest, registerWorkflowRoute } from '../lib/workflow-route.js'

const TEMPLATE = {
  description: 'Design, build, verify',
  stages: [
    { id: 'design', title: '设计', role: 'architect', gate: 'human', read_only: true },
    { id: 'implement', title: '实现', gate: 'peer-review' },
    { id: 'verify', title: '验证', role: 'verifier', gate: 'host-verify', read_only: true },
  ],
}

/** A run planned through TEMPLATE with two parents in different stages. */
function runState() {
  const { template } = W.normalizeWorkflowTemplate(TEMPLATE, 'dbv')
  const base = { owner: 'worker-a', blockedBy: [], reviewers: ['rev'], writeScopes: [], definitionOfDone: [], assignment: 'lead', complexity: 'normal', reviewDepth: 'auto' }
  const { items } = W.expandWorkflowTemplate(template, [
    { ...base, id: 'fix', subject: 'Fix normalize' },
    { ...base, id: 'docs', subject: 'Docs', blockedBy: ['fix'] },
  ])
  const byId = Object.fromEntries(items.map((item) => [item.id, item]))
  byId['fix.design'].status = 'approved'
  byId['fix.implement'].status = 'in_review'
  return { runId: 'run-wf', createdAt: '2026-12-03T10:00:00.000Z', items, workflow: { name: 'dbv', source: 'project', path: '/x/workflows/dbv.json', template } }
}

test('the run pipeline folds stage items into per-stage counts and per-parent rows', () => {
  const view = buildRunWorkflow(runState())
  assert.equal(view.name, 'dbv')
  assert.equal(view.source, 'project')
  assert.equal(view.description, 'Design, build, verify')
  assert.deepEqual(view.stages.map((stage) => [stage.id, stage.gate, stage.dependsOn]), [
    ['design', 'human', []],
    ['implement', 'peer-review', ['design']],
    ['verify', 'host-verify', ['implement']],
  ])
  assert.deepEqual(view.stages[0].counts, { pending: 1, running: 0, in_review: 0, changes_requested: 0, approved: 1, escalated: 0 })
  assert.equal(view.stages[1].counts.in_review, 1)
  assert.deepEqual(view.parents.map((row) => [row.id, row.subject, row.done, row.current]), [
    ['fix', 'Fix normalize', 1, 'implement'],
    ['docs', 'Docs', 0, 'design'],
  ])
  assert.deepEqual(view.parents[0].stages.implement, { status: 'in_review', itemId: 'fix.implement', owner: 'worker-a' })
  assert.equal(view.truncated, false)
})

test('a run without a template, or with a malformed one, has no workflow block', () => {
  assert.equal(buildRunWorkflow(null), null)
  assert.equal(buildRunWorkflow({ items: [] }), null)
  assert.equal(buildRunWorkflow({ workflow: { name: 'x', template: { stages: 'nope' } } }), null)
  const odd = runState()
  odd.items.push(null, { id: 'stray', workflowStage: { stage: 'unknown', parent: 'fix' } }, { id: 'orphan', workflowStage: { stage: 'design', parent: '' } })
  assert.equal(buildRunWorkflow(odd).parents.length, 2, 'unknown stages and orphans are skipped')
  assert.equal(buildSnapshot({ state: { runId: 'r', items: [] }, team: {} }).run.workflow, null)
  assert.equal(buildSnapshot({ state: runState(), team: {} }).run.workflow.stages.length, 3)
})

test('parent rows are capped so a large plan cannot bloat the snapshot', () => {
  const state = runState()
  const { template } = state.workflow
  const base = { owner: 'w', blockedBy: [], reviewers: [], writeScopes: [], definitionOfDone: [], assignment: 'lead', complexity: 'normal', reviewDepth: 'auto' }
  state.items = W.expandWorkflowTemplate(template, Array.from({ length: MAX_WORKFLOW_PARENTS + 3 }, (_, index) => ({ ...base, id: `i${index}`, subject: `item ${index}` }))).items
  const view = buildRunWorkflow(state)
  assert.equal(view.parents.length, MAX_WORKFLOW_PARENTS)
  assert.equal(view.truncated, true)
})

async function withProject(files, fn) {
  const root = await mkdtemp(join(tmpdir(), 'atw-wf-view-'))
  try {
    await mkdir(join(root, 'workflows'), { recursive: true })
    for (const [name, body] of Object.entries(files)) await writeFile(join(root, 'workflows', name), body)
    return await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('the catalogue lists project then config templates, reports invalid ones, and never throws', async () => {
  await withProject(
    {
      'dbv.json': JSON.stringify(TEMPLATE),
      'broken.json': '{ not json',
      'bad-gate.json': JSON.stringify({ stages: [{ id: 'a', gate: 'vote' }] }),
      'Not_Valid.json': JSON.stringify(TEMPLATE),
      'notes.txt': 'ignored',
    },
    async (root) => {
      const settings = { workflows: { dbv: { stages: [{ id: 'x' }] }, 'review-only': { stages: [{ id: 'review', gate: 'human' }] } } }
      const { templates, shadowed, shadowedBuiltin } = await listWorkflowTemplates({ settings, artifactRoot: root })
      assert.deepEqual(templates.map((entry) => [entry.name, entry.source, entry.valid]), [
        ['bad-gate', 'project', false],
        ['broken', 'project', false],
        ['dbv', 'project', true],
        ['review-only', 'config', true],
        ...WORKFLOW_PRESET_NAMES.map((name) => [name, 'builtin', true]),
      ])
      assert.deepEqual(shadowedBuiltin, [])
      assert.deepEqual(shadowed, ['dbv'], 'the project file wins over the config entry of the same name')
      const dbv = templates.find((entry) => entry.name === 'dbv')
      assert.deepEqual(dbv.stages.map((stage) => [stage.id, stage.gate, stage.readOnly]), [['design', 'human', true], ['implement', 'peer-review', false], ['verify', 'host-verify', true]])
      assert.match(templates[0].errors[0], /gate "vote"/)
      assert.match(templates[1].errors[0], /not valid JSON/)
    },
  )
  const missing = await listWorkflowTemplates({ settings: {}, artifactRoot: join(tmpdir(), 'atw-no-such-dir-w3') })
  assert.deepEqual(missing.templates.map((entry) => entry.source), WORKFLOW_PRESET_NAMES.map(() => 'builtin'), 'the built-ins are always listed')
  assert.deepEqual((await listWorkflowTemplates({ settings: null, artifactRoot: null })).templates.length, WORKFLOW_PRESET_NAMES.length)
})

test('presets are summarized read-only, in their declared order', () => {
  const presets = summarizePresets()
  assert.deepEqual(presets.map((preset) => preset.name), [...WORKFLOW_PRESET_NAMES])
  const fast = presets.find((preset) => preset.name === 'fast-path')
  assert.equal(fast.settings.fastPath, true)
  fast.settings.maxReviewRounds = 99
  assert.notEqual(summarizePresets().find((preset) => preset.name === 'fast-path').settings.maxReviewRounds, 99, 'a summary is a copy')
})

function routeDeps(root, { live = true, member = true, settings = resolveSettings({ customWorkflows: true }) } = {}) {
  const agent = { id: 'lead-session' }
  return {
    ctx: { agents: { get: (id) => (live && id === 'lead-session' ? agent : undefined) } },
    roster: { tryMembership: () => (member ? { root: agent, role: 'lead' } : null) },
    store: { artifactRoot: () => root },
    settings,
  }
}

const get = (query, headers = {}) => new Request(`http://app.invalid${WORKFLOWS_PATH}${query}`, { headers })

test('the catalogue route is session-checked and answers 304 when unchanged', async () => {
  await withProject({ 'dbv.json': JSON.stringify(TEMPLATE) }, async (root) => {
    const deps = routeDeps(root)
    const registered = []
    registerWorkflowRoute({ connection: { fetch: { register: (entry) => registered.push(entry) } }, ...deps })
    assert.equal(registered[0].path, WORKFLOWS_PATH)
    assert.deepEqual(registered[0].methods, ['GET', 'POST'])

    const ok = await handleWorkflowsRequest({ request: get('?session=lead-session'), ...deps })
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get('cache-control'), 'no-store')
    const body = await ok.json()
    assert.equal(body.ok, true)
    assert.equal(body.enabled, true)
    assert.deepEqual(body.templates.map((entry) => entry.name), ['dbv', ...WORKFLOW_PRESET_NAMES])
    assert.deepEqual(body.shadowedBuiltin, [])
    assert.equal(body.presets.length, WORKFLOW_PRESET_NAMES.length)

    const etag = ok.headers.get('etag')
    const again = await handleWorkflowsRequest({ request: get('?session=lead-session', { 'if-none-match': etag }), ...deps })
    assert.equal(again.status, 304)

    const off = await handleWorkflowsRequest({ request: get('?session=lead-session'), ...routeDeps(root, { settings: resolveSettings({}) }) })
    assert.equal((await off.json()).enabled, false, 'the switch is reported, the catalogue is still readable')

    assert.equal(body.editable, false, 'the editor switch is off by default')
    const put = await handleWorkflowsRequest({ request: new Request(`http://app.invalid${WORKFLOWS_PATH}?session=lead-session`, { method: 'PUT', body: '{}' }), ...deps })
    assert.equal(put.status, 405)
    assert.equal((await handleWorkflowsRequest({ request: get('?session=../etc'), ...deps })).status, 400)
    assert.equal((await handleWorkflowsRequest({ request: get(''), ...deps })).status, 400)
    assert.equal((await handleWorkflowsRequest({ request: get('?session=lead-session'), ...routeDeps(root, { live: false }) })).status, 404)
    assert.equal((await handleWorkflowsRequest({ request: get('?session=lead-session'), ...routeDeps(root, { member: false }) })).status, 400)
  })
})
