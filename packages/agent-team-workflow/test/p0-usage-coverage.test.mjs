/**
 * P0 measurement fix: token capture must cover every member, including those
 * whose session already ended, and the A/B summarizer must refuse to compare
 * token totals from partial captures.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { computeUsage, createUsageLedger, expectedUsageMembers, normalizeTokenTotals } from '../lib/telemetry.js'
import { phaseTimings, runMetrics, usageCoverage } from '../bench/summarize-ab-runs.mjs'

const T = (input, output = 0, read = 0, write = 0) => ({
  uncachedInputTokens: input,
  outputTokens: output,
  cacheReadTokens: read,
  cacheWriteTokens: write,
})

const ITEMS = [
  { id: 'a', owner: 'worker-a', reviewers: ['reviewer'] },
  { id: 'b', owner: 'worker-b', reviewers: ['reviewer'] },
]

test('normalizeTokenTotals accepts flat and nested projections and rejects empty ones', () => {
  assert.deepEqual(normalizeTokenTotals({ totals: T(1, 2, 3, 4) }), T(1, 2, 3, 4))
  assert.deepEqual(normalizeTokenTotals({ outputTokens: 5 }), T(0, 5, 0, 0))
  assert.equal(normalizeTokenTotals({}), null)
  assert.equal(normalizeTokenTotals(null), null)
})

test('the usage ledger keeps the freshest cumulative sample per member and run', () => {
  let clock = 0
  const ledger = createUsageLedger({ now: () => `t${++clock}` })
  assert.equal(ledger.note('team', 'run-1', { name: 'worker-a', role: 'implementer' }, T(100, 10)), true)
  ledger.note('team', 'run-1', { name: 'worker-a', role: 'teammate' }, T(50, 30))
  const [entry] = ledger.entries('team', 'run-1')
  assert.deepEqual(entry.totals, T(100, 30), 'counters are cumulative, so the field-wise max wins')
  assert.equal(entry.role, 'implementer', 'a specific role is not overwritten by the generic teammate')
  assert.equal(entry.samples, 2)

  ledger.note('team', 'run-2', { name: 'worker-a', role: 'implementer' }, T(7))
  assert.deepEqual(ledger.entries('team', 'run-2')[0].totals, T(7), 'a new run restarts the member row')
  assert.equal(ledger.entries('team', 'run-1').length, 0)
  assert.equal(ledger.note('', 'run-2', { name: 'x' }, T(1)), false)
  assert.equal(ledger.note('team', 'run-2', { name: 'x' }, {}), false)

  const throwing = () => {
    throw new Error('session detached')
  }
  assert.equal(ledger.sample('team', 'run-2', { name: 'gone' }, { id: 'gone' }, throwing), false)
  ledger.clearTeam('team')
  assert.deepEqual(ledger.entries('team'), [])
})

test('expectedUsageMembers lists the Lead plus every owner and reviewer', () => {
  assert.deepEqual(expectedUsageMembers({ items: ITEMS }), ['lead', 'worker-a', 'reviewer', 'worker-b'])
  assert.deepEqual(expectedUsageMembers({ items: [] }), [])
  assert.deepEqual(expectedUsageMembers(null), [])
})

test('computeUsage merges ledger members that are no longer live and reports full coverage', () => {
  const state = { items: ITEMS }
  const usage = computeUsage({
    members: [{ name: 'lead', role: 'lead', agent: { id: 'lead' } }],
    read: (agent) => (agent?.id === 'lead' ? { totals: T(100, 10, 900) } : null),
    state,
    ledger: [
      { name: 'worker-a', role: 'implementer', totals: T(200, 20) },
      { name: 'worker-b', role: 'teammate', totals: T(300, 30) },
      { name: 'reviewer', role: 'reviewer', totals: T(50, 5) },
      { name: 'lead', role: 'lead', totals: T(90, 10, 800) },
    ],
  })
  assert.deepEqual(Object.keys(usage.members).sort(), ['lead', 'reviewer', 'worker-a', 'worker-b'])
  assert.equal(usage.members.lead.cacheReadTokens, 900, 'a live read newer than the ledger wins')
  assert.equal(usage.totals.uncachedInputTokens, 650)
  assert.equal(usage.byRole.worker.totalTokens, 550)
  assert.equal(usage.byRole.reviewer.totalTokens, 55)
  assert.equal(usage.coverage.complete, true)
  assert.deepEqual(usage.coverage.missing, [])
  assert.deepEqual(usage.coverage.fromLedger.sort(), ['reviewer', 'worker-a', 'worker-b'])
})

test('computeUsage flags missing members instead of silently under-reporting', () => {
  const usage = computeUsage({
    members: [{ name: 'lead', role: 'lead', agent: { id: 'lead' } }],
    read: () => ({ totals: T(10) }),
    state: { items: ITEMS },
  })
  assert.equal(usage.coverage.complete, false)
  assert.deepEqual(usage.coverage.missing, ['worker-a', 'reviewer', 'worker-b'])
})

test('computeUsage keeps members persisted by an earlier capture (plugin reload)', () => {
  const state = { items: [{ id: 'a', owner: 'worker-a', reviewers: [] }], usage: { members: { 'worker-a': T(40, 4) } } }
  const usage = computeUsage({
    members: [{ name: 'lead', role: 'lead', agent: { id: 'lead' } }],
    read: () => ({ totals: T(10) }),
    state,
  })
  assert.deepEqual(usage.members['worker-a'].uncachedInputTokens, 40)
  assert.equal(usage.coverage.complete, true)
})

test('computeUsage without items or a projection keeps its old shape (no coverage)', () => {
  const usage = computeUsage({ members: [], read: null })
  assert.equal(usage.coverage, undefined)
  assert.deepEqual(usage.members, {})
})

function stateWith({ members, items = ITEMS, events = [], routing = null }) {
  return {
    runId: 'r',
    phase: 'finalized',
    createdAt: '2026-01-01T00:00:00.000Z',
    finalizedAt: '2026-01-01T00:05:00.000Z',
    items: items.map((item) => ({ ...item, status: 'approved', reviews: [] })),
    events,
    usage: {
      members,
      totals: Object.values(members).reduce((acc, t) => ({
        uncachedInputTokens: acc.uncachedInputTokens + t.uncachedInputTokens,
        outputTokens: acc.outputTokens + t.outputTokens,
        cacheReadTokens: acc.cacheReadTokens + t.cacheReadTokens,
        cacheWriteTokens: acc.cacheWriteTokens + t.cacheWriteTokens,
      }), T(0)),
      ...(routing ? { routing } : {}),
    },
  }
}

test('the summarizer excludes token totals of partial captures but keeps the Lead row', () => {
  const partial = stateWith({ members: { lead: T(100, 0, 300) } })
  assert.deepEqual(usageCoverage(partial).missing, ['worker-a', 'reviewer', 'worker-b'])
  const metrics = runMetrics(partial)
  assert.equal(metrics.usageComplete, false)
  assert.equal(metrics.totalTokens, null)
  assert.equal(metrics.cacheHitRatio, null)
  assert.equal(metrics.leadTokens, 400)

  const full = stateWith({
    members: { lead: T(100), 'worker-a': T(10), 'worker-b': T(10), reviewer: T(5) },
    routing: { lead: { calls: 6 }, 'worker-a': { calls: 4 }, reviewer: { calls: 3 } },
  })
  const fullMetrics = runMetrics(full)
  assert.equal(fullMetrics.usageComplete, true)
  assert.equal(fullMetrics.totalTokens, 125)
  assert.equal(fullMetrics.leadCalls, 6)
  assert.equal(fullMetrics.modelCalls, 13)
})

test('phaseTimings splits implement and review time per item, including a rework cycle', () => {
  const at = (s) => new Date(Date.parse('2026-01-01T00:00:00.000Z') + s * 1000).toISOString()
  const items = [
    { id: 'a', owner: 'w', reviewers: ['r'] },
    { id: 'docs', owner: 'w', reviewers: ['r'], blockedBy: ['a'] },
  ]
  const events = [
    { at: at(1), type: 'git/worktree', detail: 'a .agentteam/worktrees/run/a' },
    { at: at(21), type: 'item/reported', detail: 'a: done' },
    { at: at(61), type: 'review/submitted', detail: 'a round 1: approve_with_nits' },
    { at: at(62), type: 'git/worktree', detail: 'docs .agentteam/worktrees/run/docs' },
    { at: at(92), type: 'item/reported', detail: 'docs: done' },
    { at: at(112), type: 'review/submitted', detail: 'docs round 1: request_changes' },
    { at: at(142), type: 'item/responded', detail: 'docs: responded to 1 finding(s)' },
    { at: at(150), type: 'item/reported', detail: 'docs: round 2' },
    { at: at(160), type: 'review/submitted', detail: 'docs round 3: approve' },
    { at: at(200), type: 'run/finalized', actor: 'orchestrator' },
  ]
  const timings = phaseTimings({ createdAt: at(0), items, events })
  assert.deepEqual(timings.items.a, { implementMs: 20_000, reviewMs: 40_000, reviewRounds: 1 })
  assert.deepEqual(timings.items.docs, { implementMs: 60_000, reviewMs: 38_000, reviewRounds: 2 })
  assert.equal(timings.implementMs, 80_000)
  assert.equal(timings.reviewMs, 78_000)

  const pending = phaseTimings({ createdAt: at(0), items: [items[0]], events: events.slice(0, 2) })
  assert.equal(pending.implementMs, null, 'an item that never reached approval is not measured')
})

test('runMetrics counts Lead actions recorded after the run finalized', () => {
  const state = stateWith({
    members: { lead: T(1), 'worker-a': T(1), 'worker-b': T(1), reviewer: T(1) },
    events: [
      { at: '2026-01-01T00:05:00.000Z', type: 'run/finalized', actor: 'orchestrator' },
      { at: '2026-01-01T00:05:40.000Z', type: 'gate/failed', actor: 'lead' },
    ],
  })
  assert.equal(runMetrics(state).leadEventsAfterFinalize, 1)
})
