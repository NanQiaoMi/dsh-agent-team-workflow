/**
 * Worker dispatch concurrency governor.
 *
 * Caps how many workers are awake on unfinished items in one run. Items over
 * the cap stay READY: the orchestrator skips their dispatch and retries on the
 * next event-driven or watchdog pass. A limit of 0 (the default) preserves the
 * ungated behavior.
 */

import { ITEM_STATUS } from './workflow.js'

/**
 * Collect workers that are already awake and still own an unfinished item.
 * @param options - `{ items, members }`
 * @returns set of active worker names.
 */
export function countActiveWorkers({ items = [], members = [] } = {}) {
  const owners = new Set()
  for (const item of items) {
    if (!item || item.status === ITEM_STATUS.APPROVED) continue
    if (typeof item.owner === 'string' && item.owner.length > 0) owners.add(item.owner)
  }
  const active = new Set()
  for (const member of members) {
    if (!member || member.role === 'lead') continue
    if (member.status !== 'running' && member.status !== 'provisioning') continue
    if (owners.has(member.name)) active.add(member.name)
  }
  return active
}

/**
 * Build one per-pass governor. `acquire` reserves a slot for a worker name and
 * returns false when the cap is already reached; repeated calls for the same
 * worker keep succeeding so its coalesced digest can carry several items.
 * @param options - `{ items, members, maxActiveWorkers, onSuppressed }`
 */
export function createWorkerDispatchGovernor({ items = [], members = [], maxActiveWorkers = 0, onSuppressed = null } = {}) {
  const limit = Number.isInteger(maxActiveWorkers) && maxActiveWorkers > 0 ? maxActiveWorkers : 0
  const active = limit > 0 ? countActiveWorkers({ items, members }) : new Set()
  const noteSuppressed = typeof onSuppressed === 'function' ? onSuppressed : null
  return {
    limit,
    activeCount: () => active.size,
    acquire(name) {
      if (limit === 0) return true
      if (typeof name !== 'string' || name.length === 0) return true
      if (active.has(name)) return true
      if (active.size >= limit) {
        noteSuppressed?.()
        return false
      }
      active.add(name)
      return true
    },
  }
}
