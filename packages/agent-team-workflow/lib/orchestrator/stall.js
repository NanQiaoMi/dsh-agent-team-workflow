/**
 * Graduated stall handling for one reconcile pass (extracted from
 * `lib/orchestrator.js`, v2.6 PR-9A).
 *
 * A member that was woken for a revision but never reported progress gets up to
 * `maxStallNudges` messages, then the Lead is asked to arbitrate. Bookkeeping
 * lives in `notifications.js`; this module only decides and sends.
 */

import { appendEvent } from '../workflow.js'
import { stallNudgeMessage } from '../protocol.js'

/**
 * Record an audit event and keep the pass's revision bookkeeping in sync, so a
 * nudged member is not woken again for the pre-event revision.
 * @param options.store - state store (`mutateState`, `readState`).
 * @param options.root - team root agent.
 * @param options.teamId - id used to scope the sent-for-revision map.
 * @param options.sentForRev - shared notice map.
 * @param options.stallTracker - shared stall map.
 * @param options.lastRevByTeam - last state revision per team.
 * @param options.getStateRev - reads the pass's current revision.
 * @param options.setStateRev - writes the pass's current revision.
 * @returns `async (event) => void`; best effort, never throws.
 */
export function createStallEventRecorder({ store, root, teamId, sentForRev, stallTracker, lastRevByTeam, getStateRev, setStateRev }) {
  return async function recordStallEvent(event) {
    const prevRev = getStateRev()
    try {
      const updated = await store.mutateState(root, (s) => {
        appendEvent(s, event)
        return s
      })
      const nextRev = updated?.rev
      if (Number.isInteger(nextRev) && nextRev !== prevRev) {
        for (const [k, v] of sentForRev.entries()) {
          if (k.startsWith(`${teamId}:`) && v === prevRev) {
            sentForRev.set(k, nextRev)
          }
        }
        for (const entry of stallTracker.values()) {
          if (entry.teamId === teamId && entry.rev === prevRev) {
            entry.rev = nextRev
          }
        }
        setStateRev(nextRev)
        lastRevByTeam.set(teamId, nextRev)
      }
    } catch {
      /* best effort audit event */
    }
  }
}

/**
 * Build the per-pass stall handler that nudges then escalates to the Lead.
 * @param options.teamId - current team id.
 * @param options.settings - resolved plugin settings (fallbacks).
 * @param options.now - clock.
 * @param options.members - live member list for the run.
 * @param options.actionsTaken - the pass's action list, appended to.
 * @param options.stallTracker - shared stall map.
 * @param options.cooldowns - shared cooldown map.
 * @param options.sendNotice - `(root, target, message) => Promise<boolean>`.
 * @param options.recordEvent - audit recorder from `createStallEventRecorder`.
 * @param options.getRunSettings - reads the current run's settings object.
 */
export function createStallController({ root, teamId, settings, now, members, actionsTaken, stallTracker, cooldowns, sendNotice, recordEvent, getRunSettings }) {
  return async function maybeHandleStall({ action, targetName, item, role, expectedTool, requiredFields }) {
    const runSettings = getRunSettings() ?? {}
    const maxNudges = runSettings.maxStallNudges ?? settings.maxStallNudges ?? 2
    if (maxNudges <= 0) return false
    const delaySeconds = runSettings.stallNudgeDelaySeconds ?? settings.stallNudgeDelaySeconds ?? 45
    const delayMs = delaySeconds * 1000
    const key = `${teamId}:${action}:${targetName}:${item.id}`
    const entry = stallTracker.get(key)
    if (!entry || entry.escalated) return false
    const checkNow = now()
    if (checkNow - entry.lastSentAt < delayMs) return false

    if (entry.nudgesSent < maxNudges) {
      const attempt = entry.nudgesSent + 1
      const msg = stallNudgeMessage({
        item,
        role,
        expectedTool,
        requiredFields,
        attempt,
        maxAttempts: maxNudges,
      })
      const ok = await sendNotice(root, targetName, msg)
      if (!ok) return false
      entry.nudgesSent = attempt
      entry.lastSentAt = checkNow
      entry.sawRunning = false
      cooldowns.set(key, checkNow)
      await recordEvent({
        at: new Date(checkNow).toISOString(),
        type: 'member/stall-nudge',
        actor: 'orchestrator',
        detail: `${targetName} on ${item.id} (${role}, nudge ${attempt}/${maxNudges})`,
      })
      actionsTaken.push({ type: 'stall-nudge', target: targetName, itemId: item.id, attempt, maxAttempts: maxNudges })
      return true
    }

    const leadMember = members.find((m) => m.role === 'lead') ?? { name: 'lead' }
    const stalledSeconds = Math.max(0, Math.round((checkNow - entry.firstWokenAt) / 1000))
    const msg = `[LEAD_ARBITRATION_REQUIRED] Member "${targetName}" appears stalled on ${item.id} "${item.subject}" (${role}) after ${entry.nudgesSent} automatic nudge(s) (${stalledSeconds}s without workflow progress).\nAction: inspect with team_flow_status { item_id: "${item.id}" } and intervene via team_flow_repair { action: "reopen" | "reassign", item_id: "${item.id}", reason: "member stalled without tool progress" }.`
    const ok = await sendNotice(root, leadMember.name, msg)
    if (!ok) return false
    entry.escalated = true
    entry.lastSentAt = checkNow
    await recordEvent({
      at: new Date(checkNow).toISOString(),
      type: 'member/stall-escalated',
      actor: 'orchestrator',
      detail: `${targetName} on ${item.id} (${role}, after ${entry.nudgesSent} nudges)`,
    })
    actionsTaken.push({
      type: 'stall-escalated',
      target: leadMember.name,
      stalledMember: targetName,
      itemId: item.id,
      nudges: entry.nudgesSent,
    })
    return true
  }
}
