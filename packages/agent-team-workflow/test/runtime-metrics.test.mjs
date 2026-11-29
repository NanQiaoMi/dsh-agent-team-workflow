/**
 * Tests for the runtime-efficiency counters added for docs/43 (PR-1).
 *
 * These counters are snapshotted (not event-per-pass) so they must stay
 * total, pure, and JSON-safe when read from a partial or legacy state file.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveSettings } from '../lib/config.js'
import { createOrchestrator } from '../lib/orchestrator.js'
import { createStore } from '../lib/store.js'
import { computeReliabilityMetrics } from '../lib/telemetry.js'
import * as W from '../lib/workflow.js'

test('computeReliabilityMetrics counts verify, cache, gate, and orchestrator counters', () => {
  const state = {
    items: [],
    events: [
      { type: 'git/host-verified', detail: 'W1 passed' },
      { type: 'git/host-verified', detail: 'W2 failed' },
      { type: 'verify/cache-hit', detail: 'W1 npm test' },
      { type: 'gate/integration-passed', detail: '2 command(s) passed' },
      { type: 'gate/integration-failed', detail: '1 command failed' },
    ],
    integrationGate: { pass: false, durationMs: 123, ranAt: '2026-11-29T00:00:00.000Z' },
    orchestratorMetrics: { reconcilePasses: 7, reconcileDurationMs: 42, dispatchSuppressed: 3 },
  }

  const metrics = computeReliabilityMetrics(state)
  assert.equal(metrics.verifyRuns, 2)
  assert.equal(metrics.hostVerifiedPasses, 1)
  assert.equal(metrics.hostVerifiedFailures, 1)
  assert.equal(metrics.verifyCacheHits, 1)
  assert.equal(metrics.integrationGateRuns, 2)
  assert.equal(metrics.reconcilePasses, 7)
  assert.equal(metrics.reconcileDurationMs, 42)
  assert.equal(metrics.dispatchSuppressed, 3)
  assert.deepEqual(metrics.integrationGate, { pass: false, durationMs: 123, ranAt: '2026-11-29T00:00:00.000Z' })
})

test('computeReliabilityMetrics is total on legacy state without the new counters', () => {
  const metrics = computeReliabilityMetrics({ items: [] })
  assert.equal(metrics.verifyRuns, 0)
  assert.equal(metrics.verifyCacheHits, 0)
  assert.equal(metrics.integrationGateRuns, 0)
  assert.equal(metrics.reconcilePasses, 0)
  assert.equal(metrics.reconcileDurationMs, 0)
  assert.equal(metrics.dispatchSuppressed, 0)
  assert.equal(metrics.integrationGate, null)
})

test('disabled orchestrator reports all-zero metrics', async () => {
  const orchestrator = createOrchestrator({ ctx: {}, store: {}, settings: { autoOrchestrate: false } })
  assert.deepEqual(orchestrator.metricsSnapshot(), { reconcilePasses: 0, reconcileDurationMs: 0, dispatchSuppressed: 0 })
})

test('orchestrator increments reconcile pass and duration counters', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'runtime-metrics-test-'))
  try {
    const lead = { id: 'session-lead', session: { id: 'session-lead' } }
    const ctx = {
      agentTeams: {
        tryMembership: () => ({ root: lead, id: lead.id, name: 'lead', role: 'lead' }),
        listMembers: () => [{ name: 'lead', role: 'lead', id: lead.id, status: 'running' }],
        sendMessage: async () => ({ messageId: 'msg-1' }),
        listTasks: () => [],
      },
      agents: { list: () => [lead], get: () => lead },
      workingDirectory: { get: () => dir },
      logger: { warn: () => {}, debug: () => {} },
    }
    const settings = resolveSettings({ autoOrchestrate: true, gitEnabled: false, watchdogIntervalSeconds: 0 })
    const store = createStore({ ctx, settings })
    const state = W.createRun({
      workflowVersion: W.WORKFLOW_VERSION,
      runId: 'runtime-metrics',
      teamId: 'session-lead',
      objective: 'count reconcile passes',
      acceptanceCriteria: ['passes are counted'],
      constraints: [],
      settings,
      items: [],
      actor: 'lead',
      now: '2026-11-29T00:00:00.000Z',
    })
    await store.writeState(lead, state)

    // Advance on every read so start/end timestamps of a pass differ.
    let clock = 1000
    const orchestrator = createOrchestrator({ ctx, store, settings, now: () => (clock += 5) })
    await orchestrator.reconcile(lead)
    await orchestrator.reconcile(lead)

    const snapshot = orchestrator.metricsSnapshot()
    assert.equal(snapshot.reconcilePasses, 2)
    assert.ok(snapshot.reconcileDurationMs > 0)
    assert.equal(snapshot.dispatchSuppressed, 0)

    snapshot.reconcilePasses = 999
    assert.equal(orchestrator.metricsSnapshot().reconcilePasses, 2, 'snapshot must be a defensive copy')
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})
