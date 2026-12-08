/**
 * Pure review state queries, low-risk auto-approval checks, review-round
 * creation, and escalation record helpers.
 *
 * Leaf submodule under `lib/workflow/` consumed by `./review.js`.
 */

import { classifyDiffRisk } from '../review-policy.js'
import { appendEvent, ITEM_STATUS, WorkflowError } from './constants.js'

/** @returns a fresh escalation id for one run. */
function nextEscalationId(state) {
  return `esc-${state.escalations.length + 1}`
}

/** @returns the report version new verdicts must bind to. */
export function currentReportSeq(item) {
  return Number.isInteger(item.reportSeq) ? item.reportSeq : 0
}

/**
 * Return the last review submitted by one reviewer **for the current report**.
 * Approvals are version-bound: a verdict for an older report can never approve
 * a newer one, which is what stops a re-report from inheriting old sign-off.
 * @param item - item whose reviews to scan.
 * @param reviewer - reviewer member name.
 * @returns the review, or `null`.
 */
export function lastReviewOf(item, reviewer) {
  const seq = currentReportSeq(item)
  for (let index = item.reviews.length - 1; index >= 0; index -= 1) {
    const review = item.reviews[index]
    if (review.reviewer !== reviewer) continue
    if (review.status === 'superseded') continue
    if ((Number.isInteger(review.reportSeq) ? review.reportSeq : 0) !== seq) continue
    return review
  }
  return null
}

/** @returns all currently pending reviews of one item. */
export function pendingReviews(item) {
  return (Array.isArray(item?.reviews) ? item.reviews : []).filter((review) => review.status === 'pending')
}

/** @returns the currently pending review for one specific reviewer, or `null`. */
export function pendingReviewFor(item, reviewer) {
  return (Array.isArray(item?.reviews) ? item.reviews : []).find((review) => review.status === 'pending' && review.reviewer === reviewer) ?? null
}

/** @returns unique names of reviewers with a currently pending review on one item. */
export function pendingReviewerNames(item) {
  return [...new Set(pendingReviews(item).map((review) => review.reviewer).filter(Boolean))]
}

/** @returns the currently pending review of one item, if any. */
export function pendingReview(item) {
  return item.reviews.find((review) => review.status === 'pending') ?? null
}

/** @returns whether one verdict counts as approval. */
export function isApproving(verdict) {
  return verdict === 'approve' || verdict === 'approve_with_nits'
}

/** @returns whether every declared reviewer of an item has approved. */
export function allReviewersApproved(item) {
  if (item.needsReview === false) return true
  if (item.archived === true) return true
  if (item.reviewers.length === 0) return false
  return item.reviewers.every((reviewer) => {
    const latest = lastReviewOf(item, reviewer)
    return latest !== null && isApproving(latest.verdict)
  })
}

/** @returns the reviewers of one item that have not approved yet. */
export function outstandingReviewers(item) {
  if (item.needsReview === false || item.archived === true) return []
  return item.reviewers.filter((reviewer) => {
    const latest = lastReviewOf(item, reviewer)
    return latest === null || !isApproving(latest.verdict)
  })
}

/** @returns count of internal reviews actually submitted (pending, superseded, and external excluded). */
export function submittedRounds(item) {
  return item.reviews.filter((review) => review.status === 'submitted' && review.external !== true).length
}

/**
 * Count the rework rounds of one item. One round is a submitted non-approving
 * verdict that forced changes; approvals by other reviewers do not consume the
 * budget, so a multi-reviewer item can still iterate.
 *
 * The counter is cumulative for the item's lifetime on purpose: a fresh report
 * must not reset it, otherwise an author could re-report after every response
 * and never reach the escalation threshold. Only the Lead's explicit
 * `reopen` repair clears it.
 * @param item - item to inspect.
 * @returns number of non-approving verdicts ever submitted for this item.
 */
export function reworkRounds(item) {
  return Number.isInteger(item.reworkTotal) ? item.reworkTotal : 0
}

/** @returns unresolved findings across the current report's submitted reviews. */
export function unresolvedFindings(item) {
  if (item.archived === true) return []
  const seq = currentReportSeq(item)
  const result = []
  for (const review of item.reviews) {
    if ((Number.isInteger(review.reportSeq) ? review.reportSeq : 0) !== seq) continue
    for (const finding of review.findings) {
      if (finding.resolution === null || finding.resolution === undefined) result.push({ review, finding })
    }
  }
  return result
}

/**
 * Create one pending review round and attach it to the item.
 * @param item - item to attach to (mutated).
 * @param reviewer - reviewer member name.
 * @param options - `{ now, actor }`.
 * @returns the created review.
 */
export function openReview(item, reviewer, options) {
  const review = {
    round: item.reviewSeq + 1,
    reportSeq: currentReportSeq(item),
    reviewer,
    requestedBy: options.actor,
    requestedAt: options.now,
    status: 'pending',
    verdict: null,
    summary: '',
    findings: [],
    evidenceChecked: [],
    submittedAt: null,
  }
  item.reviewSeq += 1
  item.reviews.push(review)
  item.pendingReviewer = pendingReview(item)?.reviewer ?? reviewer
  item.pendingReviewers = pendingReviewerNames(item)
  item.status = ITEM_STATUS.IN_REVIEW
  return review
}

/**
 * Decide whether a first report may skip peer review (`autoApproveLowRisk`):
 * the item must never have been reviewed, the auto-classified depth must be
 * `light` with no high-risk file, and the host verify must have passed every
 * command on the reported snapshot.
 * @param item - item being reported (its new report already attached).
 * @param settings - run settings.
 * @returns `{ reasons, sha }` or null.
 */
export function lowRiskAutoApproval(item, settings) {
  if (settings?.autoApproveLowRisk !== true || item?.needsReview === false) return null
  if ((item.reviews ?? []).some((review) => review.status === 'submitted')) return null
  const report = item.report
  if (!Array.isArray(report?.files) || report.files.length === 0) return null
  const hv = report.hostVerified
  if (hv?.ok !== true || !Array.isArray(hv.commands) || hv.commands.length === 0) return null
  if (!hv.commands.every((entry) => entry?.exitCode === 0 || entry?.allowedFailure === true)) return null
  const risk = classifyDiffRisk({ files: report.files, item, settings })
  if (risk.autoDetected !== true || risk.depth !== 'light' || risk.highRiskFiles.length > 0) return null
  return { reasons: risk.reasons, sha: typeof hv.sha === 'string' ? hv.sha : null }
}

/** @returns whether the current report was approved by the host's low-risk path. */
export function isAutoApproved(item) {
  const marker = item?.report?.autoApproved
  return marker !== null && typeof marker === 'object'
}

/**
 * Create one escalation record.
 * @param state - run state (mutated).
 * @param input - escalation fields.
 * @returns the created escalation.
 */
export function raiseEscalation(state, input) {
  if (input.itemId !== undefined && input.itemId !== null) {
    const existing = state.escalations.find((candidate) => !candidate.resolved && candidate.itemId === input.itemId && candidate.kind === input.kind)
    if (existing !== undefined) return existing
  }
  const escalation = {
    id: nextEscalationId(state),
    kind: input.kind,
    subject: input.subject,
    detail: input.detail,
    blocking: input.blocking,
    itemId: input.itemId ?? null,
    createdBy: input.actor,
    createdAt: input.now,
    resolved: false,
    resolution: null,
    resolvedBy: null,
    resolvedAt: null,
  }
  state.escalations.push(escalation)
  appendEvent(state, { at: input.now, type: 'escalation/raised', actor: input.actor, detail: `${escalation.id} ${input.subject}` })
  return escalation
}

/**
 * Resolve one escalation.
 * @param state - run state (mutated).
 * @param input - `{ escalationId, resolution, actor, now }`.
 * @returns the resolved escalation.
 */
export function resolveEscalation(state, input) {
  const escalation = state.escalations.find((candidate) => candidate.id === input.escalationId)
  if (escalation === undefined) throw new WorkflowError(`unknown escalation "${input.escalationId}"`, 'WORKFLOW_UNKNOWN_ESCALATION')
  if (escalation.resolved) throw new WorkflowError(`escalation "${escalation.id}" is already resolved`, 'WORKFLOW_ESCALATION_ALREADY_RESOLVED')
  escalation.resolved = true
  escalation.resolution = input.resolution
  escalation.resolvedBy = input.actor
  escalation.resolvedAt = input.now
  appendEvent(state, { at: input.now, type: 'escalation/resolved', actor: input.actor, detail: `${escalation.id}: ${input.resolution.slice(0, 160)}` })
  state.updatedAt = input.now
  return escalation
}
