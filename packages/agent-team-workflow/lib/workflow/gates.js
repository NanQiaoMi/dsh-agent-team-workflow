/**
 * Quality gate evaluation for a run (`evaluateGates`).
 */

import {
  ITEM_STATUS,
  openBlockingProposals,
  pathInScope,
  planPending,
  RUN_PHASE,
} from './constants.js'
import { evaluateExternalCheckpoint } from './external-review.js'
import {
  currentReportSeq,
  isApproving,
  isAutoApproved,
  outstandingReviewers,
  reworkRounds,
  unresolvedFindings,
} from './review.js'
import { settleExpiredProposals } from './collaboration.js'

/**
 * Evaluate every quality gate of a run.
 * @param state - run state.
 * @param input - `{ settings, members, nativeTasks, overrides }`.
 * @returns gate result object.
 */
export function evaluateGates(state, input) {
  settleExpiredProposals(state, { now: input.now, settings: input.settings, members: input.members })
  const overrides = new Map((input.overrides ?? []).map((entry) => [entry.itemId, entry.reason]))
  const nativeById = new Map((input.nativeTasks ?? []).map((task) => [task.id, task]))
  const memberByName = new Map((input.members ?? []).map((member) => [member.name, member]))
  const itemGates = state.items.map((item) => {
    const failures = []
    const warnings = []
    const override = overrides.get(item.id) ?? null

    if (item.report === null) failures.push('no work report submitted')
    const commands = item.report?.commands ?? []
    const missingExit = commands.filter((command) => !Number.isInteger(command.exitCode))
    const emptyCommand = commands.filter((command) => String(command.command ?? '').trim().length === 0)
    if (item.evidenceOptional !== true && item.archived !== true) {
      if (commands.length === 0) failures.push('no verification command recorded')
      else if (missingExit.length > 0) failures.push(`${missingExit.length} command(s) recorded without an integer exit_code`)
      if (emptyCommand.length > 0) failures.push(`${emptyCommand.length} command(s) recorded with an empty command line`)
      if ((item.report?.evidence ?? []).length === 0) failures.push('no supporting evidence quoted or referenced')
    }

    const unapprovedDependencies = item.blockedBy.filter((blocker) => {
      const dependency = state.items.find((candidate) => candidate.id === blocker)
      return dependency === undefined || (dependency.status !== ITEM_STATUS.APPROVED && dependency.overrideReason === null)
    })
    if (unapprovedDependencies.length > 0) failures.push(`dependencies not approved: ${unapprovedDependencies.join(', ')}`)

    const submitted = item.reviews.filter((review) => review.status === 'submitted')
    const unverifiedApprovals = submitted.filter((review) => isApproving(review.verdict) && review.evidenceChecked.length === 0)
    if (input.settings.requireReviewEvidence !== false) {
      for (const review of unverifiedApprovals) failures.push(`review round ${review.round} by ${review.reviewer} approved without declaring any inspected evidence`)
    } else if (unverifiedApprovals.length > 0) {
      warnings.push(`${unverifiedApprovals.length} approving review(s) declare no inspected evidence`)
    }
    const resolvedDepth = item.resolvedReview?.depth ?? (item.reviewDepth && item.reviewDepth !== 'auto' ? item.reviewDepth : null)
    if (resolvedDepth === 'deep' && item.definitionOfDone.length > 0 && item.archived !== true) {
      const missingDodApprovals = submitted.filter(
        (review) =>
          (Number.isInteger(review.reportSeq) ? review.reportSeq : 0) === currentReportSeq(item) &&
          isApproving(review.verdict) &&
          (!Array.isArray(review.dodChecks) || review.dodChecks.length === 0),
      )
      if (missingDodApprovals.length > 0) {
        const msg = `deep review round ${missingDodApprovals.map((r) => r.round).join(', ')} omitted explicit dod_checks`
        if (input.settings?.strictReviewRubric === true) failures.push(msg)
        else warnings.push(msg)
      }
    }
    for (const warning of item.report?.sequenceWarnings ?? []) warnings.push(warning)

    const outstanding = outstandingReviewers(item)
    const peerReviewRequired = item.needsReview !== false && !isAutoApproved(item)
    if (peerReviewRequired && outstanding.length > 0) {
      failures.push(`review not approved by: ${outstanding.join(', ')}`)
    }
    if (isAutoApproved(item)) warnings.push(`approved without peer review by the low-risk host path (${(item.report.autoApproved.reasons ?? []).join(', ') || 'light'})`)
    if (peerReviewRequired && item.reviewers.length === 0) {
      failures.push('no peer reviewer was ever assigned; the owner must invite one with team_flow_work {action:"request_review"}')
    }
    if (planPending(state, item)) failures.push('plan-first item has no approved plan')
    const contractVal = item.report?.contractValidation ?? item.handoffPacket?.validation ?? null
    if (contractVal && contractVal.ok === false) {
      const detail = contractVal.error || `missing required methods: [${(contractVal.missing || []).join(', ')}]`
      if (input.settings.strictContracts === true) {
        failures.push(`contract "${contractVal.contractId}" violation: ${detail}`)
      } else {
        warnings.push(`contract "${contractVal.contractId}" warning: ${detail}`)
      }
    }
    if (input.settings.gitRequireVerify === true) {
      const git = item.git ?? null
      if (git === null || git.verify === null || git.verify === undefined) failures.push('git verification missing (gitRequireVerify is on)')
      else if (git.verify.ok !== true) failures.push(`git verification failed (${git.verify.results?.filter((entry) => entry.exitCode !== 0).map((entry) => entry.command).join(', ') || 'commands not green'})`)
    }
    const blockingProposals = openBlockingProposals(state, item.id)
    if (blockingProposals.length > 0) {
      failures.push(`open blocking proposal(s): ${blockingProposals.map((proposal) => `${proposal.id}(${proposal.kind})`).join(', ')}`)
    }
    if (reworkRounds(item) > input.settings.maxReviewRounds) {
      warnings.push(`${reworkRounds(item)} rework round(s) exceeded the configured maximum`)
    }
    const openFindings = unresolvedFindings(item)
    if (openFindings.length > 0) failures.push(`${openFindings.length} unresolved review finding(s)`)

    const outside = []
    if (item.report !== null) {
      for (const file of item.report.files) {
        if (item.writeScopes.length === 0) continue
        if (!item.writeScopes.some((scope) => pathInScope(file, scope))) outside.push(file)
      }
    }
    if (outside.length > 0) {
      if (input.settings.strictScopes) failures.push(`files outside the declared write scope: ${outside.join(', ')}`)
      else warnings.push(`files outside the declared write scope: ${outside.join(', ')}`)
    }

    for (const reviewer of item.reviewers) {
      const member = memberByName.get(reviewer)
      if (member?.context === 'fork') warnings.push(`reviewer "${reviewer}" was spawned with forked context; independence is weaker than a fresh reviewer`)
      if (reviewer === item.owner) failures.push(`reviewer "${reviewer}" is also the author`)
    }

    const nativeTask = item.taskId === null ? null : nativeById.get(item.taskId)
    if (nativeTask !== undefined && nativeTask !== null && nativeTask.status !== 'completed') {
      warnings.push(`backing Team task ${nativeTask.status}`)
    }
    if (nativeTask === undefined && item.taskId !== null) warnings.push(`backing Team task ${item.taskId} not found on the board`)

    const waived = override === null ? [] : [...failures]
    const pass = failures.length === 0 || override !== null
    return {
      id: item.id,
      pass,
      overridden: override !== null,
      overrideReason: override,
      waived,
      failures,
      warnings,
    }
  })

  const blockingEscalations = state.escalations.filter((escalation) => escalation.blocking && !escalation.resolved)
  const teamFailures = []
  if (blockingEscalations.length > 0) teamFailures.push(`unresolved blocking escalation(s): ${blockingEscalations.map((escalation) => escalation.id).join(', ')}`)
  if (state.phase === RUN_PHASE.FINALIZED) teamFailures.push('run is already finalized')
  const externalCheck = evaluateExternalCheckpoint(state, { settings: input.settings })
  if (externalCheck.required && externalCheck.checkpoint) {
    teamFailures.push(`awaiting external review (${externalCheck.checkpoint.scope} wave=${externalCheck.checkpoint.wave}: ${(externalCheck.checkpoint.itemIds ?? []).join(', ')})`)
  }
  const pass = itemGates.every((gate) => gate.pass) && teamFailures.length === 0
  return {
    pass,
    evaluatedAt: input.now,
    itemGates,
    teamFailures,
    blockingEscalations: blockingEscalations.map((escalation) => escalation.id),
  }
}
