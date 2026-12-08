/**
 * Peer-collaboration summary and role-aware next-action steering.
 */

import {
  ensureCollaboration,
  EXTERNAL_REVIEW_STATUS,
  isLeadQuiescent,
  ITEM_STATUS,
  partitionPendingReviewers,
  planPending,
  RUN_PHASE,
} from './constants.js'
import { pendingReview, pendingReviewFor } from './review.js'
import { affectedMembersFor, settleExpiredProposals } from './collaboration.js'

/**
 * Summarize the peer-collaboration state for status and next actions.
 * @param state - run state.
 * @param input - `{ me, role, members }`.
 * @returns open queue, invitations, ballots and unanswered questions.
 */
export function collaborationSummary(state, input) {
  ensureCollaboration(state)
  const me = typeof input.me === 'string' ? input.me : (input.me?.name ?? '')
  const isLead = input.role === 'lead'
  const members = input.members ?? []
  const open_queue = state.items.filter((item) => item.assignment === 'open' && item.report === null && (typeof item.owner !== 'string' || item.owner.length === 0)).map((item) => item.id)
  const review_invites = []
  const handoffs_to_me = []
  const questions_to_me = []
  for (const item of state.items) {
    const hasPendingReview = pendingReview(item) !== null
    for (const request of item.reviewRequests) {
      if (hasPendingReview) break
      if (request.status !== 'open') continue
      if (request.by === me) continue
      if (request.reviewer !== null && request.reviewer !== me) continue
      if (!isLead && item.owner === me) continue
      review_invites.push({ itemId: item.id, reviewer: request.reviewer, by: request.by })
    }
    for (const handoff of item.handoffs) {
      if (handoff.status === 'offered' && handoff.to === me) handoffs_to_me.push({ itemId: item.id, by: handoff.by, reason: handoff.reason })
    }
  }
  const proposals_awaiting_vote = []
  for (const proposal of state.proposals) {
    if (proposal.status !== 'open') continue
    if (proposal.votes.some((vote) => vote.by === me)) continue
    const affected = affectedMembersFor(proposal, state, members)
    if (affected.includes(me)) proposals_awaiting_vote.push({ id: proposal.id, kind: proposal.kind, itemId: proposal.itemId, by: proposal.by })
  }
  for (const message of state.channel) {
    if (message.kind !== 'question') continue
    if (message.from === me) continue
    if (message.to !== 'team' && message.to !== me) continue
    const answered = state.channel.some((candidate) => candidate.replyTo === message.id && candidate.from === me)
    if (answered) continue
    questions_to_me.push({ id: message.id, from: message.from, text: message.text, itemId: message.refs?.itemId ?? null })
  }
  return {
    open_queue,
    review_invites,
    handoffs_to_me,
    proposals_awaiting_vote,
    questions_to_me: questions_to_me.slice(-5),
  }
}

/**
 * Role-aware next actions for one member. This is the workflow engine's
 * steering surface: `team_flow_status` returns it so no member has to infer
 * the protocol from prose.
 * @param state - run state.
 * @param input - `{ me, role, settings, members }`.
 * @returns ordered action strings.
 */
export function nextActions(state, input) {
  settleExpiredProposals(state, { now: input.now, settings: input.settings, members: input.members })
  const actions = []
  const me = typeof input.me === 'string' ? input.me : (input.me?.name ?? '')
  if (state.externalReview?.status === EXTERNAL_REVIEW_STATUS.AWAITING) {
    const ext = state.externalReview
    actions.push(`External review checkpoint awaiting (${ext.scope} wave=${ext.wave}, items=${(ext.itemIds ?? []).join(', ')}); pause further wave dispatch and wait for external approve/reject via team_flow_gate { external_review: ... } or external-review CLI.`)
  }
  const isLead = input.role === 'lead'
  const openBlocking = state.escalations.filter((escalation) => escalation.blocking && !escalation.resolved)

  if (state.phase === RUN_PHASE.FINALIZED) {
    return [`Run ${state.runId} is finalized; the report is at ${state.artifacts?.reportPath ?? 'the artifact directory'}.`]
  }

  const approved = state.items.filter((item) => item.status === ITEM_STATUS.APPROVED).length
  const allApproved = approved === state.items.length

  const collaboration = collaborationSummary(state, { me, role: input.role, members: input.members ?? [] })

  if (isLead) {
    const quiet = isLeadQuiescent(input.settings ?? state.settings)
    for (const escalation of openBlocking) actions.push(`Resolve escalation ${escalation.id} ("${escalation.subject}") with team_flow_escalate {escalation_id:"${escalation.id}", resolution:"..."}.`)
    const needsOwner = state.items.filter((item) => item.status === ITEM_STATUS.PENDING || item.status === ITEM_STATUS.RUNNING)
    if (needsOwner.length > 0 && !quiet) {
      const names = [...new Set(needsOwner.map((item) => item.owner))]
      actions.push(`Ensure these owners are spawned and running: ${names.join(', ')}. Use the spawn prompts returned by team_flow_plan; message an inactive owner with send_message to resume it.`)
    }
    const escalated = state.items.filter((item) => item.status === ITEM_STATUS.ESCALATED)
    for (const item of escalated) {
      actions.push(`Arbitrate ${item.id}: read the review history with team_flow_status {item_id:"${item.id}"}, then either team_flow_repair {action:"reopen", item_id:"${item.id}", reason:"..."} to require rework, or record a gate override with a reason.`)
    }
    // Lazy staffing: reviewers absent from the roster are about to be spawned, so steer away from reset_review (ADR-047).
    const { stuck: stuckReviews, hint: lazyReviewers } = partitionPendingReviewers(state.items, input.members, input.settings ?? state.settings)
    if (lazyReviewers !== null) actions.push(lazyReviewers)
    if (stuckReviews.length > 0) {
      actions.push(`If a pending review stays stuck because its reviewer is inactive or was never spawned, use team_flow_repair {action:"reset_review", item_id:"<id>", reviewer:"<member>"} (or reassign the item) instead of waiting forever.`)
    }
    if (collaboration.open_queue.length > 0) {
      actions.push(`Open queue: ${collaboration.open_queue.join(', ')}. Let peers claim them (they run team_flow_work {action:"claim"}); spawn or wake the workers if nobody is active, instead of assigning by hand.`)
    }
    const waitingReviewers = state.items.filter((item) => item.needsReview !== false && item.reviewers.length === 0 && item.report !== null)
    if (waitingReviewers.length > 0) {
      actions.push(`These reported items still need a peer reviewer: ${waitingReviewers.map((item) => item.id).join(', ')}. Their owners should invite one; if they are inactive, ask a peer to team_flow_work {action:"take_review"}.`)
    }
    const pendingPlans = state.items.filter((item) => item.plan !== null && item.plan.status === 'pending')
    if (pendingPlans.length > 0) {
      actions.push(`Plans awaiting approval: ${pendingPlans.map((item) => item.id).join(', ')}. Approve with team_flow_plan_approval {action:"approve", item_id:"<id>"} or reject with a reason.`)
    }
    const openProposalList = state.proposals.filter((proposal) => proposal.status === 'open')
    if (openProposalList.length > 0) {
      actions.push(`Open proposals: ${openProposalList.map((proposal) => `${proposal.id}(${proposal.kind})`).join(', ')}. Let affected peers vote with team_flow_decide {action:"vote"}; arbitrate only ties or deadlocks.`)
    }
    const autoFinalize = (input.settings ?? state.settings)?.autoFinalize === true
    if (allApproved && openBlocking.length === 0) {
      actions.push(quiet && autoFinalize
        ? 'All items are approved; auto-finalize runs the gates and writes the report. End your turn.'
        : 'All items are approved: run team_flow_gate {finalize:true} to evaluate the gates, write the report, and converge the run.')
    } else if (!allApproved) {
      // Quiet Lead: the orchestrator dispatches, wakes and nudges members and
      // messages the Lead only when a decision is needed, so polling just
      // re-reads an unchanged board at full prompt cost.
      actions.push(quiet
        ? `Nothing needs you now (approved ${approved}/${state.items.length}). End your turn; the orchestrator dispatches work and messages you only for escalations, arbitration, gate failures or budget alerts. Do not poll with wait_agent or team_flow_status.`
        : `Wait for reviews using wait_agent, then re-read team_flow_status. Approved ${approved}/${state.items.length}.`)
    }
    return actions
  }

  const owned = state.items.filter((item) => item.owner === me)
  for (const item of owned) {
    if (planPending(state, item)) {
      const plan = item.plan
      if (plan !== null && plan.status === 'pending') {
        actions.push(`${item.id}: your plan is waiting for approval; do not start implementing until it is approved.`)
      } else {
        actions.push(`${item.id} is plan-first: submit a plan with team_flow_plan_approval {action:"submit", item_id:"${item.id}", plan:{steps:[...]}} and wait for approval before doing the work.`)
      }
      continue
    }
    if (item.status === ITEM_STATUS.PENDING || item.status === ITEM_STATUS.RUNNING) {
      actions.push(`Do ${item.id} ("${item.subject}") inside ${item.writeScopes.length > 0 ? item.writeScopes.join(', ') : 'no declared scope'}; then call team_flow_report with files and verification commands.`)
    } else if (item.status === ITEM_STATUS.CHANGES_REQUESTED) {
      actions.push(`Read the findings for ${item.id} in team_flow_status, fix them, then call team_flow_review_respond with one response per finding id.`)
    } else if (item.status === ITEM_STATUS.ESCALATED) {
      actions.push(`${item.id} is waiting on the Lead's arbitration; do not change it unless the Lead messages you.`)
    }
  }
  const assigned = state.items.filter((item) => pendingReviewFor(item, me) !== null)
  for (const item of assigned) {
    const review = pendingReviewFor(item, me)
    actions.push(`Review ${item.id} round ${review.round}: inspect the reported files and evidence, then call team_flow_review_submit with a verdict and evidence-backed findings.`)
  }
  for (const itemId of collaboration.open_queue) {
    const item = state.items.find((candidate) => candidate.id === itemId)
    if (item === undefined) continue
    actions.push(`Open queue item ${item.id} ("${item.subject}"): claim it with team_flow_work {action:"claim", item_id:"${item.id}"} if you can take it, then work inside ${item.writeScopes.length > 0 ? item.writeScopes.join(', ') : 'its declared scope'}.`)
  }
  for (const request of collaboration.review_invites) {
    actions.push(`Peer review invitation for ${request.itemId}${request.reviewer === null ? ' (open to anyone)' : ''}: accept with team_flow_work {action:"take_review", item_id:"${request.itemId}"} to become its reviewer.`)
  }
  for (const handoff of collaboration.handoffs_to_me) {
    actions.push(`${handoff.by} offers you ${handoff.itemId}${handoff.reason ? ` ("${handoff.reason}")` : ''}: accept with team_flow_work {action:"handoff_accept", item_id:"${handoff.itemId}"} or decline with {action:"handoff_decline"}.`)
  }
  for (const proposal of collaboration.proposals_awaiting_vote) {
    actions.push(`Proposal ${proposal.id} (${proposal.kind}${proposal.itemId === null ? '' : ` ${proposal.itemId}`}) needs your vote: team_flow_decide {action:"vote", proposal_id:"${proposal.id}", vote:"yes|no|abstain"}.`)
  }
  for (const question of collaboration.questions_to_me) {
    actions.push(`${question.from} asked you in the channel${question.itemId === null ? '' : ` about ${question.itemId}`}: "${question.text.slice(0, 160)}". Answer with team_flow_talk {target:"${question.from}", kind:"answer", reply_to:"${question.id}", item_id:"${question.itemId ?? ''}"}.`)
  }
  if (actions.length === 0) {
    const waiting = state.items.some((item) => item.reviews.some((review) => review.status === 'pending'))
    actions.push(waiting ? 'No action is assigned to you right now. Read the channel and status after a peer message; the Lead will steer the next round.' : 'No action is assigned to you right now; wait for the Lead or claim an open item.')
  }
  return actions
}
