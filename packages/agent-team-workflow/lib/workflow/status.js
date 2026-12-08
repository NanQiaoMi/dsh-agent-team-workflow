/**
 * Full and brief status builders and model-facing payload trimmers.
 */

import {
  ITEM_STATUS,
  openBlockingProposals,
} from './constants.js'
import {
  pendingReview,
  pendingReviewerNames,
  reworkRounds,
  submittedRounds,
  unresolvedFindings,
} from './review.js'
import { settleExpiredProposals } from './collaboration.js'
import { collaborationSummary, nextActions } from './next-actions.js'

/**
 * Build the compact status object returned by `team_flow_status`.
 * @param state - run state.
 * @param input - `{ me, role, settings, members, artifacts }`.
 * @returns model-facing status record.
 */
export function buildStatus(state, input) {
  settleExpiredProposals(state, { now: input.now, settings: input.settings, members: input.members })
  const view = input.view === 'brief' ? 'brief' : 'full'
  const sinceRev = Number.isInteger(input.sinceRev) ? input.sinceRev : null
  if (view === 'brief' && sinceRev !== null && state.rev === sinceRev) {
    // Fast path for "anything new since my last read?": a few dozen bytes
    // instead of the whole board. next_actions stays available because it is
    // the authoritative assignment, not free-form history.
    return {
      workflow_version: state.workflowVersion,
      run_id: state.runId,
      rev: state.rev,
      phase: state.phase,
      unchanged: true,
      next_actions: nextActions(state, { ...input, me: input.me.name }),
    }
  }
  if (view === 'brief') return buildBriefStatus(state, input, { sinceRev })
  const me = input.me
  const items = state.items.map((item) => {
    const pending = pendingReview(item)
    const latest = item.reviews.filter((review) => review.status !== 'pending').at(-1) ?? null
    const task = item.taskId === null ? null : (input.tasksById?.get(item.taskId) ?? null)
    return {
      id: item.id,
      subject: item.subject,
      owner: item.owner,
      role: item.role,
      status: item.status,
      task_id: item.taskId,
      task: task === null ? null : { id: item.taskId, revision: task.revision, status: task.status },
      definition_of_done: item.definitionOfDone,
      reviewers: item.reviewers,
      repair_log: item.repairLog ?? [],
      write_scopes: item.writeScopes,
      blocked_by: item.blockedBy,
      reported: item.report !== null,
      reviews: {
        // `rework_rounds` is the number the gate budgets; `submitted_rounds`
        // counts every submitted verdict including approvals. They differ by
        // design and are both surfaced so the Lead never has to guess.
        rework_rounds: reworkRounds(item),
        submitted_rounds: submittedRounds(item),
        max_rounds: input.settings.maxReviewRounds,
        pending_reviewer: pending?.reviewer ?? null,
        verdicts: item.reviews
          .filter((review) => review.status === 'submitted')
          .map((review) => ({ reviewer: review.reviewer, verdict: review.verdict, round: review.round, report_seq: review.reportSeq ?? 0 })),
        latest_summary: latest?.summary ?? null,
      },
      open_findings: unresolvedFindings(item).length,
      report_summary: item.report?.summary ?? null,
      override: item.overrideReason ?? null,
      assignment: item.assignment ?? 'lead',
      claim: item.claim ?? null,
      plan: item.plan ?? null,
      git: item.git ?? null,
      pending_reviewer: pending?.reviewer ?? item.pendingReviewer ?? null,
      pending_reviewers: pendingReviewerNames(item),
      review_depth: item.resolvedReview?.depth ?? item.reviewDepth ?? 'auto',
      review_profile: item.resolvedReview?.profile ?? item.reviewProfile ?? 'auto',
      review_requests: item.reviewRequests ?? [],
      handoffs: item.handoffs ?? [],
      open_proposals: openBlockingProposals(state, item.id).length,
      ...(input.detailItemId === item.id
        ? {
            // Detailed records get their own keys: overwriting the compact
            // `reviews` summary with the raw array would break every reader
            // that asks for the counters. Strings are bounded so one long
            // report cannot flood a model context with megabytes.
            report: trimReport(item.report),
            review_records: trimReviews(item.reviews),
            handoff_packet: item.handoffPacket ?? null,
          }
        : {}),
    }
  })
  const counts = {
    total: state.items.length,
    approved: state.items.filter((item) => item.status === ITEM_STATUS.APPROVED).length,
    pending: state.items.filter((item) => item.status === ITEM_STATUS.PENDING || item.status === ITEM_STATUS.RUNNING).length,
    in_review: state.items.filter((item) => item.status === ITEM_STATUS.IN_REVIEW).length,
    changes_requested: state.items.filter((item) => item.status === ITEM_STATUS.CHANGES_REQUESTED).length,
    escalated: state.items.filter((item) => item.status === ITEM_STATUS.ESCALATED).length,
  }
  const members = (input.members ?? []).map((member) => ({ name: member.name, role: member.role, status: member.status, context: member.context }))
  return {
    workflow_version: state.workflowVersion,
    run_id: state.runId,
    preset: state.preset ?? null,
    rev: state.rev,
    phase: state.phase,
    objective: state.objective.length > 400 ? `${state.objective.slice(0, 400)}…` : state.objective,
    acceptance_criteria: state.acceptanceCriteria,
    constraints: state.constraints,
    artifacts: input.artifacts,
    settings: input.settings,
    me: { name: me.name, role: input.role },
    counts,
    items,
    escalations: state.escalations.map((escalation) => ({
      id: escalation.id,
      kind: escalation.kind,
      subject: escalation.subject,
      blocking: escalation.blocking,
      item_id: escalation.itemId,
      resolved: escalation.resolved,
      resolution: escalation.resolution,
      created_by: escalation.createdBy,
    })),
    git: state.git ?? null,
    usage: state.usage ?? null,
    ...(state.externalReview ? { external_review: state.externalReview } : {}),
    team: members,
    collaboration: (() => {
      const summary = collaborationSummary(state, { me: me.name, role: input.role, members: input.members ?? [] })
      return {
        open_queue: summary.open_queue,
        review_invites: summary.review_invites,
        handoffs_to_me: summary.handoffs_to_me,
        proposals_awaiting_vote: summary.proposals_awaiting_vote,
        questions_to_me: summary.questions_to_me,
        proposals_open: state.proposals.filter((proposal) => proposal.status === 'open').map((proposal) => ({ id: proposal.id, kind: proposal.kind, item_id: proposal.itemId, by: proposal.by })),
        channel_tail: state.channel.slice(-10).map((message) => ({ id: message.id, at: message.at, from: message.from, to: message.to, kind: message.kind, text: message.text.slice(0, 300), item_id: message.refs?.itemId ?? null })),
      }
    })(),
    next_actions: nextActions(state, { ...input, me: me.name }),
  }
}

/** Bound one string for a model-facing record. */
function clipText(value, max) {
  if (value === null || value === undefined) return null
  const text = String(value)
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** @returns a bounded copy of one work report (shape preserved). */
export function trimReport(report) {
  if (report === null || report === undefined || typeof report !== 'object') return report ?? null
  return {
    ...report,
    summary: clipText(report.summary, 1200),
    evidence: Array.isArray(report.evidence) ? report.evidence.slice(0, 8).map((entry) => clipText(entry, 400)) : [],
    openQuestions: Array.isArray(report.openQuestions) ? report.openQuestions.slice(0, 5).map((entry) => clipText(entry, 300)) : [],
    risks: Array.isArray(report.risks) ? report.risks.slice(0, 5).map((entry) => clipText(entry, 300)) : [],
    deviation: clipText(report.deviation, 800),
    commands: Array.isArray(report.commands)
      ? report.commands.map((command) => ({ ...command, command: clipText(command.command, 300), note: clipText(command.note, 200) }))
      : [],
  }
}

/** @returns bounded review records (all rounds kept, long prose clipped). */
export function trimReviews(reviews) {
  if (!Array.isArray(reviews)) return []
  return reviews.map((review) => ({
    ...review,
    summary: clipText(review.summary, 800),
    findings: Array.isArray(review.findings)
      ? review.findings.map((finding) => ({ ...finding, claim: clipText(finding.claim, 400), suggestion: clipText(finding.suggestion, 300) }))
      : [],
    evidenceChecked: Array.isArray(review.evidenceChecked) ? review.evidenceChecked.slice(0, 6).map((entry) => clipText(entry, 300)) : [],
  }))
}

/**
 * Compact status projection (`view: "brief"`).
 *
 * Keeps the fields a member needs to act on its next step — ids, status,
 * reviewer/round counters, pending findings, scope and next_actions — and
 * drops mission prose, settings, full reports and the channel backlog. The
 * mission block is returned only on the first read (no/since_rev=0), and a
 * repeated read with the same revision collapses to a ~50-byte `unchanged`
 * answer before this function is even called.
 */
export function buildBriefStatus(state, input, options = {}) {
  settleExpiredProposals(state, { now: input.now, settings: input.settings, members: input.members })
  const me = input.me
  const sinceRev = Number.isInteger(options.sinceRev) ? options.sinceRev : null
  const firstRead = sinceRev === null || sinceRev <= 0
  const items = state.items.map((item) => {
    const pending = pendingReview(item)
    const latest = item.reviews.filter((review) => review.status !== 'pending').at(-1) ?? null
    const openFindings = unresolvedFindings(item)
    return {
      id: item.id,
      subject: item.subject,
      owner: item.owner,
      role: item.role,
      status: item.status,
      task_id: item.taskId,
      reviewers: item.reviewers,
      write_scopes: item.writeScopes,
      blocked_by: item.blockedBy,
      reported: item.report !== null,
      reassignment: item.assignment ?? 'lead',
      rework_rounds: reworkRounds(item),
      submitted_rounds: submittedRounds(item),
      max_rounds: input.settings.maxReviewRounds,
      pending_reviewer: pending?.reviewer ?? item.pendingReviewer ?? null,
      verdicts: item.reviews
        .filter((review) => review.status === 'submitted')
        .map((review) => ({ reviewer: review.reviewer, verdict: review.verdict, round: review.round })),
      latest_review_summary: clipText(latest?.summary ?? null, 240),
      open_findings: openFindings.length,
      // Rework needs the exact findings; only include them when they matter.
      findings:
        item.status === ITEM_STATUS.CHANGES_REQUESTED || item.status === ITEM_STATUS.ESCALATED
          ? openFindings.slice(0, 6).map(({ finding }) => ({
              id: finding.id,
              severity: finding.severity,
              file: finding.file ?? null,
              line: finding.line ?? null,
              claim: clipText(finding.claim, 300),
            }))
          : undefined,
      report_summary: item.report === null ? null : clipText(item.report.summary, 320),
      plan_status: item.plan === null || item.plan === undefined ? null : item.plan.status,
      git_worktree: item.git?.worktreePath ?? null,
    }
  })
  const counts = {
    total: state.items.length,
    approved: state.items.filter((item) => item.status === ITEM_STATUS.APPROVED).length,
    pending: state.items.filter((item) => item.status === ITEM_STATUS.PENDING || item.status === ITEM_STATUS.RUNNING).length,
    in_review: state.items.filter((item) => item.status === ITEM_STATUS.IN_REVIEW).length,
    changes_requested: state.items.filter((item) => item.status === ITEM_STATUS.CHANGES_REQUESTED).length,
    escalated: state.items.filter((item) => item.status === ITEM_STATUS.ESCALATED).length,
  }
  const summary = collaborationSummary(state, { me: me.name, role: input.role, members: input.members ?? [] })
  const usage = state.usage ?? null
  return {
    workflow_version: state.workflowVersion,
    run_id: state.runId,
    preset: state.preset ?? null,
    rev: state.rev,
    phase: state.phase,
    ...(firstRead
      ? { objective: state.objective, acceptance_criteria: state.acceptanceCriteria, constraints: state.constraints }
      : {}),
    me: { name: me.name, role: input.role },
    counts,
    items,
    escalations: state.escalations.slice(-8).map((escalation) => ({
      id: escalation.id,
      kind: escalation.kind,
      subject: clipText(escalation.subject, 160),
      blocking: escalation.blocking,
      item_id: escalation.itemId,
      resolved: escalation.resolved,
    })),
    ...(usage === null || usage === undefined
      ? {}
      : { usage_totals: usage.totals ?? null }),
    ...(state.externalReview
      ? {
          external_review: {
            status: state.externalReview.status,
            scope: state.externalReview.scope,
            wave: state.externalReview.wave,
            item_ids: state.externalReview.itemIds,
            checkpoint_key: state.externalReview.checkpointKey,
          },
        }
      : {}),
    collaboration: {
      open_queue: summary.open_queue,
      review_invites: summary.review_invites,
      handoffs_to_me: summary.handoffs_to_me,
      proposals_awaiting_vote: summary.proposals_awaiting_vote,
      questions_to_me: summary.questions_to_me,
      channel_tail: state.channel.slice(-3).map((message) => ({
        id: message.id,
        from: message.from,
        to: message.to,
        kind: message.kind,
        text: clipText(message.text, 160),
        item_id: message.refs?.itemId ?? null,
      })),
    },
    next_actions: nextActions(state, { ...input, me: me.name }),
  }
}
