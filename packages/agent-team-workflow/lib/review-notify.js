/**
 * Post-verdict notifications for `team_flow_review_submit`.
 *
 * Pure decision + message building; the caller supplies the transport so this
 * module stays independent of the tool layer. Three outcomes exist:
 *   - `changes_requested`: the owner must rework, so the wake is always real;
 *   - `approved` with follow-up work: no message here — the orchestrator's
 *     coalesced dispatch is the single wake;
 *   - `approved` with nothing left: no wake at all (the board already says so),
 *     unless `suppressNoOpWakeups` is off or there is no orchestrator to defer to.
 */

import { actionableWorkFor } from './actionable.js'
import { approvedMessage, changesRequestedMessage } from './protocol.js'
import { ITEM_STATUS } from './workflow/constants.js'

/**
 * @returns `{ mode: 'none' | 'send' | 'suppress' | 'defer', followUp }`.
 */
export function approvalWakePlan({ settings, state, owner, itemId }) {
  if (settings?.autoNotify !== true) return { mode: 'none', followUp: null }
  const followUp = actionableWorkFor(state, owner, { exceptItemId: itemId })
  const quiet = settings.suppressNoOpWakeups !== false
  const orchestratorDispatches = settings.autoOrchestrate !== false
  // Reversible: with suppression off, or with no orchestrator to hand the
  // follow-up wake to, the approval line remains the single wake.
  if (!quiet || !orchestratorDispatches) return { mode: 'send', followUp }
  return followUp.total === 0 ? { mode: 'suppress', followUp } : { mode: 'defer', followUp }
}

/**
 * Notify the item owner (and the Lead where the flow requires it) after one
 * review verdict. Mutates `notified` / `wakeSuppressed` / `syncWarnings`.
 *
 * @param options.send - `(target, text) => Promise<string|null>` transport.
 */
export async function notifyOwnerAfterVerdict({
  send,
  settings,
  state,
  item,
  review,
  teamKey,
  notified,
  wakeSuppressed,
  syncWarnings,
  orchestrator,
}) {
  if (item.status === ITEM_STATUS.CHANGES_REQUESTED) {
    const failure = settings.autoNotify ? await send(item.owner, changesRequestedMessage(state, item, review)) : null
    if (failure === null && settings.autoNotify) {
      notified.push(item.owner)
      orchestrator?.markNotified?.(teamKey, 'wake-worker', item.owner, item.id, state.rev)
    } else if (failure !== null) syncWarnings.push(failure)
    return
  }
  if (item.status !== ITEM_STATUS.APPROVED) return
  const plan = approvalWakePlan({ settings, state, owner: item.owner, itemId: item.id })
  if (plan.mode === 'send') {
    const failure = await send(item.owner, approvedMessage(state, item, review))
    if (failure === null) notified.push(item.owner)
    else syncWarnings.push(failure)
  } else if (plan.mode === 'suppress') {
    wakeSuppressed.push(item.owner)
  }
}
