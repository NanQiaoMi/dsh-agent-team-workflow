/**
 * External review checkpoint state machine (pure, zero external dependencies).
 *
 * Allows an external orchestrator/reviewer (e.g. a cross-model Lead running
 * `dsh --profile headless-team`) to pause autonomous progression at wave
 * boundaries (`wave`) or right before finalization (`pre_finalize`), inspect
 * real diffs/tests, and either approve (unlocking the next wave or finalize)
 * or reject with structured findings (reopening target items for rework).
 */

import {
  appendEvent,
  ensureCollaboration,
  EXTERNAL_REVIEW_MODES,
  EXTERNAL_REVIEW_STATUS,
  findItem,
  ITEM_STATUS,
  RUN_PHASE,
  SEVERITIES,
  WorkflowError,
} from './constants.js'

const MAX_EXTERNAL_HISTORY = 50
const MAX_APPROVED_KEYS = 200

/**
 * Resolve the effective external review gate mode for a run.
 * @param state - run state (may be null).
 * @param settings - fallback plugin settings.
 * @returns `'off' | 'wave' | 'pre_finalize'`.
 */
export function resolveExternalReviewMode(state, settings = null) {
  const raw = String(state?.settings?.externalReviewGate ?? settings?.externalReviewGate ?? 'off').trim().toLowerCase()
  return EXTERNAL_REVIEW_MODES.includes(raw) ? raw : 'off'
}

/**
 * Compute 0-based topological wave indices from `blockedBy` dependencies.
 * Cycles are guarded so malformed boards never recurse infinitely.
 * @param items - list of workflow items.
 * @returns `{ waveById: Map<string, number>, waves: Map<number, Array<object>>, maxWave: number }`.
 */
export function computeItemWaves(items) {
  const list = Array.isArray(items) ? items : []
  const byId = new Map(list.map((it) => [it.id, it]))
  const waveById = new Map()
  const visiting = new Set()

  const depthOf = (id) => {
    if (waveById.has(id)) return waveById.get(id)
    if (visiting.has(id)) return 0
    visiting.add(id)
    const item = byId.get(id)
    const blockers = Array.isArray(item?.blockedBy) ? item.blockedBy : []
    let wave = 0
    for (const blockerId of blockers) {
      if (!byId.has(blockerId)) continue
      wave = Math.max(wave, depthOf(blockerId) + 1)
    }
    visiting.delete(id)
    waveById.set(id, wave)
    return wave
  }

  const waves = new Map()
  let maxWave = -1
  for (const item of list) {
    const wave = depthOf(item.id)
    if (wave > maxWave) maxWave = wave
    const bucket = waves.get(wave) ?? []
    bucket.push(item)
    waves.set(wave, bucket)
  }
  return { waveById, waves, maxWave }
}

/**
 * Build a deterministic signature for one external review checkpoint so an
 * already-approved wave is never paused twice, while any rework/re-approval
 * produces a new key and triggers fresh verification.
 */
export function buildExternalCheckpointKey({ scope, wave, items }) {
  const parts = [...items]
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
    .map((it) => {
      const reportSeq = Number.isInteger(it.reportSeq) ? it.reportSeq : (it.report ? 1 : 0)
      const mergeSha = it.git?.worktreeMergeSha ?? ''
      return `${it.id}:${it.status}:${it.approvedAt ?? ''}:${reportSeq}:${mergeSha}`
    })
  return `${scope}:${wave}|${parts.join('|')}`
}

/**
 * Evaluate whether the run currently requires an external review checkpoint.
 * @param state - run state.
 * @param options - `{ settings }`
 * @returns `{ required, mode, awaiting, checkpoint }`
 */
export function evaluateExternalCheckpoint(state, options = {}) {
  const mode = resolveExternalReviewMode(state, options.settings)
  if (mode === 'off' || !state || !Array.isArray(state.items) || state.items.length === 0) {
    return { required: false, mode: 'off', awaiting: false, checkpoint: null }
  }
  if (state.phase === RUN_PHASE.FINALIZED || state.phase === RUN_PHASE.ABORTED) {
    return { required: false, mode, awaiting: false, checkpoint: null }
  }

  const current = state.externalReview
  if (current && current.status === EXTERNAL_REVIEW_STATUS.AWAITING) {
    return { required: true, mode, awaiting: true, checkpoint: current }
  }

  const approvedKeys = new Set(Array.isArray(current?.approvedKeys) ? current.approvedKeys : [])
  const { waves, maxWave } = computeItemWaves(state.items)
  const allApproved = state.items.every((it) => it.status === ITEM_STATUS.APPROVED)

  if (mode === 'wave') {
    for (let wave = 0; wave <= maxWave; wave += 1) {
      const waveItems = waves.get(wave) ?? []
      if (waveItems.length === 0) continue
      if (!waveItems.every((it) => it.status === ITEM_STATUS.APPROVED)) {
        // Earlier wave still in progress; cannot checkpoint a later wave yet.
        return { required: false, mode, awaiting: false, checkpoint: null }
      }
      const isFinalWave = wave === maxWave && allApproved
      const scope = isFinalWave ? 'finalize' : 'wave'
      const checkpointKey = buildExternalCheckpointKey({ scope, wave, items: waveItems })
      if (!approvedKeys.has(checkpointKey)) {
        return {
          required: true,
          mode,
          awaiting: false,
          checkpoint: {
            mode,
            scope,
            wave,
            checkpointKey,
            itemIds: waveItems.map((it) => it.id),
          },
        }
      }
    }
    return { required: false, mode, awaiting: false, checkpoint: null }
  }

  // mode === 'pre_finalize'
  if (allApproved) {
    const checkpointKey = buildExternalCheckpointKey({ scope: 'finalize', wave: maxWave, items: state.items })
    if (!approvedKeys.has(checkpointKey)) {
      return {
        required: true,
        mode,
        awaiting: false,
        checkpoint: {
          mode,
          scope: 'finalize',
          wave: maxWave,
          checkpointKey,
          itemIds: state.items.map((it) => it.id),
        },
      }
    }
  }

  return { required: false, mode, awaiting: false, checkpoint: null }
}

/**
 * Check whether an item is blocked from provisioning/dispatching because an
 * earlier wave is awaiting external review.
 */
export function isItemBlockedByExternalReview(state, item, options = {}) {
  const mode = resolveExternalReviewMode(state, options.settings)
  if (mode === 'off') return false
  const current = state?.externalReview
  if (!current || current.status !== EXTERNAL_REVIEW_STATUS.AWAITING) return false
  if (current.scope === 'finalize') return true
  if (mode === 'wave' && Number.isInteger(current.wave)) {
    const { waveById } = computeItemWaves(state.items)
    const itemWave = waveById.get(item.id) ?? 0
    return itemWave > current.wave
  }
  return false
}

/**
 * Persist an awaiting external review checkpoint onto `state` in place.
 */
export function requestExternalCheckpoint(state, checkpoint, options = {}) {
  ensureCollaboration(state)
  const now = options.now ?? new Date().toISOString()
  const actor = options.actor ?? 'orchestrator'
  const prev = state.externalReview
  const approvedKeys = Array.isArray(prev?.approvedKeys) ? [...prev.approvedKeys] : []
  const history = Array.isArray(prev?.history) ? [...prev.history] : []
  const next = {
    status: EXTERNAL_REVIEW_STATUS.AWAITING,
    mode: checkpoint.mode ?? resolveExternalReviewMode(state, options.settings),
    scope: checkpoint.scope ?? 'wave',
    wave: Number.isInteger(checkpoint.wave) ? checkpoint.wave : 0,
    checkpointKey: String(checkpoint.checkpointKey ?? ''),
    itemIds: Array.isArray(checkpoint.itemIds) ? [...checkpoint.itemIds] : [],
    requestedAt: now,
    resolvedAt: null,
    reviewer: null,
    summary: '',
    findings: [],
    approvedKeys,
    history,
  }
  state.externalReview = next
  state.updatedAt = now
  appendEvent(state, {
    at: now,
    type: 'external-review/requested',
    actor,
    detail: `paused for external review (${next.scope} wave=${next.wave}, items=${next.itemIds.join(',')})`,
  })
  return next
}

function pushExternalHistory(history, entry) {
  const next = [...(Array.isArray(history) ? history : []), entry]
  if (next.length > MAX_EXTERNAL_HISTORY) next.splice(0, next.length - MAX_EXTERNAL_HISTORY)
  return next
}

/**
 * Approve the active (or matching) external review checkpoint, unlocking the
 * next wave or finalization.
 */
export function approveExternalCheckpoint(state, options = {}) {
  ensureCollaboration(state)
  const now = options.now ?? new Date().toISOString()
  const reviewer = String(options.reviewer ?? 'external').trim() || 'external'
  const summary = String(options.summary ?? '').trim()
  const prev = state.externalReview

  let target = prev && prev.status === EXTERNAL_REVIEW_STATUS.AWAITING ? prev : null
  if (target === null) {
    const evalResult = evaluateExternalCheckpoint(state, { settings: options.settings })
    if (evalResult.required && evalResult.checkpoint) {
      target = evalResult.checkpoint
    } else {
      throw new WorkflowError('no external review checkpoint is currently awaiting approval', 'WORKFLOW_NO_EXTERNAL_CHECKPOINT')
    }
  }
  if (options.checkpointKey && options.checkpointKey !== target.checkpointKey) {
    throw new WorkflowError(`external checkpoint key mismatch: expected "${target.checkpointKey}", got "${options.checkpointKey}"`, 'WORKFLOW_CHECKPOINT_MISMATCH')
  }

  const approvedKeys = [...new Set([...(Array.isArray(prev?.approvedKeys) ? prev.approvedKeys : []), target.checkpointKey])]
  if (approvedKeys.length > MAX_APPROVED_KEYS) approvedKeys.splice(0, approvedKeys.length - MAX_APPROVED_KEYS)

  const history = pushExternalHistory(prev?.history, {
    decision: 'approve',
    scope: target.scope,
    wave: target.wave,
    checkpointKey: target.checkpointKey,
    itemIds: [...(target.itemIds ?? [])],
    reviewer,
    summary,
    findingsCount: 0,
    at: now,
  })

  state.externalReview = {
    status: EXTERNAL_REVIEW_STATUS.APPROVED,
    mode: target.mode ?? resolveExternalReviewMode(state, options.settings),
    scope: target.scope,
    wave: target.wave,
    checkpointKey: target.checkpointKey,
    itemIds: [...(target.itemIds ?? [])],
    requestedAt: target.requestedAt ?? now,
    resolvedAt: now,
    reviewer,
    summary,
    findings: [],
    approvedKeys,
    history,
  }
  state.updatedAt = now
  appendEvent(state, {
    at: now,
    type: 'external-review/approved',
    actor: reviewer,
    detail: `approved ${target.scope} wave=${target.wave} (${(target.itemIds ?? []).join(',')})${summary ? `: ${summary}` : ''}`,
  })
  return { ok: true, externalReview: state.externalReview }
}

/**
 * Reject the active external review checkpoint with structured findings and
 * reopen every affected item into `changes_requested` so the orchestrator
 * wakes its worker for targeted rework.
 */
export function rejectExternalCheckpoint(state, options = {}) {
  ensureCollaboration(state)
  const now = options.now ?? new Date().toISOString()
  const reviewer = String(options.reviewer ?? 'external').trim() || 'external'
  const summary = String(options.summary ?? '').trim()
  const prev = state.externalReview

  const rawFindings = Array.isArray(options.findings) ? options.findings : []
  const normalizedFindings = rawFindings.map((entry, idx) => {
    const itemId = String(entry?.itemId ?? entry?.item_id ?? '').trim()
    const sevRaw = String(entry?.severity ?? 'major').trim().toLowerCase()
    const severity = SEVERITIES.includes(sevRaw) ? sevRaw : 'major'
    const claim = String(entry?.claim ?? entry?.message ?? '').trim()
    if (claim.length === 0) {
      throw new WorkflowError(`external finding #${idx + 1} needs a non-empty claim/message`, 'WORKFLOW_INVALID_FINDING')
    }
    return {
      id: String(entry?.id ?? `EXT-${idx + 1}`),
      itemId,
      severity,
      file: entry?.file ? String(entry.file) : null,
      line: Number.isInteger(entry?.line) ? entry.line : null,
      claim,
      suggestion: entry?.suggestion ? String(entry.suggestion) : null,
      resolution: null,
    }
  })

  const explicitIds = (Array.isArray(options.itemIds) ? options.itemIds : [])
    .map((id) => String(id ?? '').trim())
    .filter(Boolean)
  const findingIds = normalizedFindings.map((f) => f.itemId).filter(Boolean)
  let targetIds = [...new Set([...explicitIds, ...findingIds])]
  if (targetIds.length === 0 && prev && prev.status === EXTERNAL_REVIEW_STATUS.AWAITING && Array.isArray(prev.itemIds)) {
    targetIds = [...prev.itemIds]
  }
  if (targetIds.length === 0) {
    throw new WorkflowError('external rejection must specify at least one item_id or have an awaiting checkpoint', 'WORKFLOW_EMPTY_REJECTION')
  }
  if (summary.length === 0 && normalizedFindings.length === 0) {
    throw new WorkflowError('external rejection needs either a summary or at least one finding', 'WORKFLOW_EMPTY_REJECTION')
  }

  // Validate every target item exists before mutating any state.
  const targetItems = targetIds.map((id) => findItem(state, id))
  for (const item of targetItems) {
    const itemFindings = normalizedFindings
      .filter((f) => f.itemId === '' || f.itemId === item.id)
      .map((f, idx) => ({
        id: f.id || `EXT-${idx + 1}`,
        severity: f.severity,
        file: f.file,
        line: f.line,
        claim: f.claim,
        suggestion: f.suggestion,
        resolution: null,
      }))
    if (itemFindings.length === 0 && summary.length > 0) {
      itemFindings.push({
        id: 'EXT-1',
        severity: 'major',
        file: null,
        line: null,
        claim: summary,
        suggestion: null,
        resolution: null,
      })
    }
    const nextRound = (Array.isArray(item.reviews) ? item.reviews.length : 0) + 1
    const reportSeq = Number.isInteger(item.reportSeq) ? item.reportSeq : (item.report ? 1 : 0)
    if (!Array.isArray(item.reviews)) item.reviews = []
    item.reviews.push({
      round: nextRound,
      reportSeq,
      reviewer,
      requestedBy: reviewer,
      requestedAt: now,
      submittedAt: now,
      status: 'submitted',
      verdict: 'request_changes',
      summary: summary || `External review requested changes (${itemFindings.length} finding(s))`,
      findings: itemFindings,
      evidenceChecked: ['external review'],
      external: true,
    })
    item.reviewSeq = (Number.isInteger(item.reviewSeq) ? item.reviewSeq : 0) + 1
    item.status = ITEM_STATUS.CHANGES_REQUESTED
    item.approvedAt = null
    item.approvedBy = null
    item.overrideReason = null
    item.archived = false
    item.updatedAt = now
  }

  state.phase = RUN_PHASE.EXECUTING
  const scope = prev?.scope ?? 'wave'
  const wave = Number.isInteger(prev?.wave) ? prev.wave : 0
  const checkpointKey = prev?.checkpointKey ?? ''
  // Remove the rejected key if it had somehow been approved before.
  const approvedKeys = (Array.isArray(prev?.approvedKeys) ? prev.approvedKeys : []).filter((k) => k !== checkpointKey)
  const history = pushExternalHistory(prev?.history, {
    decision: 'reject',
    scope,
    wave,
    checkpointKey,
    itemIds: targetIds,
    reviewer,
    summary,
    findingsCount: normalizedFindings.length,
    at: now,
  })

  state.externalReview = {
    status: EXTERNAL_REVIEW_STATUS.REJECTED,
    mode: prev?.mode ?? resolveExternalReviewMode(state, options.settings),
    scope,
    wave,
    checkpointKey,
    itemIds: targetIds,
    requestedAt: prev?.requestedAt ?? now,
    resolvedAt: now,
    reviewer,
    summary,
    findings: normalizedFindings,
    approvedKeys,
    history,
  }
  state.updatedAt = now
  appendEvent(state, {
    at: now,
    type: 'external-review/rejected',
    actor: reviewer,
    detail: `rejected items [${targetIds.join(',')}] (${normalizedFindings.length} finding(s))${summary ? `: ${summary}` : ''}`,
  })
  return { ok: true, reopenedItems: targetIds, externalReview: state.externalReview }
}
