/**
 * PR-5: prefix-cache observability and creation-time tool-history compaction.
 *
 * The ratio and switch counters are pure arithmetic on the Host's token
 * projection; the compactor is a `finalizeContent` transform the Host applies
 * once when a result is created. None of these tests claim a live token saving
 * (ADR-008): they pin the mechanics that make a live A/B measurable.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildSnapshot } from '../lib/dashboard.js'
import { renderReportMarkdown } from '../lib/protocol.js'
import { cacheHitRatioOf, computeUsage } from '../lib/telemetry.js'
import { createHistoryCompactor, wrapToolDefinitions } from '../lib/tools/shared.js'

test('cacheHitRatio is input-side only and rounded to four decimals', () => {
  assert.equal(cacheHitRatioOf({ cacheReadTokens: 0, uncachedInputTokens: 0, cacheWriteTokens: 0 }), 0)
  assert.equal(cacheHitRatioOf({ cacheReadTokens: 750, uncachedInputTokens: 250, cacheWriteTokens: 0 }), 0.75)
  assert.equal(cacheHitRatioOf({ cacheReadTokens: 1, uncachedInputTokens: 2, cacheWriteTokens: 1 }), 0.25)
  // Output tokens never enter the denominator.
  assert.equal(cacheHitRatioOf({ cacheReadTokens: 900, uncachedInputTokens: 100, cacheWriteTokens: 0, outputTokens: 99_999 }), 0.9)
})

test('computeUsage reports per-member, per-role and total cache hit ratios plus metrics', () => {
  const members = [
    { name: 'lead', role: 'lead', agent: { id: 'lead' } },
    { name: 'impl', role: 'implementer', agent: { id: 'impl' } },
  ]
  const table = {
    lead: { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 300, cacheWriteTokens: 0 },
    impl: { uncachedInputTokens: 400, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }
  const routing = {
    lead: { switches: 2 },
    impl: { switches: 0 },
  }
  const usage = computeUsage({
    members,
    read: (agent) => ({ totals: table[agent.id] }),
    routing,
    metrics: { toolSurfaceMutations: 0 },
  })
  assert.equal(usage.members.lead.cacheHitRatio, 0.75)
  assert.equal(usage.members.impl.cacheHitRatio, 0)
  assert.equal(usage.byRole.lead.cacheHitRatio, 0.75)
  assert.equal(usage.byRole.worker.cacheHitRatio, 0)
  assert.equal(usage.totals.cacheHitRatio, 0.375)
  assert.equal(usage.cacheHitRatio, 0.375)
  assert.equal(usage.metrics.toolSurfaceMutations, 0)
  assert.equal(usage.metrics.thinkingModelSwitches, 2)
})

test('computeUsage without a token projection still exposes metrics', () => {
  const usage = computeUsage({ members: [], read: null, routing: { a: { switches: 1 } }, metrics: { toolSurfaceMutations: 4 } })
  assert.equal(usage.metrics.toolSurfaceMutations, 4)
  assert.equal(usage.metrics.thinkingModelSwitches, 1)
  assert.equal(usage.cacheHitRatio, 0)
})

test('the report renders a prefix cache health section', () => {
  const usage = computeUsage({
    members: [{ name: 'lead', role: 'lead', agent: { id: 'lead' } }],
    read: () => ({ totals: { uncachedInputTokens: 100, outputTokens: 0, cacheReadTokens: 300, cacheWriteTokens: 0 } }),
    routing: { lead: { switches: 3 } },
    metrics: { toolSurfaceMutations: 0 },
  })
  const state = {
    runId: 'run-cache',
    phase: 'finalized',
    objective: 'Cache',
    acceptanceCriteria: [],
    constraints: [],
    items: [],
    escalations: [],
    events: [],
    usage,
  }
  const markdown = renderReportMarkdown(state, { pass: true, itemGates: [], teamFailures: [] })
  assert.match(markdown, /## Prefix cache health/)
  assert.match(markdown, /cache hit ratio \(input side\): 75\.0%/)
  assert.match(markdown, /tool-surface mutations: 0/)
  assert.match(markdown, /thinking\/model switches: 3/)
})

test('the dashboard usage block carries cacheHitRatio and metrics', () => {
  const snapshot = buildSnapshot({
    state: {
      runId: 'run-cache',
      phase: 'finalized',
      objective: 'Cache',
      acceptanceCriteria: [],
      constraints: [],
      items: [],
      escalations: [],
      events: [],
      usage: {
        capturedAt: '2026-11-01T00:00:00.000Z',
        members: { lead: { uncachedInputTokens: 100, outputTokens: 0, cacheReadTokens: 300, cacheWriteTokens: 0, cacheHitRatio: 0.75 } },
        totals: { uncachedInputTokens: 100, outputTokens: 0, cacheReadTokens: 300, cacheWriteTokens: 0, cacheHitRatio: 0.75 },
        cacheHitRatio: 0.75,
        metrics: { toolSurfaceMutations: 0, thinkingModelSwitches: 2 },
      },
    },
    team: { me: { name: 'lead', role: 'lead' }, members: [], tasks: [] },
    artifacts: {},
    diagnostics: { warnings: [] },
    sessionId: 'session-lead',
    now: '2026-11-01T00:00:00.000Z',
  })
  assert.equal(snapshot.run.usage.cacheHitRatio, 0.75)
  assert.equal(snapshot.run.usage.totals.cacheHitRatio, 0.75)
  assert.equal(snapshot.run.usage.members.lead.cacheHitRatio, 0.75)
  assert.equal(snapshot.run.usage.metrics.toolSurfaceMutations, 0)
  assert.equal(snapshot.run.usage.metrics.thinkingModelSwitches, 2)
})

const exec = (rev, name = 'team_flow_status', args = {}) => ({ name, agent: { id: 'agent-1' }, arguments: args })
const result = (value, chars = 200) => ({
  value,
  content: [{ type: 'text', text: 'x'.repeat(chars) }],
})

test('the compactor leaves small first results untouched', () => {
  const compact = createHistoryCompactor()
  assert.equal(compact(exec(5), result({ rev: 5 }, 200)), undefined)
})

test('the compactor replaces an over-threshold result with a compact stub', () => {
  const compact = createHistoryCompactor()
  const content = compact(exec(5), result({ rev: 5, items: [1, 2, 3], phase: 'running' }, 20_000))
  assert.equal(Array.isArray(content), true)
  const stub = JSON.parse(content[0].text)
  assert.equal(stub.compacted, true)
  assert.equal(stub.rev, 5)
  assert.equal(stub.total_chars, 20_000)
  assert.equal(stub.summary.items, 3)
  assert.equal(stub.summary.phase, 'running')
  assert.equal(stub.unchanged, undefined)
})

test('a repeated call on the same rev returns an unchanged stub even when small', () => {
  const compact = createHistoryCompactor()
  assert.equal(compact(exec(7), result({ rev: 7 }, 200)), undefined)
  const content = compact(exec(7), result({ rev: 7 }, 200))
  const stub = JSON.parse(content[0].text)
  assert.equal(stub.compacted, true)
  assert.equal(stub.unchanged, true)
  assert.equal(stub.rev, 7)
  // A new rev is a normal result again.
  assert.equal(compact(exec(8), result({ rev: 8 }, 200)), undefined)
})

test('two reads of different items at the same rev are not collapsed', () => {
  const compact = createHistoryCompactor()
  assert.equal(compact(exec(9, 'team_flow_read', { id: 'W1' }), result({ rev: 9 }, 200)), undefined)
  assert.equal(compact(exec(9, 'team_flow_read', { id: 'W2' }), result({ rev: 9 }, 200)), undefined)
  const repeat = compact(exec(9, 'team_flow_read', { id: 'W1' }), result({ rev: 9 }, 200))
  assert.equal(JSON.parse(repeat[0].text).unchanged, true)
})

test('the compactor ignores errors, unknown tools, and non-board values without throwing', () => {
  const compact = createHistoryCompactor()
  assert.equal(compact(exec(1, 'team_flow_plan'), result({ rev: 1 }, 20_000)), undefined)
  assert.equal(compact(exec(1), { ...result({ rev: 1 }, 20_000), isError: true }), undefined)
  assert.equal(compact(exec(1), { value: 'text', content: [{ type: 'text', text: 'x'.repeat(20_000) }] }), undefined)
  assert.equal(compact(null, null), undefined)
})

test('wrapToolDefinitions attaches finalizeContent only when compactToolHistory is on', () => {
  const def = { name: 'team_flow_status', description: 'status', parameters: {}, output: { schema: {}, render: () => [] }, execute: async () => ({}) }
  const off = wrapToolDefinitions([def], {})
  assert.equal(off[0].finalizeContent, undefined)
  const on = wrapToolDefinitions([def], { compactToolHistory: true })
  assert.equal(typeof on[0].finalizeContent, 'function')
  assert.equal(on[0].finalizeContent(exec(3), result({ rev: 3 }, 9_000))[0].type, 'text')
})
