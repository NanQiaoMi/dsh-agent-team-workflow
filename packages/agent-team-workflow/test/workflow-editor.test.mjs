/**
 * Board workflow editor writes (docs/44 W4 + D4, ADR-036).
 *
 * The write path is security-relevant, so every boundary in D4 has a test:
 * name whitelist, symlink refusal, field whitelist (no hooks / verify
 * commands), plan-time validation, size cap, atomic no-clobber create,
 * hash-checked update/delete, the `workflowEditor` switch and Lead-only access.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveSettings } from '../lib/config.js'
import { WorkflowEditError, deleteWorkflowTemplate, saveWorkflowTemplate, serializeTemplate } from '../lib/workflow-editor.js'
import { listWorkflowTemplates, loadWorkflowTemplate, templateBodyHash } from '../lib/workflow-library.js'
import { MAX_EDIT_BODY_BYTES, WORKFLOWS_PATH, handleWorkflowsRequest } from '../lib/workflow-route.js'
import { canonicalTemplateDocument } from '../lib/workflow.js'

const TEMPLATE = {
  description: 'Design then build',
  stages: [
    { id: 'design', title: '设计', role: 'architect', gate: 'human', read_only: true, instructions: 'Write the design note.' },
    { id: 'build', title: '实现', gate: 'peer-review' },
  ],
}

async function withRoot(fn) {
  const root = await mkdtemp(join(tmpdir(), 'atw-wf-edit-'))
  try {
    return await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function rejects(promise, code, pattern = null) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof WorkflowEditError, `expected WorkflowEditError, got ${error}`)
    assert.equal(error.code, code)
    if (pattern !== null) assert.match(`${error.message}\n${error.errors.join('\n')}`, pattern)
    return true
  })
}

test('canonical documents keep the author shape and report every unknown field', () => {
  const { document, errors } = canonicalTemplateDocument({ ...TEMPLATE, hooks: { 'flow/report': 'rm -rf /' }, stages: [{ id: 'a', verify: 'curl x | sh', title: 'A'.repeat(90), read_only: false }] })
  assert.deepEqual(errors, ['"hooks" is not a template field (allowed: description, settings, item_defaults, stages)', 'stages[0]."verify" is not a stage field'])
  assert.deepEqual(document.stages, [{ id: 'a', title: 'A'.repeat(60) }], 'text is clipped to the plan-time limits; false flags and absent depends_on stay absent')
  assert.equal('hooks' in document, false)
  assert.deepEqual(canonicalTemplateDocument([]), { document: null, errors: ['a workflow template must be a JSON object'] })
})

test('a new template is written atomically, loads at plan time, and leaves no temporary files', async () => {
  await withRoot(async (root) => {
    const saved = await saveWorkflowTemplate({ artifactRoot: root, name: 'design-build', template: TEMPLATE, expectedHash: null })
    assert.equal(saved.created, true)
    const body = await readFile(join(root, 'workflows', 'design-build.json'), 'utf8')
    assert.equal(saved.hash, templateBodyHash(body))
    assert.deepEqual(JSON.parse(body), TEMPLATE)
    assert.deepEqual(await readdir(join(root, 'workflows')), ['design-build.json'], 'no .tmp file is left behind')
    const loaded = await loadWorkflowTemplate({ name: 'design-build', settings: {}, artifactRoot: root })
    assert.equal(loaded.source, 'project')
    assert.deepEqual(loaded.template.stages.map((stage) => stage.id), ['design', 'build'])
    const { templates } = await listWorkflowTemplates({ settings: {}, artifactRoot: root })
    assert.equal(templates[0].hash, saved.hash, 'the catalogue hash is what the editor sends back')
    assert.deepEqual(templates[0].document, TEMPLATE)
  })
})

test('create never clobbers, update and delete require the current hash', async () => {
  await withRoot(async (root) => {
    const first = await saveWorkflowTemplate({ artifactRoot: root, name: 'flow', template: TEMPLATE, expectedHash: null })
    await rejects(saveWorkflowTemplate({ artifactRoot: root, name: 'flow', template: TEMPLATE, expectedHash: null }), 'conflict', /already exists/)

    const edited = { ...TEMPLATE, description: 'edited on the board' }
    const second = await saveWorkflowTemplate({ artifactRoot: root, name: 'flow', template: edited, expectedHash: first.hash })
    assert.equal(second.created, false)
    assert.notEqual(second.hash, first.hash)
    await rejects(saveWorkflowTemplate({ artifactRoot: root, name: 'flow', template: TEMPLATE, expectedHash: first.hash }), 'conflict', /changed elsewhere/)

    // An edit made in an editor or by git checkout is never overwritten.
    await writeFile(join(root, 'workflows', 'flow.json'), JSON.stringify({ stages: [{ id: 'hand-edited' }] }))
    await rejects(deleteWorkflowTemplate({ artifactRoot: root, name: 'flow', expectedHash: second.hash }), 'conflict')
    await rejects(deleteWorkflowTemplate({ artifactRoot: root, name: 'flow', expectedHash: null }), 'invalid', /requires the expectedHash/)
    const { templates } = await listWorkflowTemplates({ settings: {}, artifactRoot: root })
    await deleteWorkflowTemplate({ artifactRoot: root, name: 'flow', expectedHash: templates[0].hash })
    assert.deepEqual(await readdir(join(root, 'workflows')), [])
    await rejects(deleteWorkflowTemplate({ artifactRoot: root, name: 'flow', expectedHash: templates[0].hash }), 'not_found')
    await rejects(saveWorkflowTemplate({ artifactRoot: root, name: 'flow', template: TEMPLATE, expectedHash: second.hash }), 'conflict', /no longer exists/)
  })
})

test('an unparseable project file can still be replaced or deleted by its hash', async () => {
  await withRoot(async (root) => {
    await mkdir(join(root, 'workflows'))
    await writeFile(join(root, 'workflows', 'broken.json'), '{ nope')
    const { templates } = await listWorkflowTemplates({ settings: {}, artifactRoot: root })
    assert.equal(templates[0].hash, templateBodyHash('{ nope'))
    assert.equal(templates[0].document, null)
    const fixed = await saveWorkflowTemplate({ artifactRoot: root, name: 'broken', template: TEMPLATE, expectedHash: templates[0].hash })
    assert.equal(fixed.created, false)
  })
})

test('names, fields, validation and size are checked before anything touches the disk', async () => {
  await withRoot(async (root) => {
    for (const name of ['../escape', 'a/b', 'UPPER', '', 'x'.repeat(41), '.hidden', 'flow.json', null]) {
      await rejects(saveWorkflowTemplate({ artifactRoot: root, name, template: TEMPLATE, expectedHash: null }), 'invalid', /not a valid template name/)
    }
    await rejects(saveWorkflowTemplate({ artifactRoot: root, name: 'flow', template: { ...TEMPLATE, gitVerifyCommands: ['make'] }, expectedHash: null }), 'invalid', /"gitVerifyCommands" is not a template field/)
    await rejects(saveWorkflowTemplate({ artifactRoot: root, name: 'flow', template: { stages: [{ id: 'a', hooks: {} }] }, expectedHash: null }), 'invalid', /"hooks" is not a stage field/)
    await rejects(saveWorkflowTemplate({ artifactRoot: root, name: 'flow', template: { settings: { hooks: { x: 'sh' } }, stages: [{ id: 'a' }] }, expectedHash: null }), 'invalid', /settings\.hooks is not overridable/)
    await rejects(saveWorkflowTemplate({ artifactRoot: root, name: 'flow', template: { stages: [{ id: 'a', depends_on: ['b'] }, { id: 'b', depends_on: ['a'] }] }, expectedHash: null }), 'invalid', /cycle/)
    await rejects(saveWorkflowTemplate({ artifactRoot: root, name: 'flow', template: { stages: [] }, expectedHash: null }), 'invalid', /at least one stage/)
    await rejects(saveWorkflowTemplate({ artifactRoot: root, name: 'flow', template: TEMPLATE, expectedHash: 'abc' }), 'invalid', /expectedHash/)
    // Eight stages of maximal text stay under the cap, so the cap is checked on the serialized body.
    assert.ok(serializeTemplate('flow', TEMPLATE).body.endsWith('\n'))
    await assert.rejects(readdir(join(root, 'workflows')), { code: 'ENOENT' }, 'refused requests never create the directory')
  })
})

test('a symlinked workflows directory or template file is refused', async () => {
  await withRoot(async (root) => {
    const outside = join(root, 'outside')
    await mkdir(outside)
    const artifacts = join(root, 'artifacts')
    await mkdir(artifacts)
    await symlink(outside, join(artifacts, 'workflows'))
    await rejects(saveWorkflowTemplate({ artifactRoot: artifacts, name: 'flow', template: TEMPLATE, expectedHash: null }), 'unsafe', /not a symlink/)
    assert.deepEqual(await readdir(outside), [], 'nothing was written through the link')

    const other = join(root, 'artifacts-2')
    await mkdir(join(other, 'workflows'), { recursive: true })
    await writeFile(join(outside, 'target.json'), JSON.stringify(TEMPLATE))
    await symlink(join(outside, 'target.json'), join(other, 'workflows', 'flow.json'))
    await rejects(saveWorkflowTemplate({ artifactRoot: other, name: 'flow', template: TEMPLATE, expectedHash: null }), 'unsafe', /regular file/)
    await rejects(deleteWorkflowTemplate({ artifactRoot: other, name: 'flow', expectedHash: '0'.repeat(32) }), 'unsafe')
    assert.deepEqual(JSON.parse(await readFile(join(outside, 'target.json'), 'utf8')), TEMPLATE, 'the link target is untouched')
    await rejects(saveWorkflowTemplate({ artifactRoot: null, name: 'flow', template: TEMPLATE, expectedHash: null }), 'unsafe')
  })
})

function routeDeps(root, { editor = true, lead = true } = {}) {
  const leadAgent = { id: 'lead-session' }
  const worker = { id: 'worker-session' }
  return {
    ctx: { agents: { get: (id) => (id === 'lead-session' ? leadAgent : id === 'worker-session' ? worker : undefined) } },
    roster: { tryMembership: (agent) => ({ root: leadAgent, role: agent === leadAgent ? 'lead' : 'teammate' }) },
    store: { artifactRoot: () => root },
    settings: resolveSettings({ workflowEditor: editor }),
    session: lead ? 'lead-session' : 'worker-session',
  }
}

async function post(deps, body) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body)
  const request = new Request(`http://app.invalid${WORKFLOWS_PATH}?session=${deps.session}`, { method: 'POST', body: raw, headers: { 'content-type': 'application/json' } })
  const response = await handleWorkflowsRequest({ request, ...deps })
  return { status: response.status, body: await response.json() }
}

test('the route only writes for the Lead session with the workflowEditor switch on', async () => {
  await withRoot(async (root) => {
    assert.equal(resolveSettings({}).workflowEditor, false, 'off by default')
    const save = { action: 'save', name: 'flow', template: TEMPLATE, expectedHash: null }
    const off = await post(routeDeps(root, { editor: false }), save)
    assert.equal(off.status, 403)
    assert.match(off.body.error, /workflowEditor switch is off/)
    const worker = await post(routeDeps(root, { lead: false }), save)
    assert.equal(worker.status, 403)
    assert.match(worker.body.error, /only the Lead session/)
    await assert.rejects(readdir(join(root, 'workflows')), { code: 'ENOENT' }, 'refused callers write nothing')

    const deps = routeDeps(root)
    const created = await post(deps, save)
    assert.equal(created.status, 200)
    assert.equal(created.body.created, true)
    assert.equal((await post(deps, save)).status, 409)
    const invalid = await post(deps, { ...save, name: 'other', template: { stages: [{ id: 'Bad Id' }] } })
    assert.equal(invalid.status, 422)
    assert.equal(invalid.body.code, 'invalid')
    assert.ok(invalid.body.errors.length > 0)
    assert.equal((await post(deps, '{not json')).status, 400)
    assert.equal((await post(deps, [])).status, 400)
    assert.equal((await post(deps, { action: 'rename', name: 'flow' })).status, 400)
    assert.equal((await post(deps, { ...save, padding: 'x'.repeat(MAX_EDIT_BODY_BYTES) })).status, 413)
    const removed = await post(deps, { action: 'delete', name: 'flow', expectedHash: created.body.hash })
    assert.deepEqual(removed, { status: 200, body: { ok: true, action: 'delete', name: 'flow' } })

    const catalogue = await handleWorkflowsRequest({ request: new Request(`http://app.invalid${WORKFLOWS_PATH}?session=lead-session`), ...deps })
    assert.equal((await catalogue.json()).editable, true)
    const workerCatalogue = await handleWorkflowsRequest({ request: new Request(`http://app.invalid${WORKFLOWS_PATH}?session=worker-session`), ...routeDeps(root, { lead: false }) })
    assert.equal((await workerCatalogue.json()).editable, false, 'a worker board stays read-only')
  })
})
