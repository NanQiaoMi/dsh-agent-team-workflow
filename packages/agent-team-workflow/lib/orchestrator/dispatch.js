/**
 * Dispatch helpers for one reconcile pass (extracted from
 * `lib/orchestrator.js`, v2.6 PR-9A): task auto-claim, lazy staffing, the
 * per-pass diff cache and the coalesced per-member dispatch flush.
 */

import { getWorktreeDiffSummary } from '../worktree-manager.js'

/** Upper bound on members one run may auto-staff. */
export const TEAM_MEMBER_LIMIT = 8

/** Claim the backing shared task for an item, best effort. */
export async function autoClaimTask({ ctx, root, item }) {
  if (!item.taskId) return
  try {
    const task = ctx.agentTeams.getTask(root, item.taskId)
    if (task && task.status === 'pending') {
      await ctx.agentTeams.updateTask(root, {
        taskId: item.taskId,
        expectedRevision: task.revision,
        action: 'claim',
      })
    }
  } catch {
    /* auto-claim is best effort */
  }
}

/**
 * Build the lazy-staffing helper for a pass. Spawns a missing worker/reviewer
 * when lazy staffing is on, respecting throttles and the member limit.
 */
export function createLazySpawner({
  ctx,
  settings,
  root,
  teamId,
  members,
  memberMap,
  workerGovernor,
  actionsTaken,
  isThrottled,
  alreadySentForRev,
  markNotified,
  getStateRev,
  itemProgressFingerprint,
  lazyEnabled,
  force,
}) {
  return async function tryLazySpawn({ name, kind, item, description, promptText, context = 'fresh', role = '' }) {
    if (!lazyEnabled || typeof ctx.agentTeams?.spawnTeammate !== 'function') return false
    if (members.length >= TEAM_MEMBER_LIMIT || memberMap.has(name)) return false
    const stateRev = getStateRev()
    if (!force && (isThrottled(teamId, kind, name, item.id) || alreadySentForRev(teamId, kind, name, item.id, stateRev))) {
      return false
    }
    if (kind === 'lazy-spawn-worker' && !workerGovernor.acquire(name)) return false
    const configuredProvider = typeof role === 'string' && role.length > 0 ? settings.roles?.[role]?.provider : undefined
    const resolvedContext = context === 'fork' ? 'fork' : 'fresh'
    const provider = typeof configuredProvider === 'string' && configuredProvider.length > 0
      ? configuredProvider
      : resolvedContext === 'fork'
        ? (settings.forkProvider ?? 'fork')
        : (settings.freshProvider ?? 'spawn')
    try {
      await ctx.agentTeams.spawnTeammate(root, {
        name,
        description: String(description ?? `${kind} for ${item.id}`).slice(0, 200),
        prompt: [{ type: 'text', text: String(promptText ?? '') }],
        context: resolvedContext,
        provider,
        signal: AbortSignal.timeout(15_000),
      })
      const spawnedMember = { name, role: 'teammate', status: 'provisioning' }
      members.push(spawnedMember)
      memberMap.set(name, spawnedMember)
      markNotified(teamId, kind, name, item.id, stateRev, itemProgressFingerprint(item))
      const wakeAction = kind === 'lazy-spawn-reviewer' ? 'wake-reviewer' : 'wake-worker'
      markNotified(teamId, wakeAction, name, item.id, stateRev, itemProgressFingerprint(item))
      actionsTaken.push({ type: kind, target: name, itemId: item.id })
      return true
    } catch (err) {
      ctx.logger?.warn?.(`[orchestrator] failed to lazy-spawn "${name}" for ${item.id}: ${err?.message ?? err}`)
      return false
    }
  }
}

/**
 * Multiple reviewers in one pass ask for the same diff; compute it once.
 * @returns `(item, sinceSha?) => Promise<string|null>` cached for the pass.
 */
export function createPassDiffCache({ store, settings, root, getState }) {
  const cache = new Map()
  return async function computeDiffForItem(item, sinceSha = null) {
    const cacheKey = `${item.id}:${sinceSha ?? ''}`
    if (cache.has(cacheKey)) return cache.get(cacheKey)
    const cwd = store.workingDir(root)
    const rawDiff = await getWorktreeDiffSummary({
      cwd,
      state: getState(),
      item,
      maxLines: settings.reviewDiffLines,
      sinceSha,
    }).catch(() => null)
    let result = null
    if (rawDiff !== null) {
      result = settings.reviewDiffBytes > 0 && rawDiff.length > settings.reviewDiffBytes
        ? `${rawDiff.slice(0, settings.reviewDiffBytes)}\n… (diff truncated to ${settings.reviewDiffBytes} bytes)`
        : rawDiff
    }
    cache.set(cacheKey, result)
    return result
  }
}

/**
 * Flush coalesced per-member dispatches (1 message per member) in parallel.
 */
export async function flushDispatches({ queuedDispatches, runId, teamId, stateRev, sendNotice, markNotified, actionsTaken }) {
  await Promise.allSettled([...queuedDispatches.entries()].map(async ([targetName, entries]) => {
    if (entries.length === 1) {
      const entry = entries[0]
      const ok = await sendNotice(targetName, entry.message)
      if (ok) {
        markNotified(teamId, entry.kind, targetName, entry.itemId, stateRev, entry.progress ?? null)
        actionsTaken.push(entry.actionRecord)
      }
    } else if (entries.length > 1) {
      const header = `[AUTO_DISPATCH] Multiple assignments ready (${entries.length} items) in run ${runId}:`
      const body = entries.map((entry, idx) => `### ${idx + 1}. ${entry.shortLine}\n${entry.detailSnippet}`).join('\n\n')
      const footer = 'Do NOT call team_flow_status. Work on each item above directly and submit via team_flow_report / team_flow_review_respond / team_flow_review_submit.'
      const digestMsg = `${header}\n\n${body}\n\n${footer}`
      const ok = await sendNotice(targetName, digestMsg)
      if (ok) {
        for (const entry of entries) {
          markNotified(teamId, entry.kind, targetName, entry.itemId, stateRev, entry.progress ?? null)
          actionsTaken.push(entry.actionRecord)
        }
      }
    }
  }))
}
