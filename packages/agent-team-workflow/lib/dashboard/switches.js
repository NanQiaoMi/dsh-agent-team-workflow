/**
 * Switch-effect panel data (ADR-050): for the three P3 review switches that
 * ADR-048 turned on by default, say whether each one is on for this run, why
 * an enabled switch cannot fire, and what it did.
 *
 * Pure and total. Reads only the run's frozen `state.settings` and persisted
 * item fields (`report.autoApproved`, `approvedBy`, `git.earlyStartFrom`,
 * `timeline`, `reviewFanout`). A setting the run did not record is reported as
 * `unknown`, never guessed from the current defaults.
 */

import { MAX_ITEMS, isRecord, parseAt, recordList, textOf } from './shared.js'

/** Switch states shown on the board. */
export const SWITCH_STATES = Object.freeze(['on', 'off', 'inert', 'unknown'])

/** Recorded origins of `gitVerifyCommands` for a run (ADR-055). */
export const VERIFY_COMMAND_SOURCES = Object.freeze(['configured', 'auto-discovered', 'none', 'unknown'])

/** Per-switch detail rows are capped like other board lists. */
const MAX_ROWS = 16
const MAX_REASONS = 6

const textArray = (value, max) =>
  (Array.isArray(value) ? value : [])
    .map((entry) => textOf(entry).trim())
    .filter((entry) => entry.length > 0)
    .slice(0, max)

/**
 * Why a host-verify-dependent switch cannot fire in this run, or null.
 * Mirrors `runHostVerifyIfEnabled`: no snapshot without commands or with
 * `hostVerifyOnReport: false`, and both switches require a passing snapshot.
 */
function verifyBlocker(settings) {
  if (settings.hostVerifyOnReport === false) return 'host-verify-off'
  if (Array.isArray(settings.gitVerifyCommands) && settings.gitVerifyCommands.length === 0) return 'no-verify-commands'
  return null
}

/** `on`/`off`/`inert`/`unknown` for a boolean switch that needs host verify. */
function verifiedSwitchState(settings, key) {
  if (!isRecord(settings) || typeof settings[key] !== 'boolean') return { state: 'unknown', reason: null }
  if (settings[key] === false) return { state: 'off', reason: null }
  const blocker = verifyBlocker(settings)
  return blocker === null ? { state: 'on', reason: null } : { state: 'inert', reason: blocker }
}

/** First time the item's worker started, from the recorded timeline. */
function startedAt(raw) {
  for (const entry of recordList(raw.timeline)) {
    const status = textOf(entry.s)
    if (status === 'dispatched' || status === 'running') {
      const at = parseAt(entry.at)
      if (at > 0) return at
    }
  }
  return 0
}

function autoApproveEffect(items, settings) {
  const rows = []
  for (const raw of items) {
    const marker = raw.report?.autoApproved
    if (!isRecord(marker) && textOf(raw.approvedBy) !== 'host:low-risk') continue
    rows.push({
      id: textOf(raw.id),
      reasons: isRecord(marker) ? textArray(marker.reasons, MAX_REASONS) : [],
      sha: isRecord(marker) && textOf(marker.sha).length > 0 ? textOf(marker.sha).slice(0, 12) : null,
    })
  }
  const status = verifiedSwitchState(settings, 'autoApproveLowRisk')
  return { ...status, count: rows.length, items: rows.slice(0, MAX_ROWS) }
}

function earlyStartEffect(items, byId, settings) {
  const rows = []
  for (const raw of items) {
    const from = textArray(raw.git?.earlyStartFrom, MAX_ROWS)
    if (from.length === 0) continue
    const started = startedAt(raw)
    // Lead time: how long before the last upstream approval the worker began.
    let released = 0
    let pending = false
    for (const upstreamId of from) {
      const upstream = byId.get(upstreamId)
      const approved = upstream !== undefined && textOf(upstream.status) === 'approved' ? parseAt(upstream.approvedAt) : 0
      if (approved === 0) pending = true
      else released = Math.max(released, approved)
    }
    const leadMs = !pending && started > 0 && released > started ? released - started : null
    rows.push({ id: textOf(raw.id), from, leadMs })
  }
  const status = verifiedSwitchState(settings, 'earlyDownstreamStart')
  const leads = rows.map((row) => row.leadMs).filter((value) => value !== null)
  return {
    ...status,
    count: rows.length,
    totalLeadMs: leads.length > 0 ? leads.reduce((sum, value) => sum + value, 0) : null,
    items: rows.slice(0, MAX_ROWS),
  }
}

function fanoutEffect(items, settings) {
  const limit = isRecord(settings) && Number.isInteger(settings.reviewerFanout) ? settings.reviewerFanout : null
  const byReviewer = new Map()
  for (const raw of items) {
    for (const entry of recordList(raw.reviewFanout)) {
      const name = textOf(entry.reviewer).trim()
      const from = textOf(entry.from).trim()
      if (name.length === 0 || from.length === 0) continue
      const row = byReviewer.get(name) ?? { name, from, items: [] }
      if (row.items.length < MAX_ROWS) row.items.push(textOf(raw.id))
      byReviewer.set(name, row)
    }
  }
  const reviewers = [...byReviewer.values()].slice(0, MAX_ROWS)
  const state = limit === null ? 'unknown' : limit > 1 ? 'on' : 'off'
  return { state, reason: null, limit, count: reviewers.reduce((sum, row) => sum + row.items.length, 0), reviewers }
}

/**
 * Resolve how the run's verification commands were obtained (ADR-055).
 * Backward compatible with pre-ADR-055 state records that omit `verifyCommandsSource`.
 */
function resolveVerifyCommandsSource(settings) {
  if (!isRecord(settings)) return 'unknown'
  const explicit = textOf(settings.verifyCommandsSource).trim()
  if (explicit === 'configured' || explicit === 'auto-discovered' || explicit === 'none') return explicit
  if (Array.isArray(settings.gitVerifyCommands)) {
    return settings.gitVerifyCommands.length > 0 ? 'configured' : 'none'
  }
  return 'unknown'
}

/**
 * Resolve how post-merge integration verification commands were (or will be) obtained.
 * Prefers the persisted `state.integrationGate.verifySource` when present, then
 * falls back to frozen `state.settings` without guessing beyond recorded fields.
 */
function resolveIntegrationVerifySource(state, settings) {
  if (isRecord(state.integrationGate)) {
    const recorded = textOf(state.integrationGate.verifySource).trim()
    if (recorded === 'configured' || recorded === 'auto-discovered' || recorded === 'none') return recorded
  }
  if (!isRecord(settings)) return 'unknown'
  if (Array.isArray(settings.integrationVerifyCommands) && settings.integrationVerifyCommands.length > 0) {
    return 'configured'
  }
  if (settings.autoDiscoverIntegrationVerify === true) {
    if (Array.isArray(settings.gitVerifyCommands) && settings.gitVerifyCommands.length > 0) {
      return 'auto-discovered'
    }
    return 'unknown'
  }
  if (Array.isArray(settings.integrationVerifyCommands)) return 'none'
  return 'unknown'
}

/**
 * @param state - persisted run state (blackboard).
 * @returns `{ verifyCommandsSource, integrationVerifySource, autoApproveLowRisk, earlyDownstreamStart, reviewerFanout }`, or null for an unusable state.
 */
export function buildSwitchEffects(state) {
  if (!isRecord(state)) return null
  const settings = isRecord(state.settings) ? state.settings : null
  const items = recordList(state.items)
    .slice(0, MAX_ITEMS)
    .filter((raw) => textOf(raw.id).trim().length > 0)
  const byId = new Map(items.map((raw) => [textOf(raw.id), raw]))
  return {
    verifyCommandsSource: resolveVerifyCommandsSource(settings),
    integrationVerifySource: resolveIntegrationVerifySource(state, settings),
    autoApproveLowRisk: autoApproveEffect(items, settings),
    earlyDownstreamStart: earlyStartEffect(items, byId, settings),
    reviewerFanout: fanoutEffect(items, settings),
  }
}
