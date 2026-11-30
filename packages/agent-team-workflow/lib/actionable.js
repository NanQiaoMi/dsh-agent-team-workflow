/**
 * "Does this member still have something to do?" queries.
 *
 * Used to avoid waking an idle member just to announce an approval, and to
 * decide whether a terminal tool may end the caller's turn. Both answers are
 * read-only derivations of the blackboard: no state is created, and a missing
 * or partial state means "unknown", never "has work".
 */

import { ITEM_STATUS } from './workflow/constants.js'
import { pendingReviewFor } from './workflow/review.js'

/** Statuses that still need the owner to act. */
const OWNER_ACTIVE_STATUSES = new Set([
  ITEM_STATUS.PENDING,
  ITEM_STATUS.RUNNING,
  ITEM_STATUS.CHANGES_REQUESTED,
])

/** @returns whether every dependency of one item is approved (or risk-accepted). */
function isUnlocked(state, item) {
  const blockedBy = Array.isArray(item.blockedBy) ? item.blockedBy : []
  if (blockedBy.length === 0) return true
  return blockedBy.every((id) => {
    const dependency = state.items.find((candidate) => candidate.id === id)
    if (dependency === undefined) return false
    // `overrideReason` is absent (not null) on ordinary items: a risk-accepted
    // dependency only counts when a reason was actually recorded.
    return dependency.status === ITEM_STATUS.APPROVED ||
      (dependency.overrideReason !== null && dependency.overrideReason !== undefined)
  })
}

/**
 * List the work one member can act on right now.
 *
 * @param state - run state (may be null while the board is unreadable).
 * @param name - member name.
 * @param options.exceptItemId - ignore this item (the one just approved).
 * @returns `{ owned: string[], pendingReviews: number, total: number }`.
 */
export function actionableWorkFor(state, name, { exceptItemId = null } = {}) {
  const result = { owned: [], pendingReviews: 0, total: 0 }
  if (state === null || typeof state !== 'object' || typeof name !== 'string' || name.length === 0) return result
  const items = Array.isArray(state.items) ? state.items : []
  for (const item of items) {
    if (item === null || typeof item !== 'object' || item.id === exceptItemId) continue
    if (
      item.owner === name &&
      OWNER_ACTIVE_STATUSES.has(item.status) &&
      isUnlocked(state, item)
    ) {
      result.owned.push(item.id)
    }
    if (pendingReviewFor(item, name) !== null) result.pendingReviews += 1
  }
  result.total = result.owned.length + result.pendingReviews
  return result
}

/**
 * End the caller's turn only when the terminal-tool switch is on and the
 * member has nothing else to do. Called at the end of a successful
 * `team_flow_report` / `team_flow_review_submit`; failures throw earlier, so
 * this helper is never reached on an error path.
 * @returns whether `concludeTurn` was invoked.
 */
export function maybeConcludeTurn({ exec, settings, state, name, exceptItemId = null }) {
  if (settings?.autoConcludeTerminalTools !== true) return false
  if (actionableWorkFor(state, name, { exceptItemId }).total > 0) return false
  return concludeTurnIfEnabled(exec, true)
}

/**
 * Call the Host's `exec.concludeTurn()` when it exists, swallowing anything
 * unexpected: an older Host without the method must keep the previous
 * behavior, and a throwing hook must never fail a successful tool call.
 * @returns whether the marker was invoked.
 */
export function concludeTurnIfEnabled(exec, enabled) {
  if (enabled !== true) return false
  try {
    if (typeof exec?.concludeTurn !== 'function') return false
    exec.concludeTurn()
    return true
  } catch {
    return false
  }
}
