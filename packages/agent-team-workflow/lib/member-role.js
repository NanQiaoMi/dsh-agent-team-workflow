/**
 * Single source of truth for a Team member's effective workflow role (P1).
 *
 * The subagent runtime has no role concept: every non-root member arrives as
 * the generic `teammate` (ADR-023). Before this module each consumer filled
 * the gap differently — the prompt policy and tool matrix fell back to
 * `teammate` (which selects the generic Lead-oriented protocol), while the
 * thinking router fell back to `implementer` — so the same reviewer could be
 * prompted as a generic member and routed as an implementer.
 *
 * Leaf module: no imports, pure functions only.
 */

const GENERIC_ROLE = 'teammate'

function nameOf(entry) {
  if (typeof entry === 'string') return entry
  if (entry !== null && typeof entry === 'object' && typeof entry.name === 'string') return entry.name
  return null
}

function isReviewerOf(item, memberName) {
  if (Array.isArray(item?.reviewers) && item.reviewers.some((entry) => nameOf(entry) === memberName)) return true
  if (item?.pendingReviewer === memberName) return true
  if (Array.isArray(item?.pendingReviewers) && item.pendingReviewers.some((entry) => nameOf(entry) === memberName)) return true
  if (Array.isArray(item?.reviewRequests) && item.reviewRequests.some((req) => req?.status === 'open' && req?.reviewer === memberName)) return true
  return false
}

/**
 * Resolve the role used for protocol text, the tool matrix, role config
 * lookup and thinking routing.
 *
 * Order: Lead → explicit `roleAssignments` → role of owned items (a single
 * distinct role, else `implementer`) → `reviewer` when listed as a reviewer on
 * any item → a specific runtime role → `fallback`.
 *
 * @param {object|null} membership - Team identity `{ name, role }`.
 * @param {object|null} state - run state (may be null before planning).
 * @param {object} [options]
 * @param {string} [options.fallback] - role when nothing on the board names one; defaults to `teammate`.
 * @returns {string}
 */
export function resolveMemberRole(membership, state = null, { fallback = GENERIC_ROLE } = {}) {
  const runtimeRole = typeof membership?.role === 'string' ? membership.role : ''
  if (runtimeRole === 'lead') return 'lead'
  const name = typeof membership?.name === 'string' ? membership.name : ''

  const assigned = name.length > 0 ? state?.roleAssignments?.[name] : undefined
  if (typeof assigned === 'string' && assigned.length > 0) return assigned

  const items = Array.isArray(state?.items) ? state.items : []
  if (name.length > 0 && items.length > 0) {
    const ownedRoles = new Set(
      items
        .filter((item) => item?.owner === name)
        .map((item) => (typeof item.role === 'string' && item.role.length > 0 ? item.role : 'implementer')),
    )
    if (ownedRoles.size === 1) return [...ownedRoles][0]
    if (ownedRoles.size > 1) return 'implementer'
    if (items.some((item) => isReviewerOf(item, name))) return 'reviewer'
  }

  if (runtimeRole.length > 0 && runtimeRole !== GENERIC_ROLE) return runtimeRole
  return fallback
}
