/**
 * Wave 6 Track 6A: Actionable validation errors & ergonomics for
 * `team_flow_plan`, `team_flow_staff`, `team_flow_stop`, and `team_flow_escalate`.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { WORKFLOW_PRESET_NAMES, resolveSettings } from '../lib/config.js'
import { createStore } from '../lib/store.js'
import { buildTools } from '../lib/tools.js'
import * as W from '../lib/workflow.js'
import { bridgeTeam } from './support/team-bridge.mjs'

const EXEC_SIGNAL = new AbortController().signal

async function withWorkspace(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'atw-validation-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

function createHarness(cwd) {
  const lead = { id: 'session-lead', session: { id: 'session-lead', cwd } }
  const members = [{ name: 'lead', role: 'lead', id: lead.id, status: 'running' }]
  const tasks = []
  const messages = []
  const spawns = []
  const interrupts = []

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
    async sendMessage(caller, request) {
      const sender = agentTeams.tryMembership(caller)?.name ?? 'unknown'
      const text = (request.content ?? []).map((block) => block.text ?? '').join('\n')
      messages.push({ from: sender, to: request.target, text })
      return { messageId: `msg-${messages.length}` }
    },
    async spawnTeammate(caller, request) {
      const id = `session-${request.name}`
      members.push({ name: request.name, role: 'teammate', id, status: 'running' })
      spawns.push(request)
      return { id, name: request.name }
    },
    async interrupt(caller, target) {
      interrupts.push(target)
      return { ok: true }
    },
    async createTask(caller, request) {
      const task = {
        id: `task-${tasks.length + 1}`,
        revision: 1,
        subject: request.subject,
        status: 'pending',
        blockedBy: [...(request.blockedBy ?? [])],
        writeScopes: [...(request.writeScopes ?? [])],
      }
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
      if (!task) throw new Error(`task ${request.taskId} not found`)
      task.revision += 1
      if (request.action === 'delete') task.status = 'deleted'
      return { ...task, ready: true, writeScopeWarnings: [] }
    },
  }

  const ctx = bridgeTeam({
    workingDirectory: { get: () => cwd, defaultDirectory: cwd },
    agentTeams,
  })

  function addTeammate(name, status = 'inactive') {
    const agent = { id: `session-${name}`, session: { id: `session-${name}`, cwd } }
    members.push({ name, role: 'teammate', id: agent.id, status })
    return agent
  }

  return { ctx, lead, members, tasks, messages, spawns, interrupts, addTeammate }
}

function byName(tools, name) {
  const tool = tools.find((candidate) => candidate.name === name)
  assert.ok(tool, `missing tool ${name}`)
  return tool
}

function basePlanArgs(overrides = {}) {
  return {
    objective: 'Ship validated feature',
    acceptance_criteria: ['tests pass'],
    items: [
      {
        id: 'W1',
        subject: 'Implement core change',
        owner: 'impl',
        write_scopes: ['src/'],
        definition_of_done: ['unit tests pass'],
        reviewers: ['rev'],
      },
    ],
    auto_spawn: false,
    ...overrides,
  }
}

test('team_flow_plan unknown role lists sorted valid roles or empty-config hint and mentions omitting role', async () => {
  await withWorkspace(async (cwd) => {
    // Case 1: configured roles (unsorted) -> error lists sorted keys and mentions omitting role.
    const harness = createHarness(cwd)
    const configured = resolveSettings({
      roles: {
        reviewer: { prompt: 'Review carefully.' },
        auditor: { readOnly: true },
        backend: { provider: 'spawn' },
      },
    })
    const store = createStore({ ctx: harness.ctx, settings: configured })
    const tools = buildTools({ ctx: harness.ctx, settings: configured, store, version: 'test' })
    const planTool = byName(tools, 'team_flow_plan')

    await assert.rejects(
      () => planTool.execute(basePlanArgs({ workers: [{ name: 'impl', role: 'implementer' }] }), { agent: harness.lead, signal: EXEC_SIGNAL }),
      (err) => {
        assert.match(err.message, /unknown role "implementer"/)
        assert.match(err.message, /valid roles: auditor, backend, reviewer/)
        assert.match(err.message, /omit role to use default/)
        return true
      },
    )

    // Non-kebab-case worker role also surfaces the valid roles hint.
    await assert.rejects(
      () => planTool.execute(basePlanArgs({ workers: [{ name: 'impl', role: 'Bad_Role' }] }), { agent: harness.lead, signal: EXEC_SIGNAL }),
      (err) => {
        assert.match(err.message, /not lower-kebab-case/)
        assert.match(err.message, /valid roles: auditor, backend, reviewer/)
        return true
      },
    )

    // Case 2: empty roles config -> says no roles configured and mentions omitting role.
    const emptySettings = resolveSettings({ roles: {} })
    const emptyStore = createStore({ ctx: harness.ctx, settings: emptySettings })
    const emptyTools = buildTools({ ctx: harness.ctx, settings: emptySettings, store: emptyStore, version: 'test' })
    await assert.rejects(
      () => byName(emptyTools, 'team_flow_plan').execute(
        basePlanArgs({ workers: [{ name: 'impl', role: 'implementer' }] }),
        { agent: harness.lead, signal: EXEC_SIGNAL },
      ),
      (err) => {
        assert.match(err.message, /unknown role "implementer"/)
        assert.match(err.message, /no roles configured; omit role to use default/)
        return true
      },
    )

    // Empty worker entry name & duplicate worker names give actionable guidance.
    await assert.rejects(
      () => planTool.execute(basePlanArgs({ workers: [{ name: '  ' }] }), { agent: harness.lead, signal: EXEC_SIGNAL }),
      /workers\[\] entries need a member name \(string or \{ name, role\? \}\)/,
    )
    await assert.rejects(
      () => planTool.execute(basePlanArgs({ workers: ['impl', 'impl'] }), { agent: harness.lead, signal: EXEC_SIGNAL }),
      /workers repeats a member name: impl/,
    )
  })
})

test('team_flow_plan unknown preset, workflow, and fast-path / host-verify rejections name choices and prerequisites', async () => {
  await withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const settings = resolveSettings({
      customWorkflows: false,
      gitVerifyCommands: [],
      hostVerifyOnReport: true,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: 'test' })
    const planTool = byName(tools, 'team_flow_plan')

    // Unknown preset lists all valid presets.
    await assert.rejects(
      () => planTool.execute(basePlanArgs({ preset: 'turbo' }), { agent: harness.lead, signal: EXEC_SIGNAL }),
      (err) => {
        assert.match(err.message, /unknown workflow preset "turbo"/)
        for (const preset of WORKFLOW_PRESET_NAMES) assert.ok(err.message.includes(preset), `missing preset ${preset}`)
        return true
      },
    )

    // Custom workflow while customWorkflows is off lists built-in templates.
    await assert.rejects(
      () => planTool.execute(basePlanArgs({ workflow: 'design-build' }), { agent: harness.lead, signal: EXEC_SIGNAL }),
      (err) => {
        assert.match(err.message, /workflow templates are off/)
        for (const preset of WORKFLOW_PRESET_NAMES) assert.ok(err.message.includes(preset), `missing built-in ${preset}`)
        return true
      },
    )

    // Passing both preset and workflow is rejected clearly.
    await assert.rejects(
      () => planTool.execute(basePlanArgs({ preset: 'fast-fix', workflow: 'feature' }), { agent: harness.lead, signal: EXEC_SIGNAL }),
      /either preset or workflow, not both/,
    )

    // fast-path with empty gitVerifyCommands identifies missing prerequisite & valid presets.
    await assert.rejects(
      () => planTool.execute(basePlanArgs({ preset: 'fast-path' }), { agent: harness.lead, signal: EXEC_SIGNAL }),
      (err) => {
        assert.match(err.message, /fast path needs host verification/)
        assert.match(err.message, /gitVerifyCommands is empty/)
        assert.match(err.message, /autoDiscoverVerifyCommands/)
        assert.match(err.message, /valid presets:/)
        return true
      },
    )

    // fast-path with hostVerifyOnReport: false names hostVerifyOnReport is off.
    const hostOffSettings = resolveSettings({
      gitVerifyCommands: ['npm test'],
      hostVerifyOnReport: false,
    })
    const hostOffStore = createStore({ ctx: harness.ctx, settings: hostOffSettings })
    const hostOffTools = buildTools({ ctx: harness.ctx, settings: hostOffSettings, store: hostOffStore, version: 'test' })
    await assert.rejects(
      () => byName(hostOffTools, 'team_flow_plan').execute(basePlanArgs({ preset: 'fast-path' }), { agent: harness.lead, signal: EXEC_SIGNAL }),
      (err) => {
        assert.match(err.message, /fast path needs host verification/)
        assert.match(err.message, /hostVerifyOnReport is off/)
        return true
      },
    )

    // Custom workflow with unknown name & custom workflow with host-verify stage lacking gitVerifyCommands.
    const customSettings = resolveSettings({
      customWorkflows: true,
      gitVerifyCommands: [],
      hostVerifyOnReport: true,
      workflows: {
        'build-verify': {
          description: 'Build then host verify',
          stages: [
            { id: 'build', title: 'Build', role: 'implementer', gate: 'peer-review' },
            { id: 'verify', title: 'Verify', role: 'verifier', gate: 'host-verify', depends_on: ['build'] },
          ],
        },
      },
    })
    const customStore = createStore({ ctx: harness.ctx, settings: customSettings })
    const customTools = buildTools({ ctx: harness.ctx, settings: customSettings, store: customStore, version: 'test' })
    const customPlan = byName(customTools, 'team_flow_plan')

    await assert.rejects(
      () => customPlan.execute(basePlanArgs({ workflow: 'missing-tpl' }), { agent: harness.lead, signal: EXEC_SIGNAL }),
      (err) => {
        assert.match(err.message, /workflow "missing-tpl" was not found/)
        assert.match(err.message, /configured: build-verify/)
        assert.match(err.message, /built-in:/)
        return true
      },
    )

    await assert.rejects(
      () => customPlan.execute(basePlanArgs({ workflow: 'build-verify' }), { agent: harness.lead, signal: EXEC_SIGNAL }),
      (err) => {
        assert.match(err.message, /has a host-verify stage/)
        assert.match(err.message, /gitVerifyCommands is empty/)
        assert.match(err.message, /autoDiscoverVerifyCommands/)
        return true
      },
    )

    // Existing run without replace:true guides to team_flow_status or replace:true.
    await planTool.execute(basePlanArgs(), { agent: harness.lead, signal: EXEC_SIGNAL })
    await assert.rejects(
      () => planTool.execute(basePlanArgs(), { agent: harness.lead, signal: EXEC_SIGNAL }),
      /already exists.*team_flow_status.*replace:true/,
    )
  })
})

test('team_flow_staff validates permissions, run existence, unknown item ids, and staffs targets', async () => {
  await withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const impl = harness.addTeammate('impl', 'running')
    const settings = resolveSettings({})
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: 'test' })
    const staffTool = byName(tools, 'team_flow_staff')

    // Teammate caller rejected as Lead-only.
    await assert.rejects(
      () => staffTool.execute({}, { agent: impl, signal: EXEC_SIGNAL }),
      /team_flow_staff is Lead-only/,
    )

    // No run yet rejected with team_flow_plan guidance.
    await assert.rejects(
      () => staffTool.execute({}, { agent: harness.lead, signal: EXEC_SIGNAL }),
      /no Agent Team Workflow run exists yet.*team_flow_plan/,
    )

    // Plan a run, then pass an unknown item id -> lists valid ids.
    await byName(tools, 'team_flow_plan').execute(basePlanArgs(), { agent: harness.lead, signal: EXEC_SIGNAL })
    await assert.rejects(
      () => staffTool.execute({ items: ['NOPE'] }, { agent: harness.lead, signal: EXEC_SIGNAL }),
      /unknown work item "NOPE"; valid ids: W1/,
    )

    // Happy path: spawns missing reviewer, skips active worker impl, records reason in warnings.
    const res = await staffTool.execute({ items: ['W1'], reason: 'refill wave 1' }, { agent: harness.lead, signal: EXEC_SIGNAL })
    assert.deepEqual(res.staffed.spawned.map((entry) => entry.name), ['rev'])
    assert.deepEqual(res.staffed.skipped, ['impl'])
    assert.ok(res.warnings.some((w) => w.includes('already active (running): impl')))
    assert.ok(res.warnings.some((w) => w.includes('reason: refill wave 1')))
  })
})

test('team_flow_stop validates actions, missing member, permissions, and handles full lifecycle', async () => {
  await withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const impl = harness.addTeammate('impl', 'running')
    const rev = harness.addTeammate('rev', 'running')
    const settings = resolveSettings({})
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: 'test' })
    const stopTool = byName(tools, 'team_flow_stop')

    // Invalid action lists all valid actions.
    await assert.rejects(
      () => stopTool.execute({ action: 'kill' }, { agent: harness.lead, signal: EXEC_SIGNAL }),
      /unknown team_flow_stop action "kill"; valid actions: request, accept, reject, interrupt, status/,
    )

    // Missing member on request and interrupt gives actionable hint.
    await assert.rejects(
      () => stopTool.execute({ action: 'request' }, { agent: harness.lead, signal: EXEC_SIGNAL }),
      /team_flow_stop request needs member \(pass member: "<teammate-name>", not "lead"\)/,
    )
    await assert.rejects(
      () => stopTool.execute({ action: 'interrupt', member: '   ' }, { agent: harness.lead, signal: EXEC_SIGNAL }),
      /team_flow_stop interrupt needs member \(pass member: "<teammate-name>", not "lead"\)/,
    )

    // Non-Lead cannot request or interrupt.
    await assert.rejects(
      () => stopTool.execute({ action: 'request', member: 'rev' }, { agent: impl, signal: EXEC_SIGNAL }),
      /team_flow_stop request is Lead-only/,
    )

    // Before a run exists, request/accept/status guide to team_flow_plan.
    await assert.rejects(
      () => stopTool.execute({ action: 'request', member: 'impl' }, { agent: harness.lead, signal: EXEC_SIGNAL }),
      /no workflow run exists yet.*team_flow_plan/,
    )
    await assert.rejects(
      () => stopTool.execute({ action: 'accept' }, { agent: impl, signal: EXEC_SIGNAL }),
      /no workflow run exists yet.*team_flow_plan/,
    )

    await byName(tools, 'team_flow_plan').execute(basePlanArgs(), { agent: harness.lead, signal: EXEC_SIGNAL })

    // Cannot target "lead".
    await assert.rejects(
      () => stopTool.execute({ action: 'request', member: 'lead' }, { agent: harness.lead, signal: EXEC_SIGNAL }),
      /not the Lead/,
    )

    // Happy path: request -> reject -> request -> accept -> interrupt -> status.
    const req1 = await stopTool.execute({ action: 'request', member: 'impl', reason: 'done' }, { agent: harness.lead, signal: EXEC_SIGNAL })
    assert.equal(req1.stop.status, 'pending')

    const rej = await stopTool.execute({ action: 'reject', reason: 'finishing test run' }, { agent: impl, signal: EXEC_SIGNAL })
    assert.equal(rej.stop.status, 'rejected')

    const req2 = await stopTool.execute({ action: 'request', member: 'impl', reason: 'wrap up' }, { agent: harness.lead, signal: EXEC_SIGNAL })
    assert.equal(req2.stop.status, 'pending')

    const acc = await stopTool.execute({ action: 'accept', reason: 'clean exit' }, { agent: impl, signal: EXEC_SIGNAL })
    assert.equal(acc.stop.status, 'accepted')

    const forced = await stopTool.execute({ action: 'interrupt', member: 'rev', reason: 'unresponsive' }, { agent: harness.lead, signal: EXEC_SIGNAL })
    assert.equal(forced.stop.status, 'interrupted')
    assert.deepEqual(harness.interrupts, ['rev'])

    const status = await stopTool.execute({ action: 'status' }, { agent: harness.lead, signal: EXEC_SIGNAL })
    assert.equal(status.stops.length, 3)
  })
})

test('team_flow_escalate validates kind, subject, item_id, resolution, unknown escalation_id, and happy paths', async () => {
  await withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const impl = harness.addTeammate('impl', 'running')
    const settings = resolveSettings({})
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: 'test' })
    const escalateTool = byName(tools, 'team_flow_escalate')

    // Invalid kind names the invalid kind and lists all valid escalation kinds.
    await assert.rejects(
      () => escalateTool.execute({ kind: 'panic', subject: 'help' }, { agent: impl, signal: EXEC_SIGNAL }),
      (err) => {
        assert.match(err.message, /invalid team_flow_escalate kind "panic"/)
        for (const kind of W.ESCALATION_KINDS) assert.ok(err.message.includes(kind), `missing kind ${kind}`)
        return true
      },
    )

    // Missing subject guides raise & resolve modes.
    await assert.rejects(
      () => escalateTool.execute({ kind: 'blocker', subject: '   ' }, { agent: impl, signal: EXEC_SIGNAL }),
      /a new escalation needs a subject.*escalation_id \+ resolution/,
    )

    // Before a run exists, raise and resolve both guide to team_flow_plan.
    await assert.rejects(
      () => escalateTool.execute({ kind: 'blocker', subject: 'blocked' }, { agent: impl, signal: EXEC_SIGNAL }),
      /no workflow run exists yet.*team_flow_plan/,
    )
    await assert.rejects(
      () => escalateTool.execute({ escalation_id: 'e1', resolution: 'ok' }, { agent: harness.lead, signal: EXEC_SIGNAL }),
      /no workflow run exists yet.*team_flow_plan/,
    )

    await byName(tools, 'team_flow_plan').execute(basePlanArgs(), { agent: harness.lead, signal: EXEC_SIGNAL })

    // Unknown item_id lists valid work item ids.
    await assert.rejects(
      () => escalateTool.execute({ kind: 'blocker', subject: 'blocked', item_id: 'W99' }, { agent: impl, signal: EXEC_SIGNAL }),
      /unknown work item "W99"; valid ids: W1/,
    )

    // Resolving when no escalations exist reports that clearly.
    await assert.rejects(
      () => escalateTool.execute({ escalation_id: 'e99', resolution: 'done' }, { agent: harness.lead, signal: EXEC_SIGNAL }),
      /unknown escalation "e99" \(no escalations exist in this run\)/,
    )

    // Teammate raises a valid escalation -> Lead is notified.
    const raised = await escalateTool.execute(
      { kind: 'decision', subject: 'Pick API shape', detail: 'Option A vs B', item_id: 'W1' },
      { agent: impl, signal: EXEC_SIGNAL },
    )
    assert.equal(raised.resolved, false)
    assert.deepEqual(raised.notified, ['lead'])
    assert.ok(harness.messages.some((m) => m.to === 'lead' && m.text.includes(raised.escalation_id)))

    // Non-Lead cannot resolve.
    await assert.rejects(
      () => escalateTool.execute({ escalation_id: raised.escalation_id, resolution: 'A' }, { agent: impl, signal: EXEC_SIGNAL }),
      /team_flow_escalate \(resolve mode\) is Lead-only/,
    )

    // Missing resolution text rejected with actionable hint.
    await assert.rejects(
      () => escalateTool.execute({ escalation_id: raised.escalation_id, resolution: '  ' }, { agent: harness.lead, signal: EXEC_SIGNAL }),
      /resolving an escalation requires a resolution text.*escalation_id, resolution/,
    )

    // Wrong escalation_id while one is open lists open escalations.
    await assert.rejects(
      () => escalateTool.execute({ escalation_id: 'e99', resolution: 'use A' }, { agent: harness.lead, signal: EXEC_SIGNAL }),
      new RegExp(`unknown escalation "e99" \\(open escalations: ${raised.escalation_id}\\)`),
    )

    // Lead resolves the open escalation.
    const resolved = await escalateTool.execute(
      { escalation_id: raised.escalation_id, resolution: 'Use option A' },
      { agent: harness.lead, signal: EXEC_SIGNAL },
    )
    assert.equal(resolved.resolved, true)
    assert.equal(resolved.escalation_id, raised.escalation_id)

    // Unknown escalation_id after all are resolved reports that all are resolved.
    await assert.rejects(
      () => escalateTool.execute({ escalation_id: 'e99', resolution: 'use A' }, { agent: harness.lead, signal: EXEC_SIGNAL }),
      new RegExp(`unknown escalation "e99" \\(all escalations are already resolved \\(${raised.escalation_id}\\)\\)`),
    )
  })
})
