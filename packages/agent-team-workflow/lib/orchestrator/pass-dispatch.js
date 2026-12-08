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
}) {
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
    if (isItemBlockedByExternalReview(state, item, { settings })) continue
    if (!item.owner || typeof item.owner !== 'string' || item.owner.length === 0) continue

    const m = memberMap.get(item.owner)
    // An early-started worker waits for its upstream approval; do not
    // re-wake it on unrelated revisions, and tell it once to report.
    if (earlyFrom.length > 0 && earlyStarted.has(earlyKey)) continue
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
      if (options.force || (!isThrottled(teamId, 'lazy-spawn-worker', item.owner, item.id) && !alreadySentForRev(teamId, 'lazy-spawn-worker', item.owner, item.id, stateRev))) {
        await autoClaimTask({ ctx, root, item })
        const reviewing = state.items.filter((other) => Array.isArray(other.reviewers) && other.reviewers.includes(item.owner)).map((other) => other.id)
        const role = state.roleAssignments?.[item.owner] ?? (settings.roles?.[item.role] === undefined ? '' : item.role)
        const workspaceMap = settings.briefContextDigest === false
          ? ''
          : await buildWorkspaceQuickMap({ cwd: store.workingDir(root), item }).catch(() => '')
        const brief = renderWorkerBrief(state, item, reviewing, state.settings?.workerContext ?? settings.workerContext, { workspaceMap })
        const handoffNote = `${upstreamHandoffs.length > 0 ? `\n\nUpstream handoffs:\n${upstreamHandoffs.map((h) => `  - ${h}`).join('\n')}` : ''}${earlyNote}`
        await tryLazySpawn({
          name: item.owner,
          kind: 'lazy-spawn-worker',
          item,
          description: brief.description,
          promptText: `${brief.prompt}${roleGuidance(settings, role)}${handoffNote}`,
          context: brief.context,
          role,
        })
        if (earlyFrom.length > 0) earlyStarted.add(earlyKey)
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
}) {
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
        if (options.force || (!isThrottled(teamId, 'lazy-spawn-reviewer', revName, item.id) && !alreadySentForRev(teamId, 'lazy-spawn-reviewer', revName, item.id, stateRev))) {
          const diff = await computeDiffForItem(item, prevByMe?.reviewedSha ?? null)
          const risk = item.resolvedReview ?? classifyDiffRisk({ files: item.report?.files ?? [], diff, item, settings })
          const reviewed = state.items.filter((other) => Array.isArray(other.reviewers) && other.reviewers.includes(revName))
          const role = state.roleAssignments?.[revName] ?? (settings.roles?.reviewer === undefined ? '' : 'reviewer')
          const brief = renderReviewerBrief(state, revName, reviewed)
          const reviewContext = prevByMe !== null
            ? reReviewRequestMessage(state, item, prevByMe, diff)
            : await reviewRequestMessageWithHead(state, item, diff, risk, { readHead: worktreeHeadReader(store.workingDir(root)) })
          await tryLazySpawn({
            name: revName,
            kind: 'lazy-spawn-reviewer',
            item,
            description: brief.description,
            promptText: `${brief.prompt}${roleGuidance(settings, role)}\n\n${reviewContext}`,
            context: brief.context,
            role,
          })
        }
        continue
      }

      if (m && m.status === 'inactive') {
        if (options.force || (!isThrottled(teamId, 'wake-reviewer', revName, item.id) && !alreadySentForRev(teamId, 'wake-reviewer', revName, item.id, stateRev))) {
          const diff = await computeDiffForItem(item, prevByMe?.reviewedSha ?? null)
          const risk = item.resolvedReview ?? classifyDiffRisk({ files: item.report?.files ?? [], diff, item, settings })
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
