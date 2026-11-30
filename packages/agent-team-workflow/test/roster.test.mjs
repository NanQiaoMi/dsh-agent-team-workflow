/**
 * Roster port tests against a faithful fake of the DSH ≥ 0.2.1-rc.2 subagent
 * runtime: `rootOf` / `namesOf` / `listDescendants` with Session ids,
 * `sendMessage(sender, targetSessionId, content, { signal })`,
 * `startActivation(spec)` and `interrupt(targetSessionId, authority)`.
 *
 * The rest of the suite drives the plugin through a legacy-double bridge
 * (`test/support/team-bridge.mjs`), so these tests are what pin the real API
 * contract the plugin ships against.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { asRoster, createRoster, isSpawnableName, leafNameOf, LEAD_NAME } from '../lib/roster.js'

const ROOT = { id: 'session-lead', session: { id: 'session-lead' } }
const IMPL = { id: 'session-impl', session: { id: 'session-impl' } }
const REV = { id: 'session-rev', session: { id: 'session-rev' } }
const OUTSIDER = { id: 'session-outsider', session: { id: 'session-outsider' } }

/**
 * Build a fake Host with both services the port talks to.
 * @param options - `{ enabled, rows, failNames }`.
 * @returns `{ ctx, calls }`.
 */
function makeHost({ enabled = true, rows = null, failNames = false } = {}) {
  const calls = { sent: [], started: [], interrupted: [] }
  const rootByAgent = new Map([
    [ROOT, ROOT],
    [IMPL, ROOT],
    [REV, ROOT],
  ])
  const nameByAgent = new Map([
    [ROOT, LEAD_NAME],
    [IMPL, 'impl'],
    [REV, 'rev'],
  ])
  const catalog = rows ?? [
    { kind: 'child', id: IMPL.id, name: 'impl', path: 'impl', depth: 1, parentId: ROOT.id, activity: 'running', provider: 'spawn' },
    { kind: 'child', id: REV.id, name: 'rev', path: 'rev', depth: 1, parentId: ROOT.id, activity: 'inactive', provider: 'fork' },
  ]
  const ctx = {
    agentTeams: {
      isEnabled: () => enabled,
      setEnabled: () => {},
      createTask: async () => ({}),
      getTask: () => null,
      listTasks: () => [],
      updateTask: async () => ({}),
    },
    subagents: {
      rootOf(agent) {
        const root = rootByAgent.get(agent)
        if (root === undefined) throw new Error('not a tree member')
        return root
      },
      namesOf(agent) {
        if (failNames) throw new Error('not resident')
        const name = nameByAgent.get(agent)
        if (name === undefined) throw new Error('not resident')
        return name === LEAD_NAME ? { self: LEAD_NAME } : { self: name, parent: LEAD_NAME }
      },
      async listDescendants(rootId) {
        assert.equal(rootId, ROOT.id)
        return catalog
      },
      async sendMessage(sender, targetId, content, options) {
        assert.ok(options?.signal !== undefined, 'sendMessage requires a signal')
        calls.sent.push({ from: sender.id, to: targetId, text: content[0].text })
        return { messageId: `msg-${calls.sent.length}` }
      },
      async startActivation(spec) {
        calls.started.push(spec)
        return { childId: 'session-new', name: spec.name, messageId: 'msg-new' }
      },
      interrupt(targetId, authority) {
        calls.interrupted.push({ targetId, authority })
      },
      getProvider: (name) => ({ name }),
    },
  }
  return { ctx, calls }
}

test('identify resolves lead, member and outsider from Team enablement', () => {
  const { ctx } = makeHost()
  const roster = createRoster({ ctx })
  assert.deepEqual(roster.tryMembership(ROOT), { id: ROOT.id, name: 'lead', role: 'lead', root: ROOT })
  assert.deepEqual(roster.tryMembership(IMPL), { id: IMPL.id, name: 'impl', role: 'teammate', root: ROOT })
  assert.equal(roster.tryMembership(OUTSIDER), undefined)
  assert.equal(roster.isLead(ROOT), true)
  assert.equal(roster.isLead(IMPL), false)
  assert.equal(roster.rootOf(IMPL), ROOT)

  const disabled = createRoster({ ctx: makeHost({ enabled: false }).ctx })
  assert.equal(disabled.tryMembership(ROOT), undefined)
  assert.throws(() => disabled.membership(IMPL), /enable Team mode first/)
})

test('an unnamed or unresident member falls back to its Session id', () => {
  const { ctx } = makeHost({ failNames: true })
  const roster = createRoster({ ctx })
  assert.equal(roster.tryMembership(IMPL).name, IMPL.id)
})

test('listMembers maps catalog rows and marks activity', async () => {
  const { ctx } = makeHost()
  const roster = createRoster({ ctx })
  const members = await roster.listMembers(IMPL)
  assert.deepEqual(members.map((m) => [m.name, m.role, m.status]), [
    ['lead', 'lead', 'running'],
    ['impl', 'teammate', 'running'],
    ['rev', 'teammate', 'inactive'],
  ])
  assert.equal(members[1].context, 'spawn')
  assert.equal(members[2].context, 'fork')
})

test('listMembers ignores diagnostics and the Lead duplicate', async () => {
  const { ctx } = makeHost({
    rows: [
      { kind: 'child', id: ROOT.id, name: 'lead', path: 'lead', depth: 1, parentId: ROOT.id, activity: 'running' },
      { kind: 'diagnostic', id: 'session-broken', parentId: ROOT.id, depth: 1, reason: 'corrupt' },
      { kind: 'child', id: IMPL.id, path: 'impl', depth: 1, parentId: ROOT.id, activity: 'running' },
    ],
  })
  const roster = createRoster({ ctx })
  const members = await roster.listMembers(ROOT)
  assert.deepEqual(members.map((m) => m.name), ['lead', 'impl'])
})

test('resolveId maps names to Session ids and lead to the root', async () => {
  const { ctx } = makeHost()
  const roster = createRoster({ ctx })
  assert.equal(await roster.resolveId(IMPL, 'rev'), REV.id)
  assert.equal(await roster.resolveId(IMPL, 'lead'), ROOT.id)
  assert.equal(await roster.resolveId(IMPL, 'nobody'), null)
})

test('sendMessage delivers to the target Session id and fails soft on unknown names', async () => {
  const { ctx, calls } = makeHost()
  const roster = createRoster({ ctx })
  await roster.sendMessage(IMPL, { target: 'rev', content: [{ type: 'text', text: 'ping' }] })
  assert.deepEqual(calls.sent, [{ from: IMPL.id, to: REV.id, text: 'ping' }])
  await assert.rejects(
    () => roster.sendMessage(IMPL, { target: 'ghost', content: [] }),
    /is not a live Team member/,
  )
})

test('spawnTeammate passes the activation spec the runtime expects', async () => {
  const { ctx, calls } = makeHost()
  const roster = createRoster({ ctx })
  const signal = new AbortController().signal
  const activation = await roster.spawnTeammate(ROOT, {
    name: 'worker-a',
    description: 'implement the item',
    prompt: [{ type: 'text', text: 'do it' }],
    context: 'fork',
    signal,
  })
  assert.equal(activation.name, 'worker-a')
  const spec = calls.started[0]
  assert.equal(spec.provider, 'fork')
  assert.equal(spec.name, 'worker-a')
  assert.equal(spec.label, 'implement the item')
  assert.equal(spec.parent, ROOT)
  assert.equal(spec.delivery, 'parent')
  assert.equal(spec.signal, signal)
  assert.deepEqual(spec.prompt, [{ type: 'text', text: 'do it' }])
})

test('spawnTeammate defaults fresh context to the spawn provider and rejects bad names', async () => {
  const { ctx, calls } = makeHost()
  const roster = createRoster({ ctx })
  await roster.spawnTeammate(ROOT, { name: 'worker-b', prompt: [{ type: 'text', text: 'x' }] })
  assert.equal(calls.started[0].provider, 'spawn')
  assert.equal(calls.started[0].label, 'worker-b for the Agent Team workflow')
  await assert.rejects(
    () => roster.spawnTeammate(ROOT, { name: 'lead', prompt: [] }),
    /not a spawnable member name/,
  )
  await assert.rejects(
    () => roster.spawnTeammate(ROOT, { name: 'Worker-B', prompt: [] }),
    /not a spawnable member name/,
  )
  assert.equal(calls.started.length, 1)
})

test('interrupt passes ancestor authority for the resolved Session id', async () => {
  const { ctx, calls } = makeHost()
  const roster = createRoster({ ctx })
  await roster.interrupt(ROOT, 'rev')
  assert.deepEqual(calls.interrupted, [{ targetId: REV.id, authority: { kind: 'ancestor', agent: ROOT } }])
  await assert.rejects(() => roster.interrupt(ROOT, 'ghost'), /is not a live Team member/)
})

test('name helpers follow the runtime catalog rule', () => {
  assert.equal(leafNameOf('lead/worker-a'), 'worker-a')
  assert.equal(leafNameOf('worker-a'), 'worker-a')
  assert.equal(leafNameOf(''), null)
  assert.equal(leafNameOf(undefined), null)
  assert.equal(isSpawnableName('worker-a'), true)
  assert.equal(isSpawnableName('lead'), false)
  assert.equal(isSpawnableName('1worker'), false)
  assert.equal(isSpawnableName('a'.repeat(33)), false)
  assert.equal(isSpawnableName('a'.repeat(32)), true)
})

test('asRoster accepts a port, a context, or nothing', () => {
  const { ctx } = makeHost()
  const roster = createRoster({ ctx })
  assert.equal(asRoster(roster), roster)
  const fromContext = asRoster(ctx)
  assert.equal(typeof fromContext.tryMembership, 'function')
  assert.equal(fromContext.tryMembership(IMPL).name, 'impl')
  assert.equal(asRoster(null), null)
  assert.equal(asRoster({}), null)
})
