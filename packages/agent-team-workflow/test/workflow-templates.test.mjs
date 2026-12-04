/**
 * Custom workflow templates (docs/44 W1–W2, ADR-033): a named template expands
 * every planned item into one engine item per stage, chained by blockedBy, and
 * each stage's gate decides how that item is approved.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { BUILTIN_WORKFLOWS, WORKFLOW_PRESETS, WORKFLOW_PRESET_NAMES, isBuiltinWorkflow, resolveSettings, runSettings } from '../lib/config.js'
import { buildRunWorkflow } from '../lib/dashboard/workflow.js'
import { buildPolicy, renderWorkerBrief } from '../lib/protocol.js'
import { createStore } from '../lib/store.js'
import { buildTools } from '../lib/tools.js'
import * as W from '../lib/workflow.js'
import { serializeTemplate } from '../lib/workflow-editor.js'
import { loadWorkflowTemplate, MAX_TEMPLATE_BYTES, workflowTemplatePath } from '../lib/workflow-library.js'
import { bridgeTeam } from './support/team-bridge.mjs'

const NOW = '2026-12-03T00:00:00.000Z'
const VERIFY = 'node --test test/*.test.mjs'

/** design (Lead confirms) → implement (peer review) → verify (host verify). */
const DESIGN_BUILD_VERIFY = {
  description: 'Design, build, then verify on the host',
  settings: { maxReviewRounds: 1 },
  stages: [
    { id: 'design', title: '设计', role: 'architect', gate: 'human', read_only: true, instructions: 'Write the design note in the report.' },
    { id: 'implement', title: '实现', gate: 'peer-review' },
    { id: 'verify', title: '验证', role: 'verifier', gate: 'host-verify', read_only: true, definition_of_done: ['all checks pass on the host'] },
  ],
}

const FIXTURE_ITEMS = [
  { id: 'fix-normalize', subject: 'Fix normalize', owner: 'worker-a', reviewers: ['reviewer'], write_scopes: ['src/normalize.js'], definition_of_done: ['fixed'] },
  { id: 'add-summarize', subject: 'Add summarize', owner: 'worker-b', reviewers: ['reviewer'], write_scopes: ['src/summarize.js'], definition_of_done: ['added'] },
  { id: 'docs-api', subject: 'Docs', owner: 'worker-a', reviewers: ['reviewer'], write_scopes: ['README.md'], blocked_by: ['fix-normalize', 'add-summarize'], definition_of_done: ['documented'] },
]

function normalized(raw = DESIGN_BUILD_VERIFY, name = 'design-build-verify') {
  const { template, errors } = W.normalizeWorkflowTemplate(raw, name)
  assert.deepEqual(errors, [])
  return template
}

test('a template normalizes with a default stage chain and rejects bad input with every reason', () => {
  const template = normalized()
  assert.deepEqual(template.stages.map((stage) => [stage.id, stage.gate, stage.dependsOn]), [
    ['design', 'human', []],
    ['implement', 'peer-review', ['design']],
    ['verify', 'host-verify', ['implement']],
  ])
  assert.deepEqual(template.settings, { maxReviewRounds: 1 })

  const bad = W.normalizeWorkflowTemplate({
    settings: { maxReviewRounds: 0, gitVerifyCommands: ['rm -rf /'] },
    stages: [
      { id: 'a', gate: 'vote' },
      { id: 'b', depends_on: ['c'] },
      { id: 'a', owner: 'lead' },
    ],
  }, 'Bad Name')
  assert.equal(bad.template, null)
  for (const reason of [/workflow name "Bad Name"/, /settings.maxReviewRounds/, /settings.gitVerifyCommands is not overridable/, /gate "vote"/, /unknown stage "c"/, /stage id "a" is repeated/, /owner "lead"/]) {
    assert.ok(bad.errors.some((error) => reason.test(error)), `missing error ${reason}`)
  }
  const cycle = W.normalizeWorkflowTemplate({ stages: [{ id: 'a', depends_on: ['b'] }, { id: 'b', depends_on: ['a'] }] }, 'loop')
  assert.ok(cycle.errors.includes('stages depend on each other in a cycle'))
  const tooMany = W.normalizeWorkflowTemplate({ stages: Array.from({ length: W.MAX_WORKFLOW_STAGES + 1 }, (_, i) => ({ id: `s${i}` })) }, 'long')
  assert.ok(tooMany.errors.some((error) => /at most 8 are allowed/.test(error)))
  assert.equal(W.normalizeWorkflowTemplate(null, 'x').template, null)
})

test('expansion chains stages within an item and links items through their last stages', () => {
  const items = FIXTURE_ITEMS.map((raw, index) => ({ ...raw, writeScopes: raw.write_scopes, blockedBy: raw.blocked_by ?? [], definitionOfDone: raw.definition_of_done, assignment: 'lead', complexity: 'normal', reviewDepth: 'auto', role: 'implementer', index }))
  const { items: out, settings } = W.expandWorkflowTemplate(normalized(), items)
  assert.deepEqual(settings, { maxReviewRounds: 1 })
  assert.equal(out.length, 9)
  const byId = Object.fromEntries(out.map((entry) => [entry.id, entry]))
  const design = byId['fix-normalize.design']
  assert.equal(design.owner, 'architect', 'a non-implementer stage is owned by its role')
  assert.equal(design.subject, '设计: Fix normalize')
  assert.deepEqual(design.reviewers, ['lead'], 'a human gate is confirmed by the Lead')
  assert.equal(design.needsReview, true)
  assert.deepEqual(design.writeScopes, [], 'read-only stage')
  assert.deepEqual(design.workflowStage, { workflow: 'design-build-verify', stage: 'design', title: '设计', gate: 'human', parent: 'fix-normalize', instructions: 'Write the design note in the report.' })
  const implement = byId['fix-normalize.implement']
  assert.equal(implement.owner, 'worker-a')
  assert.deepEqual(implement.reviewers, ['reviewer'])
  assert.deepEqual(implement.blockedBy, ['fix-normalize.design'])
  assert.deepEqual(implement.writeScopes, ['src/normalize.js'])
  const verify = byId['fix-normalize.verify']
  assert.equal(verify.owner, 'verifier')
  assert.equal(verify.needsReview, false)
  assert.equal(verify.requireHostVerify, true)
  assert.deepEqual(verify.reviewers, [])
  assert.deepEqual(verify.definitionOfDone, ['all checks pass on the host', 'fixed'])
  assert.deepEqual(byId['docs-api.design'].blockedBy, ['fix-normalize.verify', 'add-summarize.verify'], 'downstream items wait for the upstream last stage')
})

test('the library prefers the project file, refuses unsafe names and explains what is missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'atw-wf-lib-'))
  try {
    const settings = resolveSettings({ workflows: { 'design-build-verify': { stages: [{ id: 'only' }] }, other: { stages: [{ id: 'x' }] } } })
    const fromConfig = await loadWorkflowTemplate({ name: 'design-build-verify', settings, artifactRoot: root })
    assert.equal(fromConfig.source, 'config')
    assert.deepEqual(fromConfig.template.stages.map((stage) => stage.id), ['only'])

    await mkdir(join(root, 'workflows'), { recursive: true })
    await writeFile(workflowTemplatePath(root, 'design-build-verify'), JSON.stringify(DESIGN_BUILD_VERIFY))
    const fromProject = await loadWorkflowTemplate({ name: 'design-build-verify', settings, artifactRoot: root })
    assert.equal(fromProject.source, 'project', 'the project file wins over the config')
    assert.equal(fromProject.template.stages.length, 3)

    await assert.rejects(loadWorkflowTemplate({ name: '../../etc/passwd', settings, artifactRoot: root }), /not a valid template name/)
    await assert.rejects(loadWorkflowTemplate({ name: 'missing', settings, artifactRoot: root }), /not found .*configured: design-build-verify, other/)
    await writeFile(workflowTemplatePath(root, 'broken'), '{ nope')
    await assert.rejects(loadWorkflowTemplate({ name: 'broken', settings, artifactRoot: root }), /not valid JSON/)
    await writeFile(workflowTemplatePath(root, 'huge'), JSON.stringify({ stages: [{ id: 'a', instructions: 'x'.repeat(MAX_TEMPLATE_BYTES) }] }))
    await assert.rejects(loadWorkflowTemplate({ name: 'huge', settings, artifactRoot: root }), /larger than/)
    await writeFile(workflowTemplatePath(root, 'invalid'), JSON.stringify({ stages: [{ id: 'a', gate: 'vote' }] }))
    await assert.rejects(loadWorkflowTemplate({ name: 'invalid', settings, artifactRoot: root }), /\(project\) is invalid:\n- stages\[0\]\.gate "vote"/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('config keeps only well-formed workflow entries and the switch is off by default', () => {
  const defaults = resolveSettings({})
  assert.equal(defaults.customWorkflows, false)
  assert.deepEqual(defaults.workflows, {})
  const settings = resolveSettings({ customWorkflows: true, workflows: { good: { stages: [] }, 'Bad Name': { stages: [] }, list: [1], huge: { blob: 'x'.repeat(40 * 1024) } } })
  assert.equal(settings.customWorkflows, true)
  assert.deepEqual(Object.keys(settings.workflows), ['good'])
  assert.equal('workflows' in runSettings(settings), false, 'the template is frozen into state.workflow, not run settings')
})

function createHarness(cwd) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const members = [{ name: 'lead', role: 'lead', id: lead.id, status: 'running' }]
  const tasks = []
  const agentTeams = {
    tryMembership(agent) {
      const member = members.find((candidate) => candidate.id === agent.id)
      return member ? { root: lead, id: agent.id, name: member.name, role: member.role } : undefined
    },
    membership(agent) {
      const result = agentTeams.tryMembership(agent)
      if (!result) throw new Error('not a team member')
      return result
    },
    listMembers: () => members.map((member) => ({ ...member, diagnostics: [] })),
    async sendMessage() {
      return { messageId: 'msg' }
    },
    async createTask(caller, request) {
      const task = { id: `task-${tasks.length + 1}`, revision: 1, subject: request.subject, status: 'pending', blockedBy: [...(request.blockedBy ?? [])], writeScopes: [...(request.writeScopes ?? [])] }
      tasks.push(task)
      return { ...task, ready: true, writeScopeWarnings: [] }
    },
    getTask(caller, id) {
      const task = tasks.find((candidate) => candidate.id === id)
      if (!task) throw new Error(`task ${id} not found`)
      return { ...task, ready: true, writeScopeWarnings: [] }
    },
    async updateTask(caller, request) {
      const task = tasks.find((candidate) => candidate.id === request.taskId)
      task.revision += 1
      return { ...task, ready: true, writeScopeWarnings: [] }
    },
  }
  const ctx = {
    agentTeams,
    agents: { list: () => [lead], get: (id) => (id === lead.id ? lead : { id }) },
    workingDirectory: { get: () => cwd },
    logger: { warn: () => {}, debug: () => {} },
  }
  return { ctx: bridgeTeam(ctx), lead }
}

async function planWith(settingsInput, args, setup = async () => {}) {
  const dir = await mkdtemp(join(tmpdir(), 'atw-wf-plan-'))
  try {
    await setup(dir)
    const harness = createHarness(dir)
    const settings = resolveSettings(settingsInput)
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: 'test' })
    const plan = tools.find((tool) => tool.name === 'team_flow_plan')
    const result = await plan.execute({ objective: 'Templates', acceptance_criteria: ['Done'], items: FIXTURE_ITEMS, ...args }, { agent: harness.lead, signal: new AbortController().signal })
    return { result, state: await store.readState(harness.lead) }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

const ON = { customWorkflows: true, gitVerifyCommands: [VERIFY], workflows: { 'design-build-verify': DESIGN_BUILD_VERIFY } }

test('team_flow_plan expands items through a named template and freezes it into the run', async () => {
  const { result, state } = await planWith(ON, { workflow: 'design-build-verify' })
  assert.equal(state.items.length, 9)
  assert.equal(state.settings.maxReviewRounds, 1, 'template settings override the run settings')
  assert.equal(state.workflow.name, 'design-build-verify')
  assert.equal(state.workflow.source, 'config')
  assert.equal(state.workflow.template.stages.length, 3)
  assert.deepEqual(state.items.find((entry) => entry.id === 'docs-api.design').blockedBy, ['fix-normalize.verify', 'add-summarize.verify'])
  assert.equal(result.warnings.some((warning) => /declares no write scope/.test(warning)), false, 'read-only stages are not flagged for missing scopes')
  assert.ok(result.warnings.some((warning) => warning.startsWith('workflow "design-build-verify" (config): 3 item(s) expanded into 9 stage item(s) (design:human → implement:peer-review → verify:host-verify)')))
})

test('a project template file is used ahead of the config one', async () => {
  const single = { stages: [{ id: 'build', gate: 'peer-review' }] }
  const { state } = await planWith(ON, { workflow: 'design-build-verify' }, async (dir) => {
    await mkdir(join(dir, '.agentteam', 'workflows'), { recursive: true })
    await writeFile(join(dir, '.agentteam', 'workflows', 'design-build-verify.json'), JSON.stringify(single))
  })
  assert.equal(state.workflow.source, 'project')
  assert.deepEqual(state.items.map((entry) => entry.id), ['fix-normalize.build', 'add-summarize.build', 'docs-api.build'])
})

test('team_flow_plan refuses templates while off, with a preset, or without host verify for a host-verify stage', async () => {
  await assert.rejects(planWith({ ...ON, customWorkflows: false }, { workflow: 'design-build-verify' }), /workflow templates are off/)
  await assert.rejects(planWith(ON, { workflow: 'design-build-verify', preset: 'feature' }), /either preset or workflow/)
  await assert.rejects(planWith({ ...ON, gitVerifyCommands: [] }, { workflow: 'design-build-verify' }), /host-verify stage: configure gitVerifyCommands/)
  await assert.rejects(planWith({ ...ON, fastPath: true }, { workflow: 'design-build-verify' }), /cannot run on the fast path/)
  await assert.rejects(planWith(ON, { workflow: 'nope' }), /workflow "nope" was not found/)
})

test('without workflow the plan is unchanged and no template is recorded', async () => {
  const { state } = await planWith(ON, {})
  assert.deepEqual(state.items.map((entry) => entry.id), ['fix-normalize', 'add-summarize', 'docs-api'])
  assert.equal(state.workflow, undefined)
})

function stageRun(requireHostVerify) {
  const item = {
    id: 'W1.verify', subject: '验证: W1', owner: 'verifier', role: 'verifier', complexity: 'normal', writeScopes: [], blockedBy: [], definitionOfDone: ['ok'],
    needsReview: false, reviewers: [], evidenceOptional: false, status: W.ITEM_STATUS.PENDING, taskId: null, report: null, reviews: [], reviewSeq: 0,
    overrideReason: null, createdAt: NOW, updatedAt: NOW, reportedAt: null, approvedAt: null, approvedBy: null, requireHostVerify,
  }
  return W.createRun({ workflowVersion: W.WORKFLOW_VERSION, runId: 'run-wf', teamId: 'session-lead', objective: 'wf', acceptanceCriteria: ['done'], constraints: [], settings: {}, items: [item], actor: 'lead', now: NOW })
}

const stageReport = (hostVerified) => ({ summary: 'verified', files: [], commands: [{ command: VERIFY, exitCode: 0, note: null }], evidence: ['ok'], openQuestions: [], risks: [], deviation: null, ...(hostVerified ? { hostVerified } : {}) })

test('a host-verify stage is approved only by a passing host verify', () => {
  const state = stageRun(true)
  assert.throws(
    () => W.applyReport(state, { itemId: 'W1.verify', caller: 'verifier', report: stageReport(null), now: NOW, settings: {} }),
    (error) => error.code === 'WORKFLOW_STAGE_UNVERIFIED',
  )
  assert.equal(state.items[0].reportSeq ?? 0, 0, 'a refused report leaves the item untouched')
  const passed = { ok: true, sha: 'a'.repeat(40), commands: [{ command: VERIFY, exitCode: 0 }] }
  const outcome = W.applyReport(state, { itemId: 'W1.verify', caller: 'verifier', report: stageReport(passed), now: NOW, settings: {} })
  assert.equal(outcome.item.status, W.ITEM_STATUS.APPROVED)
  assert.equal(outcome.item.approvedBy, 'host:verify')
  const selfApproved = W.applyReport(stageRun(false), { itemId: 'W1.verify', caller: 'verifier', report: stageReport(null), now: NOW, settings: {} })
  assert.equal(selfApproved.item.approvedBy, 'self', 'a none gate keeps self-approval')
})

test('the Lead policy mentions templates only when they are on, and a stage brief names its stage', () => {
  assert.doesNotMatch(buildPolicy(resolveSettings({}), 'lead'), /Workflow templates/)
  assert.match(buildPolicy(resolveSettings({ customWorkflows: true }), 'lead'), /Pass `workflow` to `team_flow_plan` only when the user names a template/)
  const state = stageRun(true)
  state.items[0].workflowStage = { workflow: 'design-build-verify', stage: 'verify', title: '验证', gate: 'host-verify', parent: 'W1', instructions: 'Run the suite twice.' }
  const brief = renderWorkerBrief(state, state.items[0]).prompt
  assert.match(brief, /Workflow stage: "验证" of workflow "design-build-verify" for item W1 — a passing host verify approves it\./)
  assert.match(brief, /Stage instructions: Run the suite twice\./)
  const plain = stageRun(true)
  assert.doesNotMatch(renderWorkerBrief(plain, plain.items[0]).prompt, /Workflow stage/)
})

// ---------------------------------------------------------------------------
// docs/45 W5-a (ADR-043): the presets are built-in settings-only templates.

test('built-in templates are the presets in template form; only they may set fastPath', () => {
  for (const name of WORKFLOW_PRESET_NAMES) {
    const { template, errors } = W.normalizeWorkflowTemplate(BUILTIN_WORKFLOWS[name], name, { builtin: true })
    assert.deepEqual(errors, [], name)
    assert.equal(W.isSettingsOnlyTemplate(template), true)
    assert.deepEqual(template.settings, { ...WORKFLOW_PRESETS[name].settings }, `${name} settings match the preset`)
    assert.deepEqual(template.itemDefaults, { ...WORKFLOW_PRESETS[name].itemDefaults }, `${name} item defaults match the preset`)
  }
  assert.equal(Object.isFrozen(BUILTIN_WORKFLOWS['fast-path'].settings), true)
  assert.equal(isBuiltinWorkflow('feature'), true)
  assert.equal(isBuiltinWorkflow('toString'), false, 'inherited keys are not built-ins')

  const reserved = W.normalizeWorkflowTemplate(BUILTIN_WORKFLOWS['fast-path'], 'my-fast')
  assert.equal(reserved.template, null)
  assert.deepEqual(reserved.errors, ['settings.fastPath is reserved for the built-in templates'])
  const bad = W.normalizeWorkflowTemplate({ item_defaults: { complexity: 'huge', owner: 'x' }, stages: 'none' }, 'bad')
  assert.deepEqual(bad.errors, ['item_defaults.complexity must be trivial | normal | complex', 'item_defaults.owner is not an item default (allowed: complexity, review_depth)', 'stages must be an array', 'stages must list at least one stage, or settings / item_defaults must make it a settings-only template'])
  assert.match(W.normalizeWorkflowTemplate({}, 'empty').errors[0], /settings-only template/)
  assert.doesNotThrow(() => serializeTemplate('quick', { item_defaults: { complexity: 'trivial' }, stages: [] }), 'the editor stores a settings-only template')
  assert.throws(() => serializeTemplate('quick', { settings: { fastPath: true }, stages: [] }), /is invalid/)
})

/** The plan fields a preset or a built-in template decides. */
const planShape = ({ state }) => ({
  preset: state.preset,
  settings: Object.fromEntries(Object.keys(WORKFLOW_PRESETS['fast-path'].settings).map((key) => [key, state.settings[key]])),
  items: state.items.map((entry) => [entry.id, entry.complexity, entry.reviewDepth, entry.owner, entry.needsReview]),
})

test('workflow: <built-in> plans exactly like preset: <built-in>, also with the switch off', async () => {
  const raw = FIXTURE_ITEMS.map((entry, index) => (index === 0 ? { ...entry, complexity: 'complex', review_depth: 'deep' } : entry))
  for (const name of WORKFLOW_PRESET_NAMES) {
    const viaPreset = await planWith({ gitVerifyCommands: [VERIFY] }, { preset: name, items: raw })
    const viaWorkflow = await planWith({ gitVerifyCommands: [VERIFY] }, { workflow: name, items: raw })
    assert.deepEqual(planShape(viaWorkflow), planShape(viaPreset), name)
    assert.equal(viaWorkflow.state.workflow.source, 'builtin')
    assert.equal(viaWorkflow.state.items[0].complexity, 'complex', 'an explicit item value wins over the defaults')
    assert.ok(viaWorkflow.result.warnings.includes(`workflow "${name}" (builtin): settings only, 3 item(s) kept as planned`))
  }
  await assert.rejects(planWith({ gitVerifyCommands: [VERIFY], workflows: { mine: { item_defaults: { complexity: 'trivial' } } } }, { workflow: 'mine' }), /templates are off: .*built-in template \(fast-fix, feature/)
})

test('a project or config template shadows a built-in of the same name, and records no preset', async () => {
  const mine = { settings: { maxReviewRounds: 4 }, item_defaults: { review_depth: 'standard' } }
  const { state } = await planWith({ ...ON, workflows: { feature: mine } }, { workflow: 'feature' })
  assert.equal(state.workflow.source, 'config')
  assert.equal(state.preset, null, 'tool pruning keyed on the preset name does not apply to a user template')
  assert.equal(state.settings.maxReviewRounds, 4)
  assert.deepEqual(state.items.map((entry) => [entry.id, entry.reviewDepth]), [['fix-normalize', 'standard'], ['add-summarize', 'standard'], ['docs-api', 'standard']])
  assert.equal(buildRunWorkflow(state), null, 'a settings-only run draws no pipeline')
})

test('a stage template applies its item defaults before expanding', async () => {
  const { state } = await planWith({ ...ON, workflows: { staged: { item_defaults: { complexity: 'trivial' }, stages: [{ id: 'build' }] } } }, { workflow: 'staged' })
  assert.deepEqual(state.items.map((entry) => [entry.id, entry.complexity]), [['fix-normalize.build', 'trivial'], ['add-summarize.build', 'trivial'], ['docs-api.build', 'trivial']])
})
