/**
 * Pre-dispatch guards, wave worktree provisioning, and Lead alert phases for
 * one orchestrator reconcile pass (extracted from `lib/orchestrator.js`,
 * v2.9 Track H2b).
 *
 * Keeps `lib/orchestrator.js` focused on pass composition and lifecycle while
 * preserving exact phase ordering and revision/notification semantics.
 */

import {
  dependenciesAllowStart,
  evaluateExternalCheckpoint,
  isItemBlockedByExternalReview,
  ITEM_STATUS,
  requestExternalCheckpoint,
} from '../workflow.js'
import { provisionWorktrees } from '../worktree-manager.js'
import { worktreeConflictMessage } from '../worktree-gc.js'

const TOKEN_KEYS = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
const tokenTotal = (totals) => TOKEN_KEYS.reduce((sum, key) => sum + (Number.isFinite(totals?.[key]) ? totals[key] : 0), 0)

/**
 * Sample live token usage and pause automatic wakes if a per-run or
 * per-member budget is exceeded.
 * @returns a terminal pass result when the budget is exceeded, or `null`.
 */
export async function checkLiveBudgetBreaker({
  root,
  teamId,
  state,
  stateRev,
  settings,
  members,
  readUsage,
  alreadySentForRev,
  markNotified,
  sendNotice,
}) {
  const tokenBudgetPerRun = state?.settings?.tokenBudgetPerRun ?? settings.tokenBudgetPerRun ?? 0
  const tokenBudgetPerMember = state?.settings?.tokenBudgetPerMember ?? settings.tokenBudgetPerMember ?? 0
  const sampledUsage = readUsage(members, state)
  if (sampledUsage === null || !(tokenBudgetPerMember > 0 || tokenBudgetPerRun > 0)) {
    return null
  }
  const violations = []
  if (tokenBudgetPerRun > 0 && tokenTotal(sampledUsage.totals) > tokenBudgetPerRun) {
    violations.push(`run used ${tokenTotal(sampledUsage.totals)} tokens (budget ${tokenBudgetPerRun})`)
  }
  if (tokenBudgetPerMember > 0) {
    for (const [name, totals] of Object.entries(sampledUsage.members)) {
      if (tokenTotal(totals) > tokenBudgetPerMember) {
        violations.push(`member "${name}" used ${tokenTotal(totals)} tokens (budget ${tokenBudgetPerMember})`)
      }
    }
  }
  if (violations.length === 0) return null

  const leadMember = members.find((m) => m.role === 'lead') ?? { name: 'lead' }
  if (!alreadySentForRev(teamId, 'budget-alert', leadMember.name, '', stateRev)) {
    const ok = await sendNotice(root, leadMember.name, `[BUDGET] ${violations.join('; ')}. Automatic wakes are paused at this revision; inspect team_flow_status {view:"full"} and either raise the budget or stop the run.`)
    if (ok) markNotified(teamId, 'budget-alert', leadMember.name, '', stateRev)
  }
  return { actionsTaken: [{ type: 'budget-paused' }], converged: false, budgetExceeded: true }
}

/**
 * Pause before provisioning or dispatching the next wave when a wave-boundary
 * external review checkpoint is required.
 * @returns a terminal pass result when paused, or `null`.
 */
export async function checkWaveExternalCheckpoint({
  store,
  root,
  teamId,
  state,
  stateRev,
  settings,
  members,
  actionsTaken,
  lastRevByTeam,
  alreadySentForRev,
  markNotified,
  sendNotice,
}) {
  const extCheck = evaluateExternalCheckpoint(state, { settings })
  if (!extCheck.required || extCheck.checkpoint?.scope !== 'wave') return null

  let checkpoint = extCheck.checkpoint
  let currentRev = stateRev
  if (!extCheck.awaiting) {
    const updated = await store.mutateState(root, (current) => {
      if (current === null) return current
      checkpoint = requestExternalCheckpoint(current, checkpoint, { actor: 'orchestrator' })
      return current
    })
    if (updated) {
      currentRev = Number.isInteger(updated.rev) ? updated.rev : currentRev
      lastRevByTeam.set(teamId, currentRev)
    }
  }
  const leadMember = members.find((m) => m.role === 'lead') ?? { name: 'lead' }
  if (!alreadySentForRev(teamId, 'external-review-pause', leadMember.name, checkpoint.checkpointKey, currentRev)) {
    const msg = `[EXTERNAL_REVIEW_PAUSED] Wave ${checkpoint.wave} completed (${(checkpoint.itemIds ?? []).join(', ')}). Next-wave dispatch is paused awaiting external review (checkpoint: ${checkpoint.checkpointKey}). Stop dispatching further work and report this pause point so the external reviewer can approve or reject.`
    const ok = await sendNotice(root, leadMember.name, msg)
    if (ok) markNotified(teamId, 'external-review-pause', leadMember.name, checkpoint.checkpointKey, currentRev)
  }
  actionsTaken.push({ type: 'external-review-paused', scope: checkpoint.scope, wave: checkpoint.wave, itemIds: checkpoint.itemIds })
  return { actionsTaken, converged: false, awaitingExternalReview: true }
}

/**
 * Provision every newly unblocked worktree in one batch before dispatch so the
 * whole wave costs one state mutation instead of one per item.
 * @returns `{ state, stateRev }` updated if provisioning succeeded.
 */
export async function provisionUnblockedWorktrees({
  store,
  root,
  teamId,
  state,
  stateRev,
  settings,
  lastRevByTeam,
}) {
  if (
    (state.settings?.autoWakeUnblocked ?? settings.autoWakeUnblocked) === false ||
    !(state.settings?.gitEnabled ?? settings.gitEnabled) ||
    (state.settings?.worktreeIsolation ?? settings.worktreeIsolation ?? 'off') === 'off' ||
    (state.settings?.autoWorktree ?? settings.autoWorktree) === false
  ) {
    return { state, stateRev }
  }
  const needsWorktree = []
  for (const item of state.items) {
    if (item.status !== ITEM_STATUS.PENDING && item.status !== ITEM_STATUS.CHANGES_REQUESTED) continue
    if (isItemBlockedByExternalReview(state, item, { settings: state.settings ?? settings })) continue
    if (typeof item.owner !== 'string' || item.owner.length === 0) continue
    if (item.git?.worktreePath) continue
    if (!dependenciesAllowStart(state, item)) continue
    needsWorktree.push(item.id)
  }
  if (needsWorktree.length === 0) return { state, stateRev }

  const provisioned = await provisionWorktrees({
    cwd: store.workingDir(root),
    state,
    itemIds: needsWorktree,
    agent: root,
    store,
  }).catch(() => null)
  if (provisioned?.ok === true && provisioned.state) {
    const nextState = provisioned.state
    const nextRev = Number.isInteger(nextState.rev) ? nextState.rev : stateRev
    lastRevByTeam.set(teamId, nextRev)
    return { state: nextState, stateRev: nextRev }
  }
  return { state, stateRev }
}

/**
 * Notify Lead about escalated items requiring arbitration (Phase 3) and
 * approved items with worktree auto-merge conflicts (Phase 4).
 */
export async function notifyLeadAlerts({
  root,
  teamId,
  state,
  stateRev,
  options,
  members,
  memberMap,
  actionsTaken,
  isThrottled,
  alreadySentForRev,
  markNotified,
  sendNotice,
}) {
  // 3. Check escalated items and wake Lead for arbitration
  for (const item of state.items) {
    if (item.status === ITEM_STATUS.ESCALATED) {
      const leadMember = members.find((m) => m.role === 'lead') ?? { name: 'lead' }
      if (options.force || (!isThrottled(teamId, 'arbitrate-escalation', leadMember.name, item.id) && !alreadySentForRev(teamId, 'arbitrate-escalation', leadMember.name, item.id, stateRev))) {
        const reviewCount = item.reviews?.length ?? 0
        const reason = item.escalation?.reason ?? 'Maximum rework rounds exceeded or unresolvable blocker'
        const msg = `[LEAD_ARBITRATION_REQUIRED] Task ${item.id} "${item.subject}" is ESCALATED (after ${reviewCount} review rounds).\nReason: ${reason}.\nPlease inspect the item with team_flow_status { item_id: "${item.id}" } and intervene via team_flow_repair or reassign.`
        const ok = await sendNotice(root, leadMember.name, msg)
        if (ok) {
          markNotified(teamId, 'arbitrate-escalation', leadMember.name, item.id, stateRev)
          actionsTaken.push({ type: 'wake-arbitration', target: leadMember.name, itemId: item.id })
        }
      }
    }
  }

  // 4. Check worktree auto-merge conflicts and notify Lead and Worker
  for (const item of state.items) {
    if (item.status !== ITEM_STATUS.APPROVED || !item.git?.worktreeMergeError) continue
    if (!options.force && isThrottled(teamId, 'worktree-conflict', 'lead', item.id)) continue
    const leadMember = members.find((m) => m.role === 'lead') ?? { name: 'lead' }
    const workerName = item.owner ?? 'worker'
    const msg = worktreeConflictMessage(item, state.git?.branch)
    const okLead = await sendNotice(root, leadMember.name, msg)
    if (workerName !== leadMember.name && memberMap.has(workerName)) await sendNotice(root, workerName, msg)
    if (okLead) markNotified(teamId, 'worktree-conflict', 'lead', item.id, stateRev)
    actionsTaken.push({ type: 'notify-worktree-conflict', itemId: item.id, error: item.git.worktreeMergeError })
  }
}
