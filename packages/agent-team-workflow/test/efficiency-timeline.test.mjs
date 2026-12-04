/**
 * Efficiency timeline recorder (docs/45 B4, ADR-041): buffered observations
 * are folded into the next commit, bounded, and read back by the efficiency
 * view; with the switch off the view ignores them.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { DEFAULT_SETTINGS, resolveSettings } from '../lib/config.js'
import { buildEfficiency } from '../lib/dashboard/efficiency.js'
import { createStore } from '../lib/store.js'
import { TIMELINE_LIMITS, createTimelineRecorder, pushItemEntry, pushTokenSample, tokenTotalOf } from '../lib/timeline.js'
import { bridgeTeam } from './support/team-bridge.mjs'

const T0 = Date.parse('2026-12-04T10:00:00.000Z')
const at = (seconds) => new Date(T0 + seconds * 1000).toISOString()
const SEC = 1000

function clock(start = 0) {
  let seconds = start
  return { now: () => T0 + seconds * 1000, set: (value) => { seconds = value } }
}

function board(items, extra = {}) {
  return { runId: 'run-t', createdAt: at(0), items, ...extra }
}

test('the switch is on by default and can be turned off', () => {
  assert.equal(DEFAULT_SETTINGS.boardEfficiencyTimeline, true)
  assert.equal(resolveSettings({}).boardEfficiencyTimeline, true)
  assert.equal(resolveSettings({ boardEfficiencyTimeline: false }).boardEfficiencyTimeline, false)
})

test('status changes and dispatches are stamped on the next commit only', () => {
  const time = clock()
  const recorder = createTimelineRecorder({ now: time.now })
  const first = board([{ id: 'A', status: 'pending' }])
  recorder.apply('team', null, first)
  assert.deepEqual(first.items[0].timeline, [{ s: 'pending', at: at(0) }])

  time.set(5)
  recorder.dispatched('team', 'A')
  recorder.dispatched('team', 'A') // the first dispatch wins
  time.set(40)
  const second = structuredClone(first)
  second.items[0].status = 'in_review'
  recorder.apply('team', first, second)
  assert.deepEqual(second.items[0].timeline, [
    { s: 'pending', at: at(0) },
    { s: 'dispatched', at: at(5) },
    { s: 'in_review', at: at(40) },
  ])

  time.set(50)
  const third = structuredClone(second)
  recorder.apply('team', second, third)
  assert.equal(third.items[0].timeline.length, 3, 'an unchanged status adds nothing')
})

test('item timelines keep the first entry and the most recent ones', () => {
  const item = {}
  for (let index = 0; index < TIMELINE_LIMITS.itemEntries + 5; index += 1) pushItemEntry(item, { s: `s${index}`, at: at(index) })
  assert.equal(item.timeline.length, TIMELINE_LIMITS.itemEntries)
  assert.equal(item.timeline[0].s, 's0')
  assert.equal(item.timeline.at(-1).s, `s${TIMELINE_LIMITS.itemEntries + 4}`)
})

test('member busy spans and wakes accumulate across commits, open spans stay open', () => {
  const time = clock()
  const recorder = createTimelineRecorder({ now: time.now })
  const lead = { name: 'lead', role: 'lead' }
  const start = board([])
  recorder.apply('team', null, start) // the run exists before the Lead works
  const s0 = structuredClone(start)
  recorder.memberStatus('team', lead, 'running')
  time.set(30)
  recorder.memberStatus('team', lead, 'idle')
  time.set(60)
  recorder.memberStatus('team', lead, 'running')
  time.set(70)
  recorder.apply('team', start, s0)
  assert.deepEqual(s0.timeline.members.lead, { role: 'lead', busyMs: 30 * SEC, wakes: 2, busySince: at(60) })

  time.set(100)
  recorder.memberStatus('team', lead, 'idle')
  const s1 = structuredClone(s0)
  recorder.apply('team', s0, s1)
  assert.deepEqual(s1.timeline.members.lead, { role: 'lead', busyMs: 70 * SEC, wakes: 2, busySince: null }, 'the open span is counted once it closes, not twice')
})

test('a new run resets buffered spans; work before the run counts from its creation', () => {
  const time = clock(-20)
  const recorder = createTimelineRecorder({ now: time.now })
  recorder.memberStatus('team', { name: 'lead', role: 'lead' }, 'running')
  time.set(10)
  const s0 = board([])
  recorder.apply('team', null, s0)
  assert.equal(s0.timeline.members.lead.busySince, at(0), 'planning before the board existed starts at createdAt')

  recorder.dispatched('team', 'old')
  const next = { runId: 'run-2', createdAt: at(50), items: [{ id: 'old', status: 'pending' }] }
  time.set(60)
  recorder.apply('team', s0, next)
  assert.deepEqual(next.items[0].timeline, [{ s: 'pending', at: at(60) }], 'a dispatch from the previous run is dropped')
  assert.equal(next.timeline.members.lead.busySince, at(50))
})

test('token ring is bounded, monotonic, and keeps spanning the whole run', () => {
  const timeline = {}
  assert.equal(pushTokenSample(timeline, 0, 0), false, 'no sample before any token')
  for (let second = 0; second < 5000; second += 10) pushTokenSample(timeline, second, 100 + second)
  assert.ok(timeline.tokens.length <= TIMELINE_LIMITS.tokenSamples)
  assert.equal(timeline.tokens[0][0], 0, 'the first point survives compaction')
  assert.ok(timeline.tokens.at(-1)[0] > 4990 - timeline.tokenGapSec, 'the ring reaches the end of the run')
  assert.ok(timeline.tokenGapSec > TIMELINE_LIMITS.tokenGapSec, 'the gap doubled')
  const before = timeline.tokens.length
  pushTokenSample(timeline, 6000, 1, TIMELINE_LIMITS.tokenSamples)
  assert.equal(timeline.tokens.length, before, 'a smaller total is not a sample')
  assert.equal(tokenTotalOf({ uncachedInputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }), 10)
})

test('the recorder samples the live token total on commit', () => {
  const time = clock()
  let total = 0
  const recorder = createTimelineRecorder({ now: time.now, tokensTotal: () => total })
  const s0 = board([])
  recorder.apply('team', null, s0)
  assert.equal(s0.timeline.tokens, undefined, 'no tokens yet, no ring')
  total = 500
  time.set(30)
  const s1 = structuredClone(s0)
  recorder.apply('team', s0, s1)
  assert.deepEqual(s1.timeline.tokens, [[30, 500]])
  const broken = createTimelineRecorder({ now: time.now, tokensTotal: () => { throw new Error('meter gone') } })
  const s2 = board([])
  assert.doesNotThrow(() => broken.apply('team', null, s2))
})

test('the store folds the decorator into the same write and survives a throwing one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atw-timeline-'))
  try {
    const lead = { id: 'session-lead' }
    const ctx = {
      agentTeams: { tryMembership: () => ({ root: lead, id: lead.id, role: 'lead', name: 'lead' }) },
      workingDirectory: { get: () => dir },
      artifactsDir: () => join(dir, '.dsh-artifacts'),
    }
    bridgeTeam(ctx)
    const time = clock()
    const recorder = createTimelineRecorder({ now: time.now })
    let store = null
    store = createStore({ ctx, settings: { writeArtifacts: true, artifactsDir: '.agentteam' }, decorate: (agent, previous, next) => recorder.apply(store.teamIdOf(agent), previous, next) })
    await store.mutateState(lead, () => board([{ id: 'A', status: 'pending' }]))
    time.set(20)
    const committed = await store.mutateState(lead, (state) => {
      state.items[0].status = 'in_review'
      return state
    })
    assert.equal(committed.rev, 2, 'one revision per mutation: the decorator adds none')
    assert.deepEqual((await store.readState(lead)).items[0].timeline.map((entry) => entry.s), ['pending', 'in_review'])

    const throwing = createStore({ ctx, settings: { writeArtifacts: true, artifactsDir: '.agentteam' }, decorate: () => { throw new Error('boom') } })
    const kept = await throwing.mutateState(lead, (state) => state)
    assert.equal(kept.rev, 3)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** A recorded board: A dispatched 20s after it became ready, reported at 70s, approved at 100s. */
function recordedBoard() {
  return {
    runId: 'run-r',
    createdAt: at(0),
    finalizedAt: at(120),
    items: [{
      id: 'A', owner: 'worker-a', status: 'approved', blockedBy: [], createdAt: at(10), reportedAt: at(70), approvedAt: at(100), approvedBy: 'rev',
      reviews: [{ reportSeq: 1, reviewer: 'rev', requestedAt: at(70), submittedAt: at(95), status: 'submitted', verdict: 'approve' }],
      timeline: [
        { s: 'pending', at: at(10) },
        { s: 'dispatched', at: at(30) },
        { s: 'in_review', at: at(70) },
        { s: 'approved', at: at(100) },
      ],
    }],
    timeline: {
      members: {
        lead: { role: 'lead', busyMs: 40 * SEC, wakes: 3, busySince: null },
        'worker-a': { role: 'teammate', busyMs: 35 * SEC, wakes: 1, busySince: null },
      },
      tokens: [[10, 200], [60, 900]],
    },
  }
}

test('the efficiency view uses recorded dispatch, segments, Lead activity and the token ring', () => {
  const eff = buildEfficiency(recordedBoard(), {})
  assert.equal(eff.recorded, true)
  const item = eff.items[0]
  assert.equal(item.waitMs, 20 * SEC, 'created 10s → dispatched 30s')
  assert.equal(item.implementMs, 40 * SEC, 'dispatched 30s → report 70s')
  assert.deepEqual(item.segments, [['implement', 30 * SEC, 70 * SEC], ['review', 70 * SEC, 100 * SEC]])
  const lead = eff.members.find((member) => member.name === 'lead')
  assert.equal(lead.busyMs, 40 * SEC, 'the Lead busy time comes from measured activity')
  assert.equal(lead.wakes, 3)
  assert.equal(eff.leadWakes, 3)
  const worker = eff.members.find((member) => member.name === 'worker-a')
  assert.equal(worker.busyMs, 40 * SEC, 'workers keep the item-derived busy time')
  assert.equal(worker.activeMs, 35 * SEC, 'and expose the measured one beside it')
  assert.deepEqual(eff.tokens.series, [[10 * SEC, 200], [60 * SEC, 900]])
})

test('an open Lead span counts up to now on a live board', () => {
  const state = recordedBoard()
  state.finalizedAt = null
  state.timeline.members.lead = { role: 'lead', busyMs: 10 * SEC, wakes: 1, busySince: at(100) }
  const eff = buildEfficiency(state, { now: at(110) })
  assert.equal(eff.members.find((member) => member.name === 'lead').busyMs, 20 * SEC)
})

test('switch off or an old board falls back to the inferred view', () => {
  const off = buildEfficiency(recordedBoard(), { timeline: false })
  assert.equal(off.recorded, false)
  assert.equal(off.items[0].segments, null)
  assert.equal(off.items[0].waitMs, 0, 'inferred: implementation starts when dependencies allow')
  assert.equal(off.leadWakes, null)
  assert.equal(off.tokens.series, null)
  assert.equal(off.members.find((member) => member.name === 'lead')?.busyMs ?? 0, 0)

  const old = recordedBoard()
  delete old.timeline
  delete old.items[0].timeline
  old.items[0].timeline = 'garbage'
  const inferred = buildEfficiency(old, {})
  assert.equal(inferred.recorded, false)
  assert.equal(inferred.items[0].implementMs, 60 * SEC)
})
