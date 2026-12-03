/**
 * P4 (ADR-030): the Lead routes at the high planning tier only until a run
 * exists. A committed plan stays in the `planned` phase until the first
 * report, and the v2.6 live A/B spent that whole window at high effort.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_SETTINGS, resolveSettings, runSettings } from '../lib/config.js'
import { selectThinkingPlan } from '../lib/thinking-plan.js'
import * as W from '../lib/workflow.js'

const NOW = '2026-12-03T00:00:00.000Z'
const LEAD = { name: 'lead', role: 'lead' }

function item(overrides = {}) {
  return {
    id: 'W1',
    subject: 'Implement parser',
    owner: 'impl',
    role: 'implementer',
    complexity: 'normal',
    writeScopes: ['src/'],
    blockedBy: [],
    definitionOfDone: ['passes tests'],
    needsReview: true,
    reviewers: ['rev'],
    evidenceOptional: false,
    status: W.ITEM_STATUS.PENDING,
    taskId: null,
    report: null,
    reviews: [],
    reviewSeq: 0,
    overrideReason: null,
    createdAt: NOW,
    updatedAt: NOW,
    reportedAt: null,
    approvedAt: null,
    approvedBy: null,
    ...overrides,
  }
}

function plannedRun(items, settings) {
  const state = W.createRun({
    workflowVersion: W.WORKFLOW_VERSION,
    runId: 'run-p4',
    teamId: 'session-lead',
    objective: 'P4',
    acceptanceCriteria: ['done'],
    constraints: [],
    settings: runSettings(settings),
    items,
    actor: 'lead',
    now: NOW,
  })
  assert.equal(state.phase, W.RUN_PHASE.PLANNED, 'a fresh run stays planned until the first report')
  return state
}

test('leadDowngradeAfterPlan defaults on, resolves from config, and is frozen into the run', () => {
  assert.equal(DEFAULT_SETTINGS.leadDowngradeAfterPlan, true)
  assert.equal(resolveSettings({}).leadDowngradeAfterPlan, true)
  assert.equal(resolveSettings({ leadDowngradeAfterPlan: false }).leadDowngradeAfterPlan, false)
  assert.equal(runSettings(resolveSettings({ leadDowngradeAfterPlan: false })).leadDowngradeAfterPlan, false)
})

test('the Lead plans at high before a run exists and coordinates at low once the plan is committed', () => {
  const settings = resolveSettings({})
  const before = selectThinkingPlan({ membership: LEAD, state: null, settings })
  assert.deepEqual([before.tier, before.stage, before.reason], ['high', 'plan', 'lead-plan'])

  const after = selectThinkingPlan({ membership: LEAD, state: plannedRun([item()], settings), settings })
  assert.deepEqual([after.tier, after.bias, after.stage, after.reason], ['low', 'low', 'coordinate', 'lead-coordinate-after-plan'])
})

test('switching leadDowngradeAfterPlan off restores the planning tier for the whole planned phase', () => {
  const settings = resolveSettings({ leadDowngradeAfterPlan: false })
  const plan = selectThinkingPlan({ membership: LEAD, state: plannedRun([item()], settings), settings })
  assert.deepEqual([plan.tier, plan.stage, plan.reason], ['high', 'plan', 'lead-plan'])
})

test('escalations still raise the Lead to high inside the planned phase', () => {
  const settings = resolveSettings({})
  const conflicted = plannedRun([item({ git: { worktreeMergeError: 'conflict in src/a.js' } })], settings)
  assert.equal(selectThinkingPlan({ membership: LEAD, state: conflicted, settings }).stage, 'arbitration')

  const escalated = plannedRun([item({ status: W.ITEM_STATUS.ESCALATED })], settings)
  const plan = selectThinkingPlan({ membership: LEAD, state: escalated, settings })
  assert.deepEqual([plan.tier, plan.reason], ['high', 'lead-arbitration'])
})

test('an explicit Lead role tier still wins over the post-plan downgrade', () => {
  const settings = resolveSettings({ roles: { lead: { thinking: 'max' } } })
  const plan = selectThinkingPlan({ membership: LEAD, state: plannedRun([item()], settings), settings })
  assert.deepEqual([plan.tier, plan.reason], ['max', 'role-override'])
})
