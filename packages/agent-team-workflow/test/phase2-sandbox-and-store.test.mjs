/**
 * Phase 2 Regression Suite — Production Tool Sandbox `team_flow_*` Exemption,
 * Worktree-Aware & Run-Level Scope Guard, and Zero-Clone `peekCachedState`.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { installToolSandbox } from '../../tool-guard-kit/index.js'
import { apply as applyPlugin } from '../index.js'
import { scopeGuardReason } from '../lib/scope-guard.js'
import { createStore } from '../lib/store.js'
import { teamStateGetter, teamSubjectResolver } from '../lib/tool-guard.js'
import { bridgeTeam } from './support/team-bridge.mjs'

test('NEW-3: production installToolSandbox with teamSubjectResolver allows team_flow_* even under strict allow list', () => {
  const lead = { id: 'session-lead' }
  const reviewer = { id: 'session-reviewer' }
  const guards = []
  const ctx = {
    agentTeams: {
      tryMembership(agent) {
        if (agent.id === lead.id) return { root: lead, id: lead.id, role: 'lead', name: 'lead' }
        if (agent.id === reviewer.id) return { root: lead, id: reviewer.id, role: 'teammate', name: 'reviewer' }
        return undefined
      },
    },
    tools: {
      guard(fn) {
        guards.push(fn)
        return () => {}
      },
    },
    effect(fn) {
      fn()
    },
  }
  bridgeTeam(ctx)
  const store = {
    peekCachedState: () => ({ roleAssignments: { reviewer: 'reviewer' }, items: [] }),
    cachedState: () => ({ roleAssignments: { reviewer: 'reviewer' }, items: [] }),
  }

  installToolSandbox(ctx, {
    policies: { reviewer: { allow: ['read', 'grep'] } },
    resolveSubject: teamSubjectResolver(ctx, store),
    failOpen: true,
  })
  assert.equal(guards.length, 1)
  const guard = guards[0]

  assert.equal(guard({ name: 'read', agent: reviewer }), undefined)
  assert.equal(guard({ name: 'team_flow_review_submit', agent: reviewer }), undefined)
  assert.equal(guard({ name: 'team_flow_status', agent: reviewer }), undefined)
  assert.match(guard({ name: 'edit', agent: reviewer }), /may only use read, grep/)
  assert.match(guard({ name: 'bash', agent: reviewer }), /may only use read, grep/)
})

test('A5 & NEW-5: scopeGuardReason supports worktree paths and run-level enforceWriteScopes', () => {
  const lead = { id: 'session-lead' }
  const worker1 = { id: 'session-w1' }
  const wt1 = '/ws/.agentteam/worktrees/run-1/W1'
  const wt2 = '/ws/.agentteam/worktrees/run-1/W2'

  const state = {
    settings: { enforceWriteScopes: true },
    items: [
      {
        id: 'W1',
        owner: 'worker1',
        status: 'running',
        writeScopes: ['src/a/'],
        git: { worktreePath: wt1 },
      },
      {
        id: 'W2',
        owner: 'worker2',
        status: 'running',
        writeScopes: ['src/b/'],
        git: { worktreePath: wt2 },
      },
    ],
  }
  const ctx = {
    agentTeams: {
      tryMembership(agent) {
        if (agent.id === lead.id) return { root: lead, id: lead.id, role: 'lead', name: 'lead' }
        if (agent.id === worker1.id) return { root: lead, id: worker1.id, role: 'teammate', name: 'worker1' }
        return undefined
      },
    },
  }
  bridgeTeam(ctx)
  const store = {
    peekCachedState: () => state,
    cachedState: () => state,
    workingDir: () => '/ws',
  }

  // Plugin-level enforceWriteScopes is false, but run-level is true -> enforced!
  const pluginSettings = { enforceWriteScopes: false }
  assert.equal(
    scopeGuardReason({ name: 'write', agent: worker1, arguments: { file_path: `${wt1}/src/a/mod.js` } }, ctx, store, pluginSettings),
    undefined,
    'A5: writes inside owner worktree within declared scope must be allowed',
  )
  assert.match(
    scopeGuardReason({ name: 'write', agent: worker1, arguments: { file_path: `${wt1}/src/other.js` } }, ctx, store, pluginSettings),
    /outside the declared write scope of W1/,
  )
  assert.match(
    scopeGuardReason({ name: 'write', agent: worker1, arguments: { file_path: `${wt2}/src/b/mod.js` } }, ctx, store, pluginSettings),
    /outside the declared write scope of W1/,
    'A5: writes into another item worktree must be blocked',
  )

  // When run-level enforceWriteScopes is explicitly false, it overrides plugin-level true
  state.settings.enforceWriteScopes = false
  assert.equal(
    scopeGuardReason({ name: 'write', agent: worker1, arguments: { file_path: `${wt1}/src/other.js` } }, ctx, store, { enforceWriteScopes: true }),
    undefined,
  )
})

test('NEW-5: plugin apply keeps 1 guard by default and lazily installs scopeGuard when run enables enforceWriteScopes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atw-phase2-plugin-'))
  try {
    const guards = []
    const handlers = new Map()
    const leadTools = []
    const lead = { id: 'session-lead', session: { id: 'session-lead' } }
    const worker = { id: 'session-w1', session: { id: 'session-w1' } }
    const memberships = new Map([
      [lead.id, { root: lead, id: lead.id, role: 'lead', name: 'lead' }],
      [worker.id, { root: lead, id: worker.id, role: 'teammate', name: 'worker1' }],
    ])
    const baseCtx = {
      agentTeams: {
        tryMembership: (agent) => memberships.get(agent?.id),
        membership: (agent) => {
          const m = memberships.get(agent?.id)
          if (!m) throw new Error('not a member')
          return m
        },
        listMembers: () => [
          { id: lead.id, name: 'lead', role: 'lead', status: 'running' },
          { id: worker.id, name: 'worker1', role: 'teammate', status: 'running' },
        ],
        listTasks: () => [],
      },
      agents: { list: () => [] },
      tools: {
        register: () => () => {},
        guard(fn) {
          guards.push(fn)
          return () => {}
        },
      },
      on(event, fn) {
        const list = handlers.get(event) ?? []
        list.push(fn)
        handlers.set(event, list)
        return () => {}
      },
      effect(fn) {
        fn()
        return () => {}
      },
      inject() {
        return () => {}
      },
      workingDirectory: { get: () => dir },
      artifactsDir: () => join(dir, '.dsh-artifacts'),
      logger: { warn: () => {}, debug: () => {}, info: () => {} },
    }
    bridgeTeam(baseCtx)
    lead.ctx = {
      systemPrompt: {
        getSectionOrder: () => 0,
        getContextOrder: () => 0,
        section: () => () => {},
        context: () => () => {},
      },
      tools: {
        register(def) {
          leadTools.push(def)
          return () => {}
        },
      },
    }
    worker.ctx = {
      systemPrompt: {
        getSectionOrder: () => 0,
        getContextOrder: () => 0,
        section: () => () => {},
        context: () => () => {},
      },
      tools: { register: () => () => {} },
    }

    // Pre-seed a run state on disk with run-level enforceWriteScopes: true
    const seedStore = createStore({ ctx: baseCtx, settings: { writeArtifacts: true, artifactsDir: '.agentteam' } })
    await seedStore.mutateState(lead, () => ({
      workflowVersion: 2,
      runId: 'run-scope-1',
      teamId: 'session-lead',
      phase: 'running',
      objective: 'Test run-level scope guard',
      acceptanceCriteria: ['done'],
      constraints: [],
      settings: { enforceWriteScopes: true },
      items: [
        {
          id: 'W1',
          subject: 'Scoped work',
          owner: 'worker1',
          role: 'implementer',
          status: 'running',
          writeScopes: ['src/allowed/'],
          blockedBy: [],
          definitionOfDone: ['done'],
          reviewers: [],
          reviews: [],
          taskId: null,
        },
      ],
      events: [],
      escalations: [],
      collaboration: { channel: [], proposals: [], handoffs: [] },
    }))

    // Start plugin with enforceWriteScopes: false
    applyPlugin(baseCtx, { enforceWriteScopes: false, autoOrchestrate: false })
    assert.equal(guards.length, 1, 'initially only toolSandbox is registered when plugin-level enforceWriteScopes is false')

    for (const h of handlers.get('agent/created') ?? []) h({ agent: lead })
    const statusTool = leadTools.find((t) => t.name === 'team_flow_status')
    assert.ok(statusTool, 'lead must receive team_flow_status')
    await statusTool.execute({}, { agent: lead })

    for (const h of handlers.get('agent/created') ?? []) h({ agent: worker })
    assert.equal(guards.length, 2, 'lazy ensureScopeGuard must install scopeGuard when run-level enforceWriteScopes is true')
    assert.match(
      guards[1]({ name: 'write', agent: worker, arguments: { file_path: 'src/forbidden.js' } }),
      /outside the declared write scope of W1/,
    )
    assert.equal(
      guards[1]({ name: 'write', agent: worker, arguments: { file_path: 'src/allowed/ok.js' } }),
      undefined,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('NEW-6: readState returns an isolated clone and peekCachedState returns zero-clone reference', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atw-phase2-store-'))
  try {
    const lead = { id: 'session-lead' }
    const ctx = {
      agentTeams: {
        tryMembership: () => ({ root: lead, id: lead.id, role: 'lead', name: 'lead' }),
      },
      workingDirectory: { get: () => dir },
      artifactsDir: () => join(dir, '.dsh-artifacts'),
    }
    bridgeTeam(ctx)
    const store = createStore({ ctx, settings: { writeArtifacts: true, artifactsDir: '.agentteam' } })
    await store.mutateState(lead, () => ({
      workflowVersion: 1,
      runId: 'run-1',
      teamId: 'session-lead',
      objective: 'Test clone hygiene',
      items: [{ id: 'W1', owner: 'worker1', status: 'running', writeScopes: ['src/'] }],
      settings: { enforceWriteScopes: true },
    }))

    const read1 = await store.readState(lead)
    read1.items[0].status = 'MUTATED_OUTSIDE'

    // peekCachedState is synchronous and must not serialize the board at all.
    const originalParse = JSON.parse
    const originalStringify = JSON.stringify
    let parseCalls = 0
    let stringifyCalls = 0
    JSON.parse = (...args) => {
      parseCalls += 1
      return originalParse(...args)
    }
    JSON.stringify = (...args) => {
      stringifyCalls += 1
      return originalStringify(...args)
    }
    let peek1
    let peek2
    try {
      peek1 = store.peekCachedState(lead)
      peek2 = store.peekCachedState(lead)
    } finally {
      JSON.parse = originalParse
      JSON.stringify = originalStringify
    }
    assert.equal(parseCalls, 0, 'peekCachedState must not call JSON.parse')
    assert.equal(stringifyCalls, 0, 'peekCachedState must not call JSON.stringify')
    assert.equal(peek1, peek2, 'peekCachedState should return the exact cached reference without cloning')
    assert.equal(peek1.items[0].status, 'running', 'mutating readState output must not pollute memoryStates')

    const cloned = store.cachedState(lead)
    assert.notEqual(cloned, peek1, 'cachedState must still return a protective clone')
    cloned.items[0].status = 'MUTATED_CLONE'
    assert.equal(store.peekCachedState(lead).items[0].status, 'running')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('NEW-7: teamStateGetter prefers the zero-clone peekCachedState over cloning cachedState', () => {
  const lead = { id: 'session-lead' }
  const worker = { id: 'session-w1' }
  const state = {
    roleAssignments: {},
    items: [{ id: 'W1', owner: 'worker1', role: 'implementer', status: 'running', writeScopes: ['src/'] }],
  }
  const ctx = {
    agentTeams: {
      tryMembership(agent) {
        if (agent.id === worker.id) return { root: lead, id: worker.id, role: 'teammate', name: 'worker1' }
        if (agent.id === lead.id) return { root: lead, id: lead.id, role: 'lead', name: 'lead' }
        return undefined
      },
    },
  }
  bridgeTeam(ctx)
  let cachedStateCalls = 0
  const store = {
    peekCachedState: (agent) => (agent.id === lead.id ? state : null),
    cachedState: () => {
      cachedStateCalls += 1
      return state
    },
  }

  const getter = teamStateGetter(ctx, store)
  assert.equal(getter({ agent: worker }), state, 'teamStateGetter must return the cached reference unchanged')
  assert.equal(cachedStateCalls, 0, 'teamStateGetter must not fall back to cloning cachedState')

  const resolve = teamSubjectResolver(ctx, store)
  assert.deepEqual(resolve({ name: 'read', agent: worker }), { key: 'worker1', role: 'implementer' })
  assert.equal(resolve({ name: 'team_flow_status', agent: worker }), null, 'team_flow_* tools bypass the native role allow list')
  assert.equal(resolve({ name: 'read', agent: lead }), null)
  assert.equal(cachedStateCalls, 0)
})
