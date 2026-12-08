/**
 * Worker and reviewer dispatch phases for one orchestrator reconcile pass
 * (extracted from `lib/orchestrator.js`, v2.9 Track H2b).
 *
 * Phase 1 scans unblocked items to release early-started workers, lazy-spawn
 * missing owners, enqueue inactive-worker wakes/rework digests, or delegate to
 * stall controllers. Phase 2 does the same for pending reviews.
 */

import {
  dependenciesAllowStart,
  earlyStartDependencies,
  isItemBlockedByExternalReview,
  ITEM_STATUS,
  pendingReview,
  pendingReviews,
} from '../workflow.js'
import { buildWorkspaceQuickMap } from '../workspace-map.js'
import { classifyDiffRisk } from '../review-policy.js'
import {
  renderReviewerBrief,
  renderWorkerBrief,
  reReviewRequestMessage,
  reviewRequestMessageWithHead,
  roleGuidance,
} from '../protocol.js'
import { worktreeHeadReader } from '../worktree-manager.js'
import { itemProgressFingerprint } from './notifications.js'
import { autoClaimTask } from './dispatch.js'

function formatUpstreamHandoffs(state, blockers) {
  return blockers
    .map((bid) => state.items.find((it) => it.id === bid))
    .filter((it) => it && it.handoffPacket)
    .map((it) => {
      const hp = it.handoffPacket
      const parts = [`Item ${it.id}`]
      const cid = hp.contract_id ?? hp.contractId
      if (cid) parts.push(`contract: ${cid}`)
      if (hp.entry) parts.push(`entry: ${hp.entry}`)
      if (Array.isArray(hp.exports) && hp.exports.length > 0) parts.push(`exports: ${hp.exports.join(', ')}`)
      if (hp.notes) parts.push(`notes: ${hp.notes}`)
      return parts.join(' | ')
    })
}

function buildWorkerDispatchContent({ item, isRework, scopes, wt, upstreamHandoffs, earlyNote }) {
  if (isRework) {
    const latestReview = Array.isArray(item.reviews) && item.reviews.length > 0 ? item.reviews.at(-1) : null
    const findings = latestReview?.findings ?? []
    const findingsDigest = findings.length > 0
      ? findings.map((f, i) => `  ${i + 1}. [${f.id ?? `F${i + 1}`}] (${f.severity ?? 'issue'}): ${f.file ? `${f.file}:${f.line ?? ''} ` : ''}${f.claim ?? f.comment ?? ''}`).join('\n')
      : '  (Reviewer requested changes; please inspect review record in status.)'
    return {
      msg: `[AUTO_DISPATCH] Task ${item.id} "${item.subject}" requires rework based on reviewer findings (Round ${latestReview?.round ?? '?'}).${wt}\nReviewer findings:\n${findingsDigest}\n\nDo NOT call team_flow_status (findings are self-contained above). Address these findings inside your worktree, run real tests, and call team_flow_review_respond with one response per finding id (fixed | rebut | accepted_risk) and updated evidence.`,
      shortLine: `[REWORK] ${item.id} "${item.subject}" (Round ${latestReview?.round ?? '?'})${wt}`,
      detailSnippet: findingsDigest.slice(0, 600),
    }
  }
  const dod = Array.isArray(item.definitionOfDone) && item.definitionOfDone.length > 0
    ? ` Definition of done:\n${item.definitionOfDone.map((d) => `  - ${d}`).join('\n')}`
    : ''
  const handoffInfo = upstreamHandoffs.length > 0
    ? `\nUpstream handoffs:\n${upstreamHandoffs.map((h) => `  - ${h}`).join('\n')}`
    : ''
  return {
    msg: `[AUTO_DISPATCH] Task ${item.id} "${item.subject}" is ready and unblocked.${wt} The backing task has been automatically claimed for you. Declared write scopes: ${scopes}.${dod}${handoffInfo}\n\nDo NOT call team_flow_status or claim again. Start work directly inside your worktree, verify with real commands, and call team_flow_report when done.${earlyNote}`,
    shortLine: `[TASK] ${item.id} "${item.subject}" (scope: ${scopes})${wt}`,
    detailSnippet: `${dod.trim()}${handoffInfo}`.slice(0, 600) || `Scope: ${scopes}`,
  }
}

function effectiveRunSettings(state, settings) {
  if (!state?.settings || typeof state.settings !== 'object') return settings
  const merged = { ...settings }
  for (const [key, value] of Object.entries(state.settings)) {
    if (value !== undefined) merged[key] = value
  }
  return merged
}

/**
 * Recover vanished lazy-spawned members (Track S1):
 * - First timeout (`lazySpawnTimeoutSeconds`, 0 disables): clear stale notice
 *   gates and retry the spawn once, recording an audit event.
 * - Second timeout (still absent from `memberMap` after retry): emit one
 *   `[LEAD_ARBITRATION_REQUIRED]` escalation with event `'member/lazy-spawn-timeout'`.
 */
export function createLazySpawnTimeoutController({
  root,
  teamId,
  settings,
  now,
  members,
  actionsTaken,
  lazySpawnTracker,
  stallTracker,
  cooldowns,
  clearNotice,
  markSentForRev,
  sendNotice,
  recordEvent,
  getRunSettings,
  getStateRev,
}) {
  const resolveTimeoutSeconds = () => {
    const runCfg = getRunSettings?.() ?? {}
    const raw = runCfg.lazySpawnTimeoutSeconds ?? settings.lazySpawnTimeoutSeconds ?? 60
    return Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 60
  }

  async function maybeHandleLazySpawnTimeout({ kind, targetName, item, role, retrySpawn }) {
    const timeoutSeconds = resolveTimeoutSeconds()
    if (timeoutSeconds <= 0) return false
    const key = `${teamId}:${kind}:${targetName}:${item.id}`
    const entry = lazySpawnTracker.get(key)
    if (!entry || entry.escalated) return false
    const checkNow = now()
    const elapsedMs = checkNow - entry.lastSpawnedAt
    if (elapsedMs < timeoutSeconds * 1000) return false

    if (entry.retries < 1) {
      clearNotice(teamId, kind, targetName, item.id)
      entry.retries += 1
      entry.lastSpawnedAt = checkNow
      const spawned = await retrySpawn()
      if (!spawned) {
        const rev = getStateRev()
        markSentForRev(teamId, kind, targetName, item.id, rev)
        cooldowns.set(key, checkNow)
      }
      const elapsedSeconds = Math.max(0, Math.round(elapsedMs / 1000))
      await recordEvent({
        at: new Date(checkNow).toISOString(),
        type: 'member/lazy-spawn-retry',
        actor: 'orchestrator',
        detail: `${targetName} on ${item.id} (${role}, absent from roster after ${elapsedSeconds}s; retry ${entry.retries}/1${spawned ? '' : ', spawn failed'})`,
      })
      actionsTaken.push({ type: 'lazy-spawn-retry', target: targetName, itemId: item.id, attempt: entry.retries, spawned })
      return true
    }

    const leadMember = members.find((m) => m.role === 'lead') ?? { name: 'lead' }
    const totalElapsedSeconds = Math.max(0, Math.round((checkNow - entry.firstSpawnedAt) / 1000))
    const msg = `[LEAD_ARBITRATION_REQUIRED] Lazy-spawned member "${targetName}" for ${item.id} "${item.subject}" (${role}) did not join the roster after retry (${totalElapsedSeconds}s elapsed).\nAction: inspect roster capacity and staff "${targetName}" with team_flow_staff or reassign ${item.id} via team_flow_repair { action: "reassign", item_id: "${item.id}", reason: "lazy-spawned member did not join roster" }.`
    const ok = await sendNotice(root, leadMember.name, msg)
    if (!ok) return false
    entry.escalated = true
    entry.lastSpawnedAt = checkNow
    const wakeAction = kind === 'lazy-spawn-reviewer' ? 'wake-reviewer' : 'wake-worker'
    const stallEntry = stallTracker.get(`${teamId}:${wakeAction}:${targetName}:${item.id}`)
    if (stallEntry) stallEntry.escalated = true
    await recordEvent({
      at: new Date(checkNow).toISOString(),
      type: 'member/lazy-spawn-timeout',
      actor: 'orchestrator',
      detail: `${targetName} on ${item.id} (${role}, missing from roster after retry, ${totalElapsedSeconds}s)`,
    })
    actionsTaken.push({
      type: 'lazy-spawn-timeout',
      target: leadMember.name,
      missingMember: targetName,
      itemId: item.id,
      elapsedSeconds: totalElapsedSeconds,
    })
    return true
  }

  maybeHandleLazySpawnTimeout.hasPending = (kind, targetName, itemId) =>
    resolveTimeoutSeconds() > 0 && lazySpawnTracker.has(`${teamId}:${kind}:${targetName}:${itemId}`)

  return maybeHandleLazySpawnTimeout
}

/**
 * Phase 1: check unblocked tasks and wake or lazy-spawn assigned workers.
 */
export async function runWorkerDispatchPhase({
  ctx,
  store,
  root,
  teamId,
  state,
  stateRev,
  settings,
  options,
  memberMap,
  lazyEnabled,
  earlyStarted,
  isThrottled,
  alreadySentForRev,
  tryLazySpawn,
  enqueueDispatch,
  maybeHandleStall,
  maybeHandleActiveStall,
  maybeHandleLazySpawnTimeout = null,
}) {
  const effectiveSettings = effectiveRunSettings(state, settings)
  for (const item of state.items) {
    const blockers = Array.isArray(item.blockedBy) ? item.blockedBy : []
    const isUnblocked = dependenciesAllowStart(state, item)
    const earlyFrom = isUnblocked ? earlyStartDependencies(state, item).map((dependency) => dependency.id) : []
    const earlyKey = `${teamId}:${item.id}`
    const earlyNote = earlyFrom.length > 0
      ? `\n\nEarly start: upstream ${earlyFrom.join(', ')} is still in review (host verify passed)${item.git?.worktreePath ? ' and its branch is merged into your worktree' : ''}. Build on it now; team_flow_report is accepted only after ${earlyFrom.join(', ')} is approved. If you finish first, end your turn: you will be told when to report.`
      : ''

    if ((item.status !== ITEM_STATUS.PENDING && item.status !== ITEM_STATUS.CHANGES_REQUESTED) || !isUnblocked) {
      continue
    }
    if (isItemBlockedByExternalReview(state, item, { settings: effectiveSettings })) continue
    if (!item.owner || typeof item.owner !== 'string' || item.owner.length === 0) continue

    const m = memberMap.get(item.owner)
    // An early-started worker waits for its upstream approval; do not
    // re-wake it on unrelated revisions, and tell it once to report.
    if (earlyFrom.length > 0 && earlyStarted.has(earlyKey) && (m || !lazyEnabled)) continue
    if (earlyFrom.length === 0 && earlyStarted.has(earlyKey) && item.status === ITEM_STATUS.PENDING && item.report === null) {
      if (m && m.status === 'inactive' && !alreadySentForRev(teamId, 'release-worker', item.owner, item.id, stateRev)) {
        enqueueDispatch(item.owner, {
          kind: 'release-worker',
          itemId: item.id,
          progress: itemProgressFingerprint(item),
          message: `[DEPENDENCY_APPROVED] Every dependency of ${item.id} "${item.subject}" is now approved. Finish or re-check your work${item.git?.worktreePath ? ' in your worktree (the host merges the latest run branch before your merge)' : ''} and call team_flow_report now. Do NOT call team_flow_status.`,
          shortLine: `[REPORT] ${item.id} dependencies approved`,
          detailSnippet: `Dependencies approved: ${blockers.join(', ')}`,
          actionRecord: { type: 'release-worker', target: item.owner, itemId: item.id },
        })
      }
      earlyStarted.delete(earlyKey)
      continue
    }

    const scopes = Array.isArray(item.writeScopes) && item.writeScopes.length > 0
      ? item.writeScopes.join(', ')
      : '(entire workspace)'
    const wt = item.git?.worktreePath ? ` Worktree: ${item.git.worktreePath}.` : ''
    const isRework = item.status === ITEM_STATUS.CHANGES_REQUESTED
    const upstreamHandoffs = formatUpstreamHandoffs(state, blockers)

    if (!m && lazyEnabled) {
      const spawnWorker = async () => {
        await autoClaimTask({ ctx, root, item })
        const reviewing = state.items.filter((other) => Array.isArray(other.reviewers) && other.reviewers.includes(item.owner)).map((other) => other.id)
        const role = state.roleAssignments?.[item.owner] ?? (effectiveSettings.roles?.[item.role] === undefined ? '' : item.role)
        const workspaceMap = effectiveSettings.briefContextDigest === false
          ? ''
          : await buildWorkspaceQuickMap({ cwd: store.workingDir(root), item }).catch(() => '')
        const brief = renderWorkerBrief(state, item, reviewing, effectiveSettings.workerContext, { workspaceMap })
        const handoffNote = `${upstreamHandoffs.length > 0 ? `\n\nUpstream handoffs:\n${upstreamHandoffs.map((h) => `  - ${h}`).join('\n')}` : ''}${earlyNote}`
        const spawned = await tryLazySpawn({
          name: item.owner,
          kind: 'lazy-spawn-worker',
          item,
          description: brief.description,
          promptText: `${brief.prompt}${roleGuidance(effectiveSettings, role)}${handoffNote}`,
          context: brief.context,
          role,
        })
        if (spawned && earlyFrom.length > 0) earlyStarted.add(earlyKey)
        return spawned
      }
      const hasPending = maybeHandleLazySpawnTimeout?.hasPending?.('lazy-spawn-worker', item.owner, item.id) === true
      if (options.force || (!hasPending && !isThrottled(teamId, 'lazy-spawn-worker', item.owner, item.id) && !alreadySentForRev(teamId, 'lazy-spawn-worker', item.owner, item.id, stateRev))) {
        await spawnWorker()
      } else if (maybeHandleLazySpawnTimeout) {
        await maybeHandleLazySpawnTimeout({
          kind: 'lazy-spawn-worker',
          targetName: item.owner,
          item,
          role: isRework ? 'worker (rework)' : 'worker',
          retrySpawn: spawnWorker,
        })
      }
      continue
    }

    // If worker is currently inactive, enqueue wakeup!
    if (m && m.status === 'inactive') {
      if (options.force || (!isThrottled(teamId, 'wake-worker', item.owner, item.id) && !alreadySentForRev(teamId, 'wake-worker', item.owner, item.id, stateRev))) {
        await autoClaimTask({ ctx, root, item })
        const { msg, shortLine, detailSnippet } = buildWorkerDispatchContent({
          item,
          isRework,
          scopes,
          wt,
          upstreamHandoffs,
          earlyNote,
        })
        const queued = enqueueDispatch(item.owner, {
          kind: 'wake-worker',
          itemId: item.id,
          progress: itemProgressFingerprint(item),
          message: msg,
          shortLine,
          detailSnippet,
          actionRecord: { type: 'wake-worker', target: item.owner, itemId: item.id, isRework },
        })
        if (queued && earlyFrom.length > 0) earlyStarted.add(earlyKey)
      } else if (alreadySentForRev(teamId, 'wake-worker', item.owner, item.id, stateRev)) {
        await maybeHandleStall({
          action: 'wake-worker',
          targetName: item.owner,
          item,
          role: isRework ? 'worker (rework)' : 'worker',
          expectedTool: isRework ? 'team_flow_review_respond' : 'team_flow_report',
          requiredFields: isRework
            ? ['item_id', 'responses']
            : ['item_id', 'summary', 'files', 'commands', 'evidence'],
        })
      }
    } else if (m && m.status === 'running') {
      await maybeHandleActiveStall({
        action: 'wake-worker',
        targetName: item.owner,
        item,
        role: isRework ? 'worker (rework)' : 'worker',
        expectedTool: isRework ? 'team_flow_review_respond' : 'team_flow_report',
      })
    }
  }
}

/**
 * Phase 2: check pending reviews and wake or lazy-spawn assigned reviewers.
 */
export async function runReviewerDispatchPhase({
  store,
  root,
  teamId,
  state,
  stateRev,
  settings,
  options,
  memberMap,
  lazyEnabled,
  isThrottled,
  alreadySentForRev,
  computeDiffForItem,
  tryLazySpawn,
  enqueueDispatch,
  maybeHandleStall,
  maybeHandleActiveStall,
  maybeHandleLazySpawnTimeout = null,
}) {
  const effectiveSettings = effectiveRunSettings(state, settings)
  for (const item of state.items) {
    if (
      item.status !== ITEM_STATUS.IN_REVIEW &&
      !(item.report &&
        item.status !== ITEM_STATUS.APPROVED &&
        item.status !== ITEM_STATUS.CHANGES_REQUESTED &&
        item.status !== ITEM_STATUS.ESCALATED)
    ) {
      continue
    }
    const pendingList = pendingReviews(item)
    const reviewers = pendingList.length > 0
      ? [...new Set(pendingList.map((r) => r.reviewer).filter(Boolean))]
      : (Array.isArray(item.reviewers) ? item.reviewers : [])
    const submitted = Array.isArray(item.reviews) ? item.reviews.filter((r) => r.status === 'submitted') : []

    for (const rev of reviewers) {
      const revName = typeof rev === 'string' ? rev : rev?.name
      if (!revName) continue
      const m = memberMap.get(revName)
      const prevByMe = submitted.filter((r) => r.reviewer === revName).at(-1) ?? null

      if (!m && lazyEnabled) {
        const spawnReviewer = async () => {
          const diff = await computeDiffForItem(item, prevByMe?.reviewedSha ?? null)
          const risk = item.resolvedReview ?? classifyDiffRisk({ files: item.report?.files ?? [], diff, item, settings: effectiveSettings })
          const reviewed = state.items.filter((other) => Array.isArray(other.reviewers) && other.reviewers.includes(revName))
          const role = state.roleAssignments?.[revName] ?? (effectiveSettings.roles?.reviewer === undefined ? '' : 'reviewer')
          const brief = renderReviewerBrief(state, revName, reviewed)
          const reviewContext = prevByMe !== null
            ? reReviewRequestMessage(state, item, prevByMe, diff)
            : await reviewRequestMessageWithHead(state, item, diff, risk, { readHead: worktreeHeadReader(store.workingDir(root)) })
          return tryLazySpawn({
            name: revName,
            kind: 'lazy-spawn-reviewer',
            item,
            description: brief.description,
            promptText: `${brief.prompt}${roleGuidance(effectiveSettings, role)}\n\n${reviewContext}`,
            context: brief.context,
            role,
          })
        }
        const hasPending = maybeHandleLazySpawnTimeout?.hasPending?.('lazy-spawn-reviewer', revName, item.id) === true
        if (options.force || (!hasPending && !isThrottled(teamId, 'lazy-spawn-reviewer', revName, item.id) && !alreadySentForRev(teamId, 'lazy-spawn-reviewer', revName, item.id, stateRev))) {
          await spawnReviewer()
        } else if (maybeHandleLazySpawnTimeout) {
          await maybeHandleLazySpawnTimeout({
            kind: 'lazy-spawn-reviewer',
            targetName: revName,
            item,
            role: 'reviewer',
            retrySpawn: spawnReviewer,
          })
        }
        continue
      }

      if (m && m.status === 'inactive') {
        if (options.force || (!isThrottled(teamId, 'wake-reviewer', revName, item.id) && !alreadySentForRev(teamId, 'wake-reviewer', revName, item.id, stateRev))) {
          const diff = await computeDiffForItem(item, prevByMe?.reviewedSha ?? null)
          const risk = item.resolvedReview ?? classifyDiffRisk({ files: item.report?.files ?? [], diff, item, settings: effectiveSettings })
          const pendingForRev = pendingList.find((r) => r.reviewer === revName) ?? pendingReview(item)
          const wt = item.git?.worktreePath ? ` Worktree: ${item.git.worktreePath}.` : ''
          const msg = prevByMe !== null
            ? reReviewRequestMessage(state, item, prevByMe, diff)
            : await reviewRequestMessageWithHead(state, item, diff, risk, { readHead: worktreeHeadReader(store.workingDir(root)) })
          enqueueDispatch(revName, {
            kind: 'wake-reviewer',
            itemId: item.id,
            progress: itemProgressFingerprint(item),
            message: msg,
            shortLine: `[${prevByMe ? 'RE-REVIEW' : 'REVIEW'}] ${item.id} "${item.subject}" [${risk.depth}/${risk.profile}] (owner: ${item.owner})${wt}`,
            detailSnippet: (prevByMe
              ? `Re-review round ${pendingForRev?.round ?? (submitted.length + 1)} addressing round ${prevByMe.round}.`
              : `Standard: ${risk.depth}/${risk.profile}. ${item.report?.summary ? `Summary: ${item.report.summary.slice(0, 220)}` : 'Awaiting review.'}${diff ? `\n${diff.slice(0, 300)}` : ''}`),
            actionRecord: { type: 'wake-reviewer', target: revName, itemId: item.id },
          })
        } else if (alreadySentForRev(teamId, 'wake-reviewer', revName, item.id, stateRev)) {
          await maybeHandleStall({
            action: 'wake-reviewer',
            targetName: revName,
            item,
            role: 'reviewer',
            expectedTool: 'team_flow_review_submit',
            requiredFields: ['item_id', 'verdict', 'summary', 'evidence_checked'],
          })
        }
      } else if (m && m.status === 'running') {
        await maybeHandleActiveStall({
          action: 'wake-reviewer',
          targetName: revName,
          item,
          role: 'reviewer',
          expectedTool: 'team_flow_review_submit',
        })
      }
    }
  }
}
