/**
 * ADR-050: switch-effect panel data (lib/dashboard/switches.js) and the
 * plan-time reviewer fan-out record it reads.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { SWITCH_STATES, buildSwitchEffects } from '../lib/dashboard/switches.js'
import { buildEfficiency } from '../lib/dashboard/efficiency.js'
import * as W from '../lib/workflow.js'

const at = (s) => new Date(Date.UTC(2026, 11, 5, 0, 0, s)).toISOString()
const ON = { autoApproveLowRisk: true, earlyDownstreamStart: true, reviewerFanout: 2, hostVerifyOnReport: true, gitVerifyCommands: ['npm test'] }

function runState(settings, items = []) {
  return { runId: 'r', createdAt: at(0), settings, items, events: [] }
}

test('states: on, off, unknown and inert with the blocking reason', () => {
  assert.deepEqual(SWITCH_STATES, ['on', 'off', 'inert', 'unknown'])
  const on = buildSwitchEffects(runState(ON))
  assert.deepEqual([on.autoApproveLowRisk.state, on.earlyDownstreamStart.state, on.reviewerFanout.state], ['on', 'on', 'on'])
  assert.equal(on.reviewerFanout.limit, 2)

  const off = buildSwitchEffects(runState({ ...ON, autoApproveLowRisk: false, earlyDownstreamStart: false, reviewerFanout: 1 }))
  assert.deepEqual([off.autoApproveLowRisk.state, off.earlyDownstreamStart.state, off.reviewerFanout.state], ['off', 'off', 'off'])

  const noCommands = buildSwitchEffects(runState({ ...ON, gitVerifyCommands: [] }))
  assert.deepEqual(noCommands.autoApproveLowRisk, { state: 'inert', reason: 'no-verify-commands', count: 0, items: [] })
  assert.equal(noCommands.earlyDownstreamStart.reason, 'no-verify-commands')
  assert.equal(noCommands.reviewerFanout.state, 'on', 'fan-out does not depend on host verify')

  const hostOff = buildSwitchEffects(runState({ ...ON, hostVerifyOnReport: false }))
  assert.equal(hostOff.autoApproveLowRisk.reason, 'host-verify-off')

  // A pre-ADR-048 state without these settings is never guessed from today's defaults.
  const old = buildSwitchEffects(runState(undefined))
  assert.deepEqual([old.autoApproveLowRisk.state, old.earlyDownstreamStart.state, old.reviewerFanout.state], ['unknown', 'unknown', 'unknown'])
  assert.equal(buildSwitchEffects(null), null)
})

test('effects: auto-approved items, early-start lead time and fan-out reviewers', () => {
  const items = [
    { id: 'A', status: 'approved', approvedAt: at(100), reviewers: ['reviewer'] },
    { id: 'B', status: 'approved', approvedAt: at(130), reviewers: ['reviewer-2'], reviewFanout: [{ reviewer: 'reviewer-2', from: 'reviewer' }] },
    { id: 'C', status: 'approved', approvedBy: 'host:low-risk', report: { autoApproved: { reasons: ['docs-only', 'small-diff'], sha: '0123456789abcdef' } },
      git: { earlyStartFrom: ['A', 'B'] }, timeline: [{ s: 'pending', at: at(10) }, { s: 'dispatched', at: at(90) }, { s: 'running', at: at(95) }] },
    { id: 'D', status: 'in_progress', git: { earlyStartFrom: ['X'] }, timeline: [{ s: 'running', at: at(120) }] },
    { id: 'E', status: 'approved', approvedBy: 'host:low-risk' },
  ]
  const fx = buildSwitchEffects(runState(ON, items))
  assert.equal(fx.autoApproveLowRisk.count, 2)
  assert.deepEqual(fx.autoApproveLowRisk.items, [
    { id: 'C', reasons: ['docs-only', 'small-diff'], sha: '0123456789ab' },
    { id: 'E', reasons: [], sha: null },
  ])
  // C started at 90 s; its last upstream (B) was approved at 130 s → 40 s early.
  assert.deepEqual(fx.earlyDownstreamStart.items, [
    { id: 'C', from: ['A', 'B'], leadMs: 40_000 },
    { id: 'D', from: ['X'], leadMs: null },
  ])
  assert.equal(fx.earlyDownstreamStart.count, 2)
  assert.equal(fx.earlyDownstreamStart.totalLeadMs, 40_000)
  assert.deepEqual(fx.reviewerFanout.reviewers, [{ name: 'reviewer-2', from: 'reviewer', items: ['B'] }])
  assert.equal(fx.reviewerFanout.count, 1)

  // Wired into the efficiency block the board already polls.
  assert.deepEqual(buildEfficiency(runState(ON, items), { routing: {} }).switches, fx)
})

test('fanOutReviewers records which reviewer each moved item came from', () => {
  const item = (id, extra = {}) => ({ id, owner: 'w-' + id, reviewers: ['reviewer'], blockedBy: [], writeScopes: [id + '/'], ...extra })
  const items = [item('A'), item('B'), item('C')]
  const out = W.fanOutReviewers(items, 2)
  assert.deepEqual(out.items.map((entry) => entry.reviewFanout ?? null), [null, [{ reviewer: 'reviewer-2', from: 'reviewer' }], null])
  assert.equal('reviewFanout' in items[1], false, 'input items are not mutated')
  assert.deepEqual(buildSwitchEffects(runState(ON, out.items)).reviewerFanout.reviewers, [{ name: 'reviewer-2', from: 'reviewer', items: ['B'] }])
})
