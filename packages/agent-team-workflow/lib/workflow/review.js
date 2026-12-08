/**
 * Report submission, mutual review lifecycle, and escalation arbitration.
 */

import { validateReviewSubmission } from '../review-policy.js'
import {
  appendEvent,
  findItem,
  ITEM_STATUS,
  openBlockingProposals,
  planPending,
  RUN_PHASE,
  WorkflowError,
} from './constants.js'
import {
  allReviewersApproved,
  currentReportSeq,
  isApproving,
  lowRiskAutoApproval,
  openReview,
  outstandingReviewers,
  pendingReview,
  pendingReviewerNames,
  pendingReviewFor,
  raiseEscalation,
  reworkRounds,
  unresolvedFindings,
} from './review-helpers.js'

export * from './review-helpers.js'

/**
 * Apply one work report from an item owner.
 * @param state - run state (mutated).
 * @param input - `{ itemId, caller, report, now, settings }`.
 * @returns `{ item, review, nextReviewer }`.
 */
export function applyReport(state, input) {
  const item = findItem(state, input.itemId)
  const now = input.now
  const report = input.report
  if (planPending(state, item)) {
    throw new WorkflowError(
      `item "${item.id}" is plan-first: submit a plan with team_flow_plan_approval and get it approved before reporting`,
      'WORKFLOW_PLAN_REQUIRED',
    )
  }
  const open = unresolvedFindings(item)
  if (open.length > 0) {
    const ids = open.map((entry) => entry.finding.id).join(', ')
    throw new WorkflowError(
      `item "${item.id}" still has unresolved review findings (${ids}); answer them with team_flow_review_respond before reporting again`,
      'WORKFLOW_OPEN_FINDINGS',
    )
  }
  const unapprovedBlockers = item.blockedBy.filter((blocker) => {
    const dependency = findItem(state, blocker)
    return dependency.status !== ITEM_STATUS.APPROVED && dependency.overrideReason === null
  })
  if (unapprovedBlockers.length > 0) {
    throw new WorkflowError(
      input.settings?.earlyDownstreamStart === true
        ? `item "${item.id}" depends on ${unapprovedBlockers.join(', ')}, which is still in review. Keep your work as is and end your turn: you will get a [DEPENDENCY_APPROVED] notice when it is approved, then report again.`
        : `item "${item.id}" depends on ${unapprovedBlockers.join(', ')}, which is not approved yet. Wait for the dependency, or have the Lead accept its risk with a gate override, before reporting.`,
      'WORKFLOW_DEPENDENCY_NOT_APPROVED',
    )
  }
  // Checked before any mutation so a rejected report leaves the item untouched.
  if (item.needsReview === false && input.settings?.fastPath === true && report.hostVerified?.ok !== true) {
    throw new WorkflowError(
      `item "${item.id}" runs on the fast path, where a passing host verify replaces peer review, but this report has ${report.hostVerified ? 'a failing' : 'no'} host verify. Fix the failing command(s) and report again (a deviation cannot stand in for verification), or ask the Lead to accept the risk with a gate override.`,
      'WORKFLOW_FAST_PATH_UNVERIFIED',
    )
  }
  // A workflow template's host-verify stage (ADR-033) has the same contract.
  if (item.needsReview === false && item.requireHostVerify === true && report.hostVerified?.ok !== true) {
    throw new WorkflowError(
      `item "${item.id}" is a host-verify workflow stage: a passing host verify approves it, but this report has ${report.hostVerified ? 'a failing' : 'no'} host verify. Fix the failing command(s) and report again (a deviation cannot stand in for verification), or ask the Lead to accept the risk with a gate override.`,
      'WORKFLOW_STAGE_UNVERIFIED',
    )
  }
  item.reportSeq = currentReportSeq(item) + 1
  if (input.handoffPacket !== undefined) {
    item.handoffPacket = input.handoffPacket
  }
  item.report = {
    summary: report.summary,
    files: report.files,
    commands: report.commands,
    evidence: report.evidence,
    openQuestions: report.openQuestions,
    risks: report.risks,
    deviation: report.deviation ?? null,
    ...(report.hostVerified ? { hostVerified: report.hostVerified } : {}),
    sequenceWarnings: [],
    submittedBy: input.caller,
    submittedAt: now,
  }
  item.updatedAt = now
  item.reportedAt = now
  item.overrideReason = null
  for (const review of item.reviews) {
    if (review.status === 'pending') review.status = 'superseded'
  }
  appendEvent(state, { at: now, type: 'item/reported', actor: input.caller, detail: `${item.id}: ${report.summary.slice(0, 160)}` })

  const opened = []
  const autoApproval = lowRiskAutoApproval(item, input.settings)
  if (item.needsReview === false || autoApproval !== null) {
    item.status = ITEM_STATUS.APPROVED
    item.approvedAt = now
    item.approvedBy = item.needsReview === false && input.settings?.fastPath === true
      ? 'host:fast-path'
      : item.needsReview === false && item.requireHostVerify === true
        ? 'host:verify'
        : autoApproval !== null ? 'host:low-risk' : 'self'
    item.pendingReviewer = null
    item.pendingReviewers = []
    if (autoApproval !== null) {
      item.report.autoApproved = { at: now, reasons: autoApproval.reasons, sha: autoApproval.sha }
      appendEvent(state, { at: now, type: 'item/auto-approved', actor: 'host', detail: `${item.id}: low-risk (${autoApproval.reasons.join(', ')}), host verify ${autoApproval.sha?.slice(0, 7) ?? 'passed'}` })
    }
  } else {
    // A new report invalidates earlier verdicts by construction (they bind to
    // the previous reportSeq), so every declared reviewer must sign this
    // version. There is deliberately no "already approved" shortcut here.
    const parallel = input.settings?.parallelReviews !== false
    const remaining = outstandingReviewers(item)
    const pool = remaining.length > 0 ? remaining : item.reviewers
    const targets = pool.length === 0 ? [] : (parallel ? [...pool] : [pool[0]])
    if (targets.length === 0) {
      // Open-queue item without a declared reviewer: the author must invite a
      // peer, so the item waits in review with no pending review yet. The nudge
      // stays in next_actions instead of the channel: a channel post here used
      // to trigger a storm of "already handled" replies once the owner invited
      // a reviewer seconds later (observed in run-20261102052850-il6f).
      item.status = ITEM_STATUS.IN_REVIEW
      item.pendingReviewer = null
      item.pendingReviewers = []
    } else {
      for (const targetReviewer of targets) {
        opened.push(openReview(item, targetReviewer, { now, actor: input.caller }))
      }
      item.pendingReviewer = opened[0].reviewer
      item.pendingReviewers = pendingReviewerNames(item)
    }
  }
  state.phase = state.items.every((candidate) => candidate.status === ITEM_STATUS.APPROVED) ? RUN_PHASE.CONVERGED : RUN_PHASE.REVIEWING
  state.updatedAt = now
  return {
    item,
    review: opened[0] ?? null,
    reviews: opened,
    nextReviewer: opened[0]?.reviewer ?? null,
    nextReviewers: opened.map((entry) => entry.reviewer),
  }
}

/**
 * Apply one reviewer verdict.
 * @param state - run state (mutated).
 * @param input - `{ itemId, reviewer, verdict, summary, findings, evidenceChecked, dodChecks?, settings?, now }`.
 * @returns `{ item, review, nextReviewer, nextReview, nextReviewOpened }`.
 */
export function applyReviewSubmit(state, input) {
  const item = findItem(state, input.itemId)
  const review = pendingReviewFor(item, input.reviewer) ?? pendingReview(item)
  if (review === null) throw new WorkflowError(`item "${item.id}" has no pending review`, 'WORKFLOW_NO_PENDING_REVIEW')
  if (review.reviewer !== input.reviewer) {
    throw new WorkflowError(`the pending review of "${item.id}" is assigned to "${review.reviewer}", not "${input.reviewer}"`, 'WORKFLOW_NOT_REVIEWER')
  }
  if (isApproving(input.verdict)) {
    const blocking = openBlockingProposals(state, item.id)
    if (blocking.length > 0) {
      throw new WorkflowError(
        `item "${item.id}" has open blocking proposal(s) ${blocking.map((proposal) => proposal.id).join(', ')}; settle them with team_flow_decide before approving`,
        'WORKFLOW_OPEN_PROPOSAL',
      )
    }
  }
  const findingIds = new Set()
  const findings = input.findings.map((finding, index) => {
    const id = finding.id ?? `F${index + 1}`
    if (findingIds.has(id)) throw new WorkflowError(`duplicate finding id "${id}" in one review`, 'WORKFLOW_DUPLICATE_FINDING')
    findingIds.add(id)
    return {
      id,
      severity: finding.severity,
      file: finding.file ?? null,
      line: finding.line ?? null,
      claim: finding.claim,
      suggestion: finding.suggestion ?? null,
      resolution: null,
    }
  })
  if (!isApproving(input.verdict) && findings.length === 0) {
    throw new WorkflowError('a non-approving verdict must report at least one finding', 'WORKFLOW_FINDINGS_REQUIRED')
  }
  for (const finding of findings) {
    if ((finding.severity === 'blocker' || finding.severity === 'major') && (finding.file === null || finding.file.length === 0)) {
      throw new WorkflowError(`finding "${finding.id}" is ${finding.severity} and must name the file it is about`, 'WORKFLOW_FINDING_FILE_REQUIRED')
    }
  }
  const effectiveDepth = item.resolvedReview?.depth ?? (item.reviewDepth && item.reviewDepth !== 'auto' ? item.reviewDepth : 'standard')
  const effectiveProfile = item.resolvedReview?.profile ?? (item.reviewProfile && item.reviewProfile !== 'auto' ? item.reviewProfile : 'code')
  const dodChecks = Array.isArray(input.dodChecks) ? input.dodChecks : []
  const rubricCheck = validateReviewSubmission({
    item,
    reviewDepth: effectiveDepth,
    verdict: input.verdict,
    findings,
    dodChecks,
    settings: input.settings ?? state.settings ?? {},
  })
  if (!rubricCheck.ok) {
    throw new WorkflowError(rubricCheck.message, rubricCheck.code)
  }
  review.status = 'submitted'
  review.verdict = input.verdict
  review.summary = input.summary
  review.findings = findings
  review.evidenceChecked = input.evidenceChecked
  review.dodChecks = dodChecks
  review.reviewDepth = effectiveDepth
  review.reviewProfile = effectiveProfile
  review.reviewedSha = input.reviewedSha ?? item.git?.sha ?? null
  review.submittedAt = input.now
  if (isApproving(input.verdict)) {
    // Approving with observations is an early stop, not a rework request: the
    // reviewer accepts the work, so its findings are recorded as accepted and
    // never block the gate or assign work to the author.
    for (const finding of findings) {
      finding.resolution = {
        state: 'accepted_by_reviewer',
        evidence: null,
        note: 'recorded together with an approving verdict',
        at: input.now,
        by: input.reviewer,
      }
    }
  } else {
    item.reworkTotal = reworkRounds(item) + 1
  }
  item.updatedAt = input.now
  appendEvent(state, { at: input.now, type: 'review/submitted', actor: input.reviewer, detail: `${item.id} round ${review.round}: ${input.verdict}` })

  let nextReviewer = null
  let nextReview = null
  let nextReviewOpened = false
  if (isApproving(input.verdict)) {
    if (allReviewersApproved(item)) {
      item.status = ITEM_STATUS.APPROVED
      item.approvedAt = input.now
      item.approvedBy = 'review'
    } else if (unresolvedFindings(item).length > 0) {
      item.status = ITEM_STATUS.CHANGES_REQUESTED
    } else {
      item.status = ITEM_STATUS.IN_REVIEW
      nextReviewer = outstandingReviewers(item)[0] ?? null
      if (nextReviewer !== null) {
        const existingPending = pendingReviewFor(item, nextReviewer)
        if (existingPending !== null) {
          nextReview = existingPending
        } else {
          nextReview = openReview(item, nextReviewer, { now: input.now, actor: input.reviewer })
          nextReviewOpened = true
        }
      }
    }
  } else {
    item.status = ITEM_STATUS.CHANGES_REQUESTED
  }
  state.phase = state.items.every((candidate) => candidate.status === ITEM_STATUS.APPROVED) ? RUN_PHASE.CONVERGED : RUN_PHASE.REVIEWING
  item.pendingReviewer = pendingReview(item)?.reviewer ?? null
  item.pendingReviewers = pendingReviewerNames(item)
  state.updatedAt = input.now
  return { item, review, nextReview, nextReviewer, nextReviewOpened }
}

/**
 * Apply one author response to review findings.
 * @param state - run state (mutated).
 * @param input - `{ itemId, author, responses, now, settings }`.
 * @returns `{ item, nextReview, nextReviewer, escalated }`.
 */
export function applyReviewRespond(state, input) {
  const item = findItem(state, input.itemId)
  const pending = unresolvedFindings(item)
  if (pending.length === 0) {
    throw new WorkflowError(`item "${item.id}" has no unresolved review findings to respond to`, 'WORKFLOW_NOTHING_TO_RESOLVE')
  }
  const byId = new Map()
  for (const { finding } of pending) byId.set(finding.id, finding)
  for (const response of input.responses) {
    const finding = byId.get(response.findingId)
    if (finding === undefined) throw new WorkflowError(`unknown or already resolved finding "${response.findingId}"`, 'WORKFLOW_UNKNOWN_FINDING')
    finding.resolution = {
      state: response.state,
      evidence: response.evidence ?? null,
      note: response.note ?? null,
      at: input.now,
      by: input.author,
    }
  }
  const stillOpen = unresolvedFindings(item)
  if (stillOpen.length > 0) {
    const missing = stillOpen.map((entry) => entry.finding.id).join(', ')
    throw new WorkflowError(`every finding needs a response; still open: ${missing}`, 'WORKFLOW_FINDINGS_UNRESOLVED')
  }

  const seq = currentReportSeq(item)
  const currentReviews = item.reviews.filter(
    (review) => review.status === 'submitted' && (Number.isInteger(review.reportSeq) ? review.reportSeq : 0) === seq,
  )
  const rebuttedBlocker = currentReviews.some((review) =>
    review.findings.some((finding) => finding.severity === 'blocker' && finding.resolution?.state === 'rebut'),
  )
  const lastReview = currentReviews.at(-1) ?? item.reviews.filter((review) => review.status === 'submitted').at(-1)
  if (rebuttedBlocker) {
    item.status = ITEM_STATUS.ESCALATED
    raiseEscalation(state, {
      kind: 'arbitration',
      subject: `Blocker rebutted on ${item.id}`,
      detail: `The author rebutted a blocker finding; the Lead must decide. Review round ${lastReview?.round ?? '?'} by ${lastReview?.reviewer ?? 'unknown'}.`,
      blocking: true,
      actor: input.author,
      itemId: item.id,
      now: input.now,
    })
    state.updatedAt = input.now
    return { item, nextReview: null, nextReviewer: null, nextReviewers: [], escalated: true }
  }

  if (reworkRounds(item) >= input.settings.maxReviewRounds) {
    item.status = ITEM_STATUS.ESCALATED
    raiseEscalation(state, {
      kind: 'arbitration',
      subject: `Review rounds exhausted for ${item.id}`,
      detail: `The author addressed all findings but ${reworkRounds(item)} rework round(s) are already used (maximum ${input.settings.maxReviewRounds}) without approval.`,
      blocking: true,
      actor: 'workflow',
      itemId: item.id,
      now: input.now,
    })
    state.updatedAt = input.now
    return { item, nextReview: null, nextReviewer: null, nextReviewers: [], escalated: true }
  }

  const nonApprovingReviewers = [
    ...new Set(
      currentReviews
        .filter((review) => !isApproving(review.verdict) && review.external !== true)
        .map((review) => review.reviewer)
        .filter(Boolean),
    ),
  ]
  const internalFallback = (lastReview?.external !== true ? lastReview?.reviewer : null)
    ?? outstandingReviewers(item)[0]
    ?? item.reviewers[0]
  const candidateReviewers = nonApprovingReviewers.length > 0 ? nonApprovingReviewers : (internalFallback ? [internalFallback] : [])
  const parallel = input.settings?.parallelReviews !== false
  const targetReviewers = parallel ? candidateReviewers : candidateReviewers.slice(0, 1)

  const opened = []
  for (const reviewer of targetReviewers) {
    if (pendingReviewFor(item, reviewer) === null) {
      opened.push(openReview(item, reviewer, { now: input.now, actor: input.author }))
    }
  }
  item.status = ITEM_STATUS.IN_REVIEW
  item.pendingReviewer = pendingReview(item)?.reviewer ?? null
  item.pendingReviewers = pendingReviewerNames(item)
  appendEvent(state, { at: input.now, type: 'item/responded', actor: input.author, detail: `${item.id}: responded to ${input.responses.length} finding(s)` })
  state.updatedAt = input.now
  const firstNext = opened[0] ?? pendingReview(item)
  return {
    item,
    nextReview: firstNext,
    nextReviewer: firstNext?.reviewer ?? null,
    nextReviewers: opened.map((entry) => entry.reviewer),
    escalated: false,
  }
}
