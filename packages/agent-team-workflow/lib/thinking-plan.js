/**
 * Pure thinking-plan selection for Agent Teams (v2.6 PR-9A extraction,
 * extended for the DSH 0.2.1-rc.2 model-selection API).
 *
 * Maps workflow semantics (role x stage x item complexity) to a semantic
 * thinking tier and optional role model route. No Host access: the router in
 * `thinking-router.js` turns these plans into `agent.model.select()` calls.
 */

import { ITEM_STATUS, pendingReviewFor, RUN_PHASE } from "./workflow.js"
import { computeBudgetPressure } from "./thinking-effort.js"
import { resolveMemberRole } from "./member-role.js"

export const THINKING_TIERS = Object.freeze(['off', 'low', 'medium', 'high', 'max'])
export const ITEM_COMPLEXITIES = Object.freeze(['trivial', 'normal', 'complex'])
export const THINKING_MODES = Object.freeze(['auto', 'role', 'off'])

const BUDGET_PROTECTED_STAGES = new Set([
  'arbitration',
  'rework',
  'rework-deep',
  're-review-rebuttal',
  'stall-recovery',
  'review-stall-recovery',
  'implement-override',
  'review-override',
])

function hasRecentStallNudge(state, memberName, itemId) {
  if (!state || !Array.isArray(state.events) || !memberName || !itemId) return false
  const exact = `${memberName} on ${itemId}`
  return state.events.some((ev) => {
    if (ev?.type !== 'member/stall-nudge' || typeof ev.detail !== 'string') return false
    return ev.detail === exact || ev.detail.startsWith(`${exact} `) || ev.detail.startsWith(`${exact}(`)
  })
}

function applyBudgetPressure(plan, pressure) {
  if (!pressure?.active || !plan || BUDGET_PROTECTED_STAGES.has(plan.stage)) return plan
  if (plan.tier === 'medium' || plan.tier === 'high' || plan.tier === 'max') {
    return {
      ...plan,
      tier: 'low',
      bias: 'low',
      reason: `${plan.reason}:budget-downgrade`,
      budgetDowngraded: true,
    }
  }
  return plan
}

/**
 * Determine the semantic thinking tier and optional role model route for a
 * Team member given the current workflow run state (and optional live token usage).
 *
 * @param {object} input - `{ membership, state, settings, usage }`
 * @returns {{ tier: string, bias: 'low'|'high', llmProvider?: string, model?: string, maxTokens?: number, role: string, stage: string, itemId: string|null, reason: string, budgetDowngraded?: boolean }}
 */
export function selectThinkingPlan({ membership, state, settings, usage = null }) {
  const basePlan = selectBasePlan({ membership, state, settings })
  if (basePlan.stage === 'off') return basePlan
  return applyBudgetPressure(basePlan, computeBudgetPressure(usage, settings))
}

function selectBasePlan({ membership, state, settings }) {
  const memberName = membership?.name ?? ''
  const items = Array.isArray(state?.items) ? state.items : []
  const activeOwned = items.filter((it) => it.owner === memberName && it.status !== ITEM_STATUS.APPROVED)
  const primaryOwned =
    activeOwned.find((it) => it.status === ITEM_STATUS.CHANGES_REQUESTED) ??
    activeOwned.find((it) => it.status === ITEM_STATUS.RUNNING) ??
    activeOwned[0] ??
    null
  const pendingReviewItem = items.find((it) => pendingReviewFor(it, memberName) !== null) ?? null

  const assignedRole = typeof state?.roleAssignments?.[memberName] === 'string' ? state.roleAssignments[memberName] : ''
  // The active item decides first; otherwise the board-level role (shared with
  // the prompt policy and tool matrix) keeps an idle reviewer a reviewer and a
  // finished owner an implementer instead of the runtime's generic `teammate`.
  const resolvedRole =
    assignedRole ||
    primaryOwned?.role ||
    (pendingReviewItem !== null ? 'reviewer' : '') ||
    resolveMemberRole(membership, state, { fallback: 'implementer' })

  const roleConfig = settings?.roles?.[resolvedRole] ?? {}
  const explicitRoleTier =
    typeof roleConfig.thinking === 'string' && roleConfig.thinking.length > 0 && roleConfig.thinking !== 'inherit'
      ? roleConfig.thinking
      : null

  const modelMeta = {
    llmProvider: roleConfig.llmProvider,
    model: roleConfig.model,
    maxTokens: roleConfig.maxTokens,
  }

  const mode = settings?.thinkingRouting ?? 'auto'
  if (mode === 'off') {
    return {
      tier: 'inherit',
      bias: 'low',
      llmProvider: undefined,
      model: undefined,
      maxTokens: undefined,
      role: resolvedRole,
      stage: 'off',
      itemId: null,
      reason: 'routing-off',
    }
  }

  if (mode === 'role') {
    const tier = roleConfig.thinking ?? 'inherit'
    return {
      tier,
      bias: tier === 'high' || tier === 'max' ? 'high' : 'low',
      ...modelMeta,
      role: resolvedRole,
      stage: 'role',
      itemId: primaryOwned?.id ?? pendingReviewItem?.id ?? null,
      reason: 'role-config',
    }
  }

  // 1. Team Lead routing
  if (membership?.role === 'lead') {
    const hasBlockingEscalation = Array.isArray(state?.escalations) && state.escalations.some((e) => e.blocking && !e.resolved)
    const hasEscalatedItem = items.some((it) => it.status === ITEM_STATUS.ESCALATED)
    const hasMergeConflict = items.some((it) => Boolean(it.git?.worktreeMergeError))
    if (hasBlockingEscalation || hasEscalatedItem || hasMergeConflict) {
      return { tier: 'high', bias: 'high', ...modelMeta, role: resolvedRole, stage: 'arbitration', itemId: null, reason: 'lead-arbitration' }
    }
    if (explicitRoleTier !== null) {
      return {
        tier: explicitRoleTier,
        bias: explicitRoleTier === 'high' || explicitRoleTier === 'max' ? 'high' : 'low',
        ...modelMeta,
        role: resolvedRole,
        stage: 'role-override',
        itemId: null,
        reason: 'role-override',
      }
    }
    if (!state || state.phase === RUN_PHASE.PLANNED) {
      // A committed run with items means planning is done: until the first
      // report moves the phase on, the Lead only staffs and waits.
      const planned = state !== null && state !== undefined && Array.isArray(state.items) && state.items.length > 0
      if (planned && settings?.leadDowngradeAfterPlan !== false) {
        return { tier: 'low', bias: 'low', ...modelMeta, role: resolvedRole, stage: 'coordinate', itemId: null, reason: 'lead-coordinate-after-plan' }
      }
      return { tier: 'high', bias: 'high', ...modelMeta, role: resolvedRole, stage: 'plan', itemId: null, reason: 'lead-plan' }
    }
    if (state.phase === RUN_PHASE.CONVERGED || state.phase === RUN_PHASE.FINALIZED) {
      return { tier: 'low', bias: 'low', ...modelMeta, role: resolvedRole, stage: 'finalize', itemId: null, reason: 'lead-finalize' }
    }
    return { tier: 'low', bias: 'low', ...modelMeta, role: resolvedRole, stage: 'coordinate', itemId: null, reason: 'lead-coordinate' }
  }

  // 2. Active pending review takes precedence when assigned
  if (pendingReviewItem !== null) {
    const itemTier =
      typeof pendingReviewItem.thinkingTier === 'string' && pendingReviewItem.thinkingTier.length > 0 && pendingReviewItem.thinkingTier !== 'inherit'
        ? pendingReviewItem.thinkingTier
        : null
    if (itemTier !== null) {
      return {
        tier: itemTier,
        bias: itemTier === 'high' || itemTier === 'max' ? 'high' : 'low',
        ...modelMeta,
        role: resolvedRole,
        stage: 'review-override',
        itemId: pendingReviewItem.id,
        reason: 'item-override',
      }
    }
    const submitted = Array.isArray(pendingReviewItem.reviews)
      ? pendingReviewItem.reviews.filter((r) => r.status === 'submitted')
      : []
    const hasRebuttal = submitted.length > 0 && submitted.at(-1)?.findings?.some((f) => f.resolution?.state === 'rebut')
    if (hasRebuttal) {
      return {
        tier: 'high',
        bias: 'high',
        ...modelMeta,
        role: resolvedRole,
        stage: 're-review-rebuttal',
        itemId: pendingReviewItem.id,
        reason: 'rebuttal-escalation',
      }
    }
    if (hasRecentStallNudge(state, memberName, pendingReviewItem.id)) {
      return {
        tier: 'high',
        bias: 'high',
        ...modelMeta,
        role: resolvedRole,
        stage: 'review-stall-recovery',
        itemId: pendingReviewItem.id,
        reason: 'stall-recovery-escalate',
      }
    }
    if (submitted.length > 0) {
      if (explicitRoleTier !== null) {
        return {
          tier: explicitRoleTier,
          bias: explicitRoleTier === 'high' || explicitRoleTier === 'max' ? 'high' : 'low',
          ...modelMeta,
          role: resolvedRole,
          stage: 're-review',
          itemId: pendingReviewItem.id,
          reason: 'role-override',
        }
      }
      return {
        tier: 'low',
        bias: 'low',
        ...modelMeta,
        role: resolvedRole,
        stage: 're-review',
        itemId: pendingReviewItem.id,
        reason: 'delta-re-review',
      }
    }
    if (explicitRoleTier !== null) {
      return {
        tier: explicitRoleTier,
        bias: explicitRoleTier === 'high' || explicitRoleTier === 'max' ? 'high' : 'low',
        ...modelMeta,
        role: resolvedRole,
        stage: 'review-role-override',
        itemId: pendingReviewItem.id,
        reason: 'role-override',
      }
    }
    const effectiveDepth = pendingReviewItem.resolvedReview?.depth ?? pendingReviewItem.reviewDepth
    if (effectiveDepth === 'deep' || pendingReviewItem.complexity === 'complex') {
      return {
        tier: 'high',
        bias: 'high',
        ...modelMeta,
        role: resolvedRole,
        stage: 'review-deep',
        itemId: pendingReviewItem.id,
        reason: 'review-deep',
      }
    }
    if (effectiveDepth === 'light' || pendingReviewItem.complexity === 'trivial') {
      return {
        tier: 'low',
        bias: 'low',
        ...modelMeta,
        role: resolvedRole,
        stage: 'review-light',
        itemId: pendingReviewItem.id,
        reason: 'review-light',
      }
    }
    return {
      tier: 'medium',
      bias: 'high',
      ...modelMeta,
      role: resolvedRole,
      stage: 'review-standard',
      itemId: pendingReviewItem.id,
      reason: 'review-standard',
    }
  }

  // 3. Owned active work item
  if (primaryOwned !== null) {
    const itemTier =
      typeof primaryOwned.thinkingTier === 'string' && primaryOwned.thinkingTier.length > 0 && primaryOwned.thinkingTier !== 'inherit'
        ? primaryOwned.thinkingTier
        : null
    if (itemTier !== null) {
      return {
        tier: itemTier,
        bias: itemTier === 'high' || itemTier === 'max' ? 'high' : 'low',
        ...modelMeta,
        role: resolvedRole,
        stage: 'implement-override',
        itemId: primaryOwned.id,
        reason: 'item-override',
      }
    }
    if (primaryOwned.status === ITEM_STATUS.CHANGES_REQUESTED) {
      const submittedReviews = Array.isArray(primaryOwned.reviews)
        ? primaryOwned.reviews.filter((r) => r.status === 'submitted')
        : []
      const hasBlocker = submittedReviews.at(-1)?.findings?.some((f) => f?.severity === 'blocker') === true
      if (submittedReviews.length >= 2 || hasBlocker) {
        return {
          tier: 'max',
          bias: 'high',
          ...modelMeta,
          role: resolvedRole,
          stage: 'rework-deep',
          itemId: primaryOwned.id,
          reason: 'rework-max-escalate',
        }
      }
      return {
        tier: 'high',
        bias: 'high',
        ...modelMeta,
        role: resolvedRole,
        stage: 'rework',
        itemId: primaryOwned.id,
        reason: 'rework-escalate',
      }
    }
    if (hasRecentStallNudge(state, memberName, primaryOwned.id)) {
      return {
        tier: 'high',
        bias: 'high',
        ...modelMeta,
        role: resolvedRole,
        stage: 'stall-recovery',
        itemId: primaryOwned.id,
        reason: 'stall-recovery-escalate',
      }
    }
    if (explicitRoleTier !== null) {
      return {
        tier: explicitRoleTier,
        bias: explicitRoleTier === 'high' || explicitRoleTier === 'max' ? 'high' : 'low',
        ...modelMeta,
        role: resolvedRole,
        stage: 'implement-role-override',
        itemId: primaryOwned.id,
        reason: 'role-override',
      }
    }
    if (primaryOwned.role === 'verifier') {
      return { tier: 'low', bias: 'low', ...modelMeta, role: resolvedRole, stage: 'verify', itemId: primaryOwned.id, reason: 'role-verifier' }
    }
    if (primaryOwned.role === 'architect' || primaryOwned.role === 'researcher') {
      return { tier: 'high', bias: 'high', ...modelMeta, role: resolvedRole, stage: 'design', itemId: primaryOwned.id, reason: `role-${primaryOwned.role}` }
    }
    if (primaryOwned.complexity === 'complex') {
      return { tier: 'high', bias: 'high', ...modelMeta, role: resolvedRole, stage: 'implement-complex', itemId: primaryOwned.id, reason: 'item-complex' }
    }
    if (primaryOwned.complexity === 'trivial') {
      return { tier: 'low', bias: 'low', ...modelMeta, role: resolvedRole, stage: 'implement-trivial', itemId: primaryOwned.id, reason: 'item-trivial' }
    }
    if (settings?.thinkingDefaultBias === 'high') {
      return { tier: 'high', bias: 'high', ...modelMeta, role: resolvedRole, stage: 'implement-normal', itemId: primaryOwned.id, reason: 'default-bias-high' }
    }
    return { tier: 'medium', bias: 'low', ...modelMeta, role: resolvedRole, stage: 'implement-normal', itemId: primaryOwned.id, reason: 'default-normal' }
  }

  // 4. Idle / unassigned fallback by role
  if (explicitRoleTier !== null) {
    return {
      tier: explicitRoleTier,
      bias: explicitRoleTier === 'high' || explicitRoleTier === 'max' ? 'high' : 'low',
      ...modelMeta,
      role: resolvedRole,
      stage: 'idle',
      itemId: null,
      reason: 'role-override',
    }
  }
  if (resolvedRole === 'verifier') {
    return { tier: 'low', bias: 'low', ...modelMeta, role: resolvedRole, stage: 'idle', itemId: null, reason: 'role-verifier' }
  }
  if (resolvedRole === 'reviewer') {
    return { tier: 'medium', bias: 'high', ...modelMeta, role: resolvedRole, stage: 'idle', itemId: null, reason: 'role-reviewer' }
  }
  if (resolvedRole === 'architect' || resolvedRole === 'researcher') {
    return { tier: 'high', bias: 'high', ...modelMeta, role: resolvedRole, stage: 'idle', itemId: null, reason: `role-${resolvedRole}` }
  }
  return { tier: 'low', bias: 'low', ...modelMeta, role: resolvedRole, stage: 'idle', itemId: null, reason: 'idle-default' }
}
