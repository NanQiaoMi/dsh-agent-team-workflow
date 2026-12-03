/**
 * Tests for the authenticated live-board snapshot route.
 *
 * The route is exercised through its real handler with a Connection double and
 * an in-memory Agent Teams double writing to a real temporary board, so every
 * status code and payload branch is covered without a browser.
 *
 * Run: node --test test/
 */

import assert from 'node:assert/strict'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveSettings } from '../lib/config.js'
import { registerDashboardRoute, SNAPSHOT_PATH } from '../lib/dashboard-route.js'
import { createStore } from '../lib/store.js'
import { createUsageLedger } from '../lib/telemetry.js'
import * as W from '../lib/workflow.js'
import { bridgeTeam } from './support/team-bridge.mjs'

const SETTINGS = resolveSettings({})
const NOW = '2026-11-01T00:00:00.000Z'

/** Minimal live-runtime double for one Lead plus one teammate. */
function createHarness(cwd) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const worker = { id: 'session-worker', session: { id: 'session-worker' } }
  const members = [
    { name: 'lead', role: 'lead', status: 'running', context: undefined },
    { name: 'impl', role: 'teammate', status: 'inactive', context: 'fresh' },
  ]
  const tasks = [{ id: 'task-2', revision: 3, status: 'in_progress', subject: 'Implement', ownerName: 'impl' }]
  const ctx = {
    logger: { info() {}, warn() {} },
    agents: { get: (id) => (id === lead.id ? lead : id === worker.id ? worker : undefined) },
    workingDirectory: { get: () => cwd, defaultDirectory: cwd },
    agentTeams: {
      tryMembership: (agent) => (agent.id === lead.id ? { root: lead, id: lead.id, name: 'lead', role: 'lead' } : undefined),
      listMembers: () => members,
      listTasks: () => tasks,
    },
  }
  return { ctx: bridgeTeam(ctx), lead, members, tasks }
}

/** Connection double capturing the one registered route. */
function createConnectionDouble() {
  const registered = []
  return {
    registered,
    fetch: {
      register(route) {
        registered.push(route)
        return () => {
          const index = registered.indexOf(route)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
  }
}

async function withWorkspace(fn) {
  const cwd = await mkdtemp(join(tmpdir(), 'atw-route-'))
  try {
    return await fn(cwd)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

/** Seed one planned run so the snapshot has real content. */
async function seedRun(harness, store) {
  const state = W.createRun({
    workflowVersion: W.WORKFLOW_VERSION,
    runId: 'run-route-1',
    teamId: 'session-lead',
    objective: 'Ship a verified module',
    acceptanceCriteria: ['works'],
    constraints: [],
    settings: {
      maxReviewRounds: 2,
      maxParallelItems: 4,
      workerContext: 'fresh',
      strictScopes: false,
      allowScopeOverlap: false,
      requireReviewEvidence: true,
    },
    items: [
      {
        id: 'W1',
        subject: 'Implement',
        owner: 'impl',
        role: 'implementer',
        writeScopes: ['src/'],
        blockedBy: [],
        definitionOfDone: ['works'],
        needsReview: true,
        reviewers: ['rev'],
        evidenceOptional: false,
        status: W.ITEM_STATUS.PENDING,
        taskId: 'task-2',
        report: null,
        reportSeq: 0,
        reviews: [],
        reviewSeq: 0,
        overrideReason: null,
        repairLog: [],
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    actor: 'lead',
    now: NOW,
  })
  await store.writeState(harness.lead, state)
}

test('the route registers one GET-only exact Fetch route under /api', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const connection = createConnectionDouble()
    const disposer = registerDashboardRoute({ connection, ctx: harness.ctx, store: createStore({ ctx: harness.ctx, settings: SETTINGS }), settings: SETTINGS })
    assert.equal(connection.registered.length, 1)
    assert.equal(connection.registered[0].path, SNAPSHOT_PATH)
    assert.match(SNAPSHOT_PATH, /^\/api\//)
    assert.deepEqual(connection.registered[0].methods, ['GET'])
    assert.equal(typeof connection.registered[0].fetch, 'function')
    disposer()
    assert.equal(connection.registered.length, 0)
  })
})

test('returns the live snapshot for a member session', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const store = createStore({ ctx: harness.ctx, settings: SETTINGS })
    await seedRun(harness, store)
    const connection = createConnectionDouble()
    registerDashboardRoute({ connection, ctx: harness.ctx, store, settings: SETTINGS })
    const response = await connection.registered[0].fetch(new Request(`http://localhost${SNAPSHOT_PATH}?session=session-lead`))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const payload = await response.json()
    assert.equal(payload.ok, true)
    assert.equal(payload.version, 2)
    assert.equal(payload.sessionId, 'session-lead')
    assert.equal(payload.run.id, 'run-route-1')
    assert.equal(payload.run.items.length, 1)
    assert.equal(payload.team.me.name, 'lead')
    assert.equal(payload.team.members.length, 2)
    assert.equal(payload.team.tasks[0].revision, 3)
    assert.equal(payload.diagnostics.boardSource, 'file')
  })
})

test('rejects malformed, unknown, and non-GET requests with the documented status codes', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const store = createStore({ ctx: harness.ctx, settings: SETTINGS })
    const connection = createConnectionDouble()
    registerDashboardRoute({ connection, ctx: harness.ctx, store, settings: SETTINGS })
    const route = connection.registered[0]

    const missing = await route.fetch(new Request(`http://localhost${SNAPSHOT_PATH}`))
    assert.equal(missing.status, 400)
    assert.match((await missing.json()).error, /session/)

    const invalid = await route.fetch(new Request(`http://localhost${SNAPSHOT_PATH}?session=../../etc`))
    assert.equal(invalid.status, 400)

    const unknown = await route.fetch(new Request(`http://localhost${SNAPSHOT_PATH}?session=session-missing`))
    assert.equal(unknown.status, 404)

    const post = await route.fetch(new Request(`http://localhost${SNAPSHOT_PATH}?session=session-lead`, { method: 'POST' }))
    assert.equal(post.status, 405)
  })
})

test('a session without a workflow board still returns the live roster', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const store = createStore({ ctx: harness.ctx, settings: SETTINGS })
    const connection = createConnectionDouble()
    registerDashboardRoute({ connection, ctx: harness.ctx, store, settings: SETTINGS })
    const response = await connection.registered[0].fetch(new Request(`http://localhost${SNAPSHOT_PATH}?session=session-lead`))
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.ok, true)
    assert.equal(payload.run, null)
    assert.equal(payload.diagnostics.boardSource, 'missing')
    assert.equal(payload.team.members.length, 2)
  })
})

test('a non-Team session returns a null run instead of failing', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const store = createStore({ ctx: harness.ctx, settings: SETTINGS })
    const connection = createConnectionDouble()
    registerDashboardRoute({ connection, ctx: harness.ctx, store, settings: SETTINGS })
    const response = await connection.registered[0].fetch(new Request(`http://localhost${SNAPSHOT_PATH}?session=session-worker`))
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.run, null)
    assert.equal(payload.team.me, null)
    assert.deepEqual(payload.team.members, [])
  })
})

test('a corrupt board degrades to a warning instead of a 500', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const store = createStore({ ctx: harness.ctx, settings: SETTINGS })
    const statePath = store.statePath(harness.lead)
    const { mkdir } = await import('node:fs/promises')
    await mkdir(join(statePath, '..'), { recursive: true })
    await writeFile(statePath, '{not json', 'utf8')
    const connection = createConnectionDouble()
    registerDashboardRoute({ connection, ctx: harness.ctx, store, settings: SETTINGS })
    const response = await connection.registered[0].fetch(new Request(`http://localhost${SNAPSHOT_PATH}?session=session-lead`))
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.run, null)
    assert.ok(payload.diagnostics.warnings.some((warning) => /unreadable/.test(warning)), payload.diagnostics.warnings.join('; '))
  })
})

test('the snapshot settles expired proposals and persists the decision', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const store = createStore({ ctx: harness.ctx, settings: SETTINGS })
    await seedRun(harness, store)
    const state = await store.readState(harness.lead)
    const proposal = W.proposeDecision(state, {
      by: 'impl',
      kind: 'dod',
      itemId: 'W1',
      text: 'also cover the empty case',
      settings: { proposalTimeoutMinutes: 15 },
      members: [{ name: 'lead', role: 'lead' }, { name: 'impl', role: 'teammate' }, { name: 'rev', role: 'teammate' }],
      now: NOW,
    })
    // The window has already closed and one affected member voted yes.
    W.voteDecision(state, { proposalId: proposal.id, by: 'impl', vote: 'yes', settings: { proposalTimeoutMinutes: 15 }, members: [{ name: 'lead', role: 'lead' }, { name: 'impl', role: 'teammate' }, { name: 'rev', role: 'teammate' }], now: NOW })
    state.proposals[0].deadline = new Date(Date.parse(NOW) - 60_000).toISOString()
    await store.writeState(harness.lead, state)

    const connection = createConnectionDouble()
    registerDashboardRoute({ connection, ctx: harness.ctx, store, settings: SETTINGS })
    const response = await connection.registered[0].fetch(new Request(`http://dashboard.invalid${SNAPSHOT_PATH}?session=session-lead`))
    assert.equal(response.status, 200)
    const payload = await response.json()
    const shown = payload.run.collaboration.proposals.find((candidate) => candidate.id === proposal.id)
    assert.equal(shown.status, 'accepted', 'the board shows the settled decision without waiting for a tool call')
    assert.equal(shown.autoResolved, true)
    assert.equal(payload.run.items[0].openProposals, 0, 'the settled blocking proposal no longer blocks the item')
    const persisted = await store.readState(harness.lead)
    assert.equal(persisted.proposals[0].status, 'accepted', 'settlement is persisted so other members agree')
  })
})

test('revalidates with ETag/304 and re-fetches after a revision change', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const store = createStore({ ctx: harness.ctx, settings: SETTINGS })
    await seedRun(harness, store)
    const connection = createConnectionDouble()
    registerDashboardRoute({ connection, ctx: harness.ctx, store, settings: SETTINGS })
    const route = connection.registered[0]
    const first = await route.fetch(new Request(`http://localhost${SNAPSHOT_PATH}?session=session-lead`))
    assert.equal(first.status, 200)
    const etag = first.headers.get('etag')
    assert.match(etag, /^"atw-session-lead-\d+-[0-9a-f]{12}"$/)
    const firstPayload = await first.json()
    assert.equal(typeof firstPayload.rev, 'number')

    const revalidated = await route.fetch(new Request(`http://localhost${SNAPSHOT_PATH}?session=session-lead`, {
      headers: { 'if-none-match': etag },
    }))
    assert.equal(revalidated.status, 304)
    assert.equal(revalidated.headers.get('etag'), etag)
    assert.equal(await revalidated.text(), '')

    // A new revision must invalidate the old tag.
    const state = await store.readState(harness.lead)
    await store.writeState(harness.lead, state)
    const changed = await route.fetch(new Request(`http://localhost${SNAPSHOT_PATH}?session=session-lead`, {
      headers: { 'if-none-match': etag },
    }))
    assert.equal(changed.status, 200)
    assert.notEqual(changed.headers.get('etag'), etag)
  })
})

test('supports sections=core and the since_rev delta fast path', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const store = createStore({ ctx: harness.ctx, settings: SETTINGS })
    await seedRun(harness, store)
    const connection = createConnectionDouble()
    registerDashboardRoute({ connection, ctx: harness.ctx, store, settings: SETTINGS })
    const route = connection.registered[0]

    const full = await (await route.fetch(new Request(`http://localhost${SNAPSHOT_PATH}?session=session-lead`))).json()
    assert.ok(Array.isArray(full.run.events))

    const core = await (await route.fetch(new Request(`http://localhost${SNAPSHOT_PATH}?session=session-lead&sections=core`))).json()
    assert.deepEqual(core.run.events, [])
    assert.deepEqual(core.run.collaboration.channel_tail, [])

    const state = await store.readState(harness.lead)
    const delta = await (await route.fetch(new Request(`http://localhost${SNAPSHOT_PATH}?session=session-lead&since_rev=${state.rev}`))).json()
    assert.equal(delta.unchanged, true)
    assert.equal(delta.rev, state.rev)
  })
})

test('routeCaching resolves on by default and can be disabled', () => {
  assert.equal(resolveSettings({}).routeCaching, true)
  assert.equal(resolveSettings({ routeCaching: false }).routeCaching, false)
})

test('a clean-board GET never creates .agentteam/devkit', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const store = createStore({ ctx: harness.ctx, settings: SETTINGS })
    const connection = createConnectionDouble()
    registerDashboardRoute({ connection, ctx: harness.ctx, store, settings: SETTINGS })
    const response = await connection.registered[0].fetch(new Request(`http://localhost${SNAPSHOT_PATH}?session=session-lead`))
    assert.equal(response.status, 200)
    await assert.rejects(access(join(cwd, '.agentteam', 'devkit')), /ENOENT/, 'a read-only GET must not seed the devkit')
  })
})

test('member status changes invalidate the ETag even when rev is unchanged', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const store = createStore({ ctx: harness.ctx, settings: SETTINGS })
    await seedRun(harness, store)
    const connection = createConnectionDouble()
    registerDashboardRoute({ connection, ctx: harness.ctx, store, settings: SETTINGS })
    const route = connection.registered[0]
    const url = `http://localhost${SNAPSHOT_PATH}?session=session-lead`

    const first = await route.fetch(new Request(url))
    assert.equal(first.status, 200)
    const etag = first.headers.get('etag')
    const rev = (await first.json()).rev

    harness.members[1].status = 'running'
    const changed = await route.fetch(new Request(url, { headers: { 'if-none-match': etag } }))
    assert.equal(changed.status, 200, 'roster changes must not be hidden by a revision-only 304')
    assert.notEqual(changed.headers.get('etag'), etag)
    const payload = await changed.json()
    assert.equal(payload.rev, rev, 'the state revision itself did not change')
    assert.equal(payload.team.members.find((member) => member.name === 'impl').status, 'running')
  })
})

test('an unchanged cache hit reuses the serialized body without JSON parse/stringify', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const store = createStore({ ctx: harness.ctx, settings: SETTINGS })
    await seedRun(harness, store)
    const connection = createConnectionDouble()
    registerDashboardRoute({ connection, ctx: harness.ctx, store, settings: SETTINGS })
    const route = connection.registered[0]
    const url = `http://localhost${SNAPSHOT_PATH}?session=session-lead`

    const first = await route.fetch(new Request(url))
    assert.equal(first.status, 200)
    const etag = first.headers.get('etag')

    const originalParse = JSON.parse
    const originalStringify = JSON.stringify
    let parses = 0
    let stringifies = 0
    JSON.parse = (...args) => {
      parses += 1
      return originalParse(...args)
    }
    JSON.stringify = (...args) => {
      stringifies += 1
      return originalStringify(...args)
    }
    let status
    let nextEtag
    let text
    try {
      const second = await route.fetch(new Request(url))
      status = second.status
      nextEtag = second.headers.get('etag')
      text = await second.text()
    } finally {
      JSON.parse = originalParse
      JSON.stringify = originalStringify
    }
    assert.equal(status, 200)
    assert.equal(nextEtag, etag)
    assert.equal(parses, 0, 'a body-cache hit must not parse JSON')
    assert.equal(stringifies, 0, 'a body-cache hit must not re-serialize the board')
    assert.equal(JSON.parse(text).ok, true)
  })
})

test('the efficiency view reads the token ledger and a new sample invalidates the ETag (docs/44 B1)', () => {
  return withWorkspace(async (cwd) => {
    const harness = createHarness(cwd)
    const store = createStore({ ctx: harness.ctx, settings: SETTINGS })
    await seedRun(harness, store)
    const teamId = (await store.readState(harness.lead)).teamId
    const usageLedger = createUsageLedger()
    usageLedger.note(teamId, null, { name: 'impl', role: 'implementer' }, { uncachedInputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 })
    const connection = createConnectionDouble()
    registerDashboardRoute({ connection, ctx: harness.ctx, store, settings: SETTINGS, usageLedger })
    const route = connection.registered[0]
    const url = `http://localhost${SNAPSHOT_PATH}?session=session-lead`

    const first = await route.fetch(new Request(url))
    assert.equal(first.status, 200)
    const etag = first.headers.get('etag')
    const payload = await first.json()
    assert.equal(payload.run.efficiency.members.find((member) => member.name === 'impl').tokens, 120)

    usageLedger.note(teamId, null, { name: 'impl', role: 'implementer' }, { uncachedInputTokens: 400, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 })
    const changed = await route.fetch(new Request(url, { headers: { 'if-none-match': etag } }))
    assert.equal(changed.status, 200, 'a ledger sample must not be hidden by a revision-only 304')
    assert.equal((await changed.json()).run.efficiency.members.find((member) => member.name === 'impl').tokens, 420)

    const offConnection = createConnectionDouble()
    registerDashboardRoute({ connection: offConnection, ctx: harness.ctx, store, settings: resolveSettings({ boardEfficiency: false }), usageLedger })
    const off = await offConnection.registered[0].fetch(new Request(url))
    assert.equal((await off.json()).run.efficiency, null, 'boardEfficiency: false drops the block')
  })
})
