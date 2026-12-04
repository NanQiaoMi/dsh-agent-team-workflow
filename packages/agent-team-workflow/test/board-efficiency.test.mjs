/**
 * Board efficiency view data (docs/44 B1, ADR-032).
 *
 * Every expected number below is worked out by hand from the fixture's
 * timestamps, so a change in how phases are attributed shows up as a
 * concrete diff rather than a vague "looks plausible".
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveSettings } from '../lib/config.js'
import { buildSnapshot } from '../lib/dashboard.js'
import { EFFICIENCY_PHASES, buildEfficiency } from '../lib/dashboard/efficiency.js'

const T0 = Date.parse('2026-12-03T10:00:00.000Z')
const at = (seconds) => new Date(T0 + seconds * 1000).toISOString()
const SEC = 1000

function review(reviewer, reportSeq, requested, submitted, verdict) {
  return { round: reportSeq, reportSeq, reviewer, requestedAt: at(requested), submittedAt: submitted === null ? null : at(submitted), status: submitted === null ? 'pending' : 'submitted', verdict: submitted === null ? null : verdict }
}

/**
 * A: worker-a, reviewed by rev: report at 70s, changes requested at 100s,
 *    re-report at 130s, approved verdict at 150s, approved at 155s.
 * B: worker-b, report at 50s, approved at 80s.
 * C: worker-a, blocked by A and B, auto-approved (low risk) at 200s.
 * Run finalized at 230s.
 */
function fixture(overrides = {}) {
  return {
    runId: 'run-eff',
    createdAt: at(0),
    finalizedAt: at(230),
    settings: {},
    items: [
      { id: 'A', owner: 'worker-a', status: 'approved', blockedBy: [], createdAt: at(10), reportedAt: at(130), approvedAt: at(155), approvedBy: 'rev',
        reviews: [review('rev', 1, 70, 100, 'request_changes'), review('rev', 2, 130, 150, 'approve')] },
      { id: 'B', owner: 'worker-b', status: 'approved', blockedBy: [], createdAt: at(10), reportedAt: at(50), approvedAt: at(80), approvedBy: 'rev',
        reviews: [review('rev', 1, 50, 80, 'approve')] },
      { id: 'C', owner: 'worker-a', status: 'approved', blockedBy: ['A', 'B'], createdAt: at(10), reportedAt: at(200), approvedAt: at(200), approvedBy: 'host:low-risk',
        reviews: [], report: { autoApproved: { at: at(200), reasons: ['item-trivial'], sha: 'abc1234' } } },
    ],
    events: [
      { at: at(60), type: 'git/host-verified' },
      { at: at(140), type: 'git/host-verified' },
      { at: at(141), type: 'verify/cache-hit' },
    ],
    usage: { members: { 'worker-a': { uncachedInputTokens: 200, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } } },
    ...overrides,
  }
}

const routing = { lead: { role: 'lead', calls: 20 }, 'worker-a': { role: 'implementer', calls: 10 } }

test('phases follow the critical path and add up to the wall-clock', () => {
  const eff = buildEfficiency(fixture(), { routing })
  assert.equal(eff.wallMs, 230 * SEC)
  assert.equal(eff.finished, true)
  assert.deepEqual(eff.criticalPath, { items: ['A', 'C'], ms: 200 * SEC })
  assert.deepEqual(eff.phases, { plan: 10 * SEC, wait: 0, implement: 105 * SEC, review: 55 * SEC, rework: 30 * SEC, finalize: 30 * SEC })
  const sum = EFFICIENCY_PHASES.reduce((total, phase) => total + eff.phases[phase], 0)
  assert.equal(sum, eff.wallMs, 'the split accounts for every second of the run')
  assert.deepEqual(eff.bottleneck, { phase: 'implement', ms: 105 * SEC, share: 0.4565 })
})

test('per-item timings name the dependency that gated each start', () => {
  const eff = buildEfficiency(fixture(), { routing })
  const byId = Object.fromEntries(eff.items.map((item) => [item.id, item]))
  assert.deepEqual(byId.A, { id: 'A', owner: 'worker-a', readyOffsetMs: 10 * SEC, endOffsetMs: 155 * SEC, waitMs: 0, implementMs: 60 * SEC, reviewMs: 55 * SEC, reworkMs: 30 * SEC, gatedBy: null, critical: true, segments: null })
  assert.deepEqual(byId.B, { id: 'B', owner: 'worker-b', readyOffsetMs: 10 * SEC, endOffsetMs: 80 * SEC, waitMs: 0, implementMs: 40 * SEC, reviewMs: 30 * SEC, reworkMs: 0, gatedBy: null, critical: false, segments: null })
  assert.deepEqual(byId.C, { id: 'C', owner: 'worker-a', readyOffsetMs: 155 * SEC, endOffsetMs: 200 * SEC, waitMs: 145 * SEC, implementMs: 45 * SEC, reviewMs: 0, reworkMs: 0, gatedBy: 'A', critical: true, segments: null })
  assert.deepEqual(eff.totals, { wait: 145 * SEC, implement: 145 * SEC, review: 85 * SEC, rework: 30 * SEC })
})

test('members report busy time, model calls and the larger of gate and ledger tokens', () => {
  const ledger = [
    { name: 'worker-a', totals: { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 }, samples: 2 },
    { name: 'rev', totals: { uncachedInputTokens: 300, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, samples: 1 },
  ]
  const eff = buildEfficiency(fixture(), { routing, ledger })
  const byName = Object.fromEntries(eff.members.map((member) => [member.name, member]))
  assert.equal(byName['worker-a'].busyMs, 135 * SEC, 'A implement 60 + rework 30 + C implement 45')
  assert.equal(byName['worker-a'].idleMs, 95 * SEC)
  assert.equal(byName['worker-a'].tokens, 200, 'the gate capture (200) beats the older ledger sample (150)')
  assert.equal(byName.rev.busyMs, 80 * SEC, 'A rounds 30 + 20, B round 30')
  assert.equal(byName.rev.tokens, 300)
  assert.equal(byName['worker-b'].busyMs, 40 * SEC)
  assert.equal(byName.lead.role, 'lead')
  assert.equal(byName.lead.busyMs, 0)
  assert.deepEqual(eff.modelCalls, { lead: 20, total: 30, leadShare: 0.6667 })
  assert.deepEqual(eff.tokens, { total: 500, tokensPerMinute: Math.round((500 / (230 * SEC)) * 60_000), series: null })
  assert.equal(eff.members[0].name, 'worker-a', 'busiest member first')
})

test('optimization counters reflect auto-approval, fast path, early start and verify reuse', () => {
  const state = fixture()
  state.items[1].approvedBy = 'host:fast-path'
  state.items[2].git = { earlyStartFrom: ['A'] }
  const eff = buildEfficiency(state, { routing })
  assert.deepEqual(eff.optimizations, { autoApproved: 1, fastPath: 1, earlyStarted: 1, verifyCacheHits: 1, hostVerifyRuns: 2, eventsTruncated: false })
  // Early start releases C at A's first report (70s), so B's approval (80s) gates it.
  const c = eff.items.find((item) => item.id === 'C')
  assert.equal(c.readyOffsetMs, 80 * SEC)
  assert.equal(c.gatedBy, 'B')
})

test('a live run measures open work up to now and is not marked finished', () => {
  const state = fixture({ finalizedAt: null })
  state.items[2] = { id: 'C', owner: 'worker-a', status: 'running', blockedBy: ['A', 'B'], createdAt: at(10), reviews: [] }
  state.items[0].reviews[1] = review('rev', 2, 130, null, null)
  state.items[0].status = 'in_review'
  state.items[0].approvedAt = null
  const eff = buildEfficiency(state, { routing, now: at(180) })
  assert.equal(eff.finished, false)
  assert.equal(eff.wallMs, 180 * SEC)
  const byId = Object.fromEntries(eff.items.map((item) => [item.id, item]))
  assert.equal(byId.A.reviewMs, 30 * SEC + 50 * SEC, 'round 1 closed (30s), round 2 still open until now (50s)')
  assert.equal(byId.A.endOffsetMs, null)
  assert.equal(byId.C.implementMs, 0, 'C cannot start while A is unapproved')
  assert.equal(byId.C.readyOffsetMs, 180 * SEC)
})

test('the switch and malformed input degrade to null instead of throwing', () => {
  assert.equal(buildEfficiency(fixture(), { enabled: false }), null)
  assert.equal(buildEfficiency(null), null)
  assert.equal(buildEfficiency({ items: 'nope' }), null, 'no run start, nothing to measure')
  const odd = buildEfficiency({ createdAt: at(0), finalizedAt: at(5), items: [null, { id: '' }, { id: 'X', blockedBy: ['X'], status: 'approved', approvedAt: 'never' }], events: 'x' })
  assert.equal(odd.items.length, 1, 'a self-dependency is tolerated')
  assert.equal(odd.wallMs, 5 * SEC)
})

test('the snapshot carries the efficiency block unless the board switch is off', () => {
  assert.equal(resolveSettings({}).boardEfficiency, true, 'on by default')
  assert.equal(resolveSettings({ boardEfficiency: false }).boardEfficiency, false)
  const input = { state: fixture(), team: { members: [], tasks: [] }, routing, now: at(230) }
  const on = buildSnapshot(input)
  assert.deepEqual(on.run.efficiency.criticalPath.items, ['A', 'C'])
  const off = buildSnapshot({ ...input, efficiency: false })
  assert.equal(off.run.efficiency, null)
})
