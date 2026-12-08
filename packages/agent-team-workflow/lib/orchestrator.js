/**
 * Team Orchestrator — autonomous event-driven coordinator and deadlock watchdog
 * for Agent Teams.
 *
 * It bridges the gap between passive tools and an active autonomous team:
 * 1. Auto-dispatch: When an item's dependencies are satisfied, wake the assigned
 *    worker or announce to the open queue.
 * 2. Auto-review: When a worker reports progress, ensure the reviewer is woken.
 * 3. Auto-convergence: When all items in a run are approved, notify the Lead
 *    that the team has converged and quality gate is ready for finalization.
 * 4. Watchdog: Periodically monitors active teams to ensure no item or member
 *    is stalled without progress.
 *
 * The pass below is the orchestration policy; scheduling lives in
 * `orchestrator/scheduler.js`, convergence in `orchestrator/convergence.js`,
 * stall handling in `orchestrator/stall.js`, notice bookkeeping in
 * `orchestrator/notifications.js` and dispatch helpers in
 * `orchestrator/dispatch.js` (ADR-019).
 */

import {
  dependenciesAllowStart,
  earlyStartDependencies,
  evaluateExternalCheckpoint,
  isItemBlockedByExternalReview,
  ITEM_STATUS,
  pendingReview,
  pendingReviews,
  requestExternalCheckpoint,
  RUN_PHASE,
} from './workflow.js'
import { createWorkerDispatchGovernor } from './dispatch-governor.js'
import { createRoster } from './roster.js'
import { buildWorkspaceQuickMap } from './workspace-map.js'
import { classifyDiffRisk } from './review-policy.js'
import {
  renderReviewerBrief,
  renderWorkerBrief,
  reReviewRequestMessage,
  reviewRequestMessageWithHead,
  roleGuidance,
} from './protocol.js'
import { computeUsage } from './telemetry.js'
import { provisionWorktrees, worktreeHeadReader } from './worktree-manager.js'
import { worktreeConflictMessage } from './worktree-gc.js'
import { createNotificationTracker, itemProgressFingerprint } from './orchestrator/notifications.js'
import { createActiveStallController, createStallController, createStallEventRecorder } from './orchestrator/stall.js'
import { createOrchestratorScheduler } from './orchestrator/scheduler.js'
import { autoClaimTask, createLazySpawner, createPassDiffCache, flushDispatches } from './orchestrator/dispatch.js'
import { runConvergencePhase } from './orchestrator/convergence.js'

/**
 * Build an orchestrator instance bound to the plugin context and store.
 * @param options - `{ ctx, store, settings, tokenUsage }`
 * @returns orchestrator interface.
 */
export function createOrchestrator({ ctx, roster = null, store, settings, tokenUsage = () => null, thinkingRouter = null, surfaceMetrics = null, usageLedger = null, timeline = null, now = () => Date.now() }) {
  roster = roster ?? createRoster({ ctx })
  if (!settings?.autoOrchestrate) {
    return {
      reconcile: async () => ({ actionsTaken: [], converged: false }),
      scheduleReconcile: () => {},
      markNotified: () => {},
      whenIdle: async () => {},
      startWatchdog: () => {},
      stopWatchdog: () => {},
      isWatchdogRunning: () => false,
      nextWatchdogDelayMs: () => null,
      metricsSnapshot: () => ({ reconcilePasses: 0, reconcileDurationMs: 0, dispatchSuppressed: 0 }),
    }
  }

  // Process-level counters, snapshotted into the run state at gate/finalize
  // time so reliability metrics can report orchestrator pressure without
  // writing an event on every pass.
  const metrics = { reconcilePasses: 0, reconcileDurationMs: 0, dispatchSuppressed: 0 }
  // `${teamId}:${itemId}` of items dispatched under earlyDownstreamStart; the
  // first pass that sees all their dependencies approved sends a release notice.
  const earlyStarted = new Set()

  /** @returns a defensive copy of the process-level orchestrator counters. */
  function metricsSnapshot() {
    return { ...metrics }
  }

  const tracker = createNotificationTracker({ now, settings })
  const {
    sentForRev,
    lastRevByTeam,
    stallTracker,
    cooldowns,
    isThrottled,
    alreadySentForRev,
    markNotified,
    refreshStallTracking,
  } = tracker

  /**
   * Read the Host token-meter projection for every member. Used by the
   * autonomous finalize path and the live budget breaker; a missing projection
   * yields null and never blocks the run.
   */
  function readUsage(members, state = null, extras = {}) {
    const read = typeof tokenUsage === 'function' ? tokenUsage() : null
    if (typeof read !== 'function') return null
    const teamId = extras.teamId ?? state?.teamId ?? null
    const ledger = teamId === null ? null : (usageLedger?.entries?.(teamId, state?.runId) ?? null)
    return computeUsage({ members, read, state, metrics: surfaceMetrics, ledger, ...extras })
  }

  async function sendNotice(root, target, message) {
    try {
      await roster.sendMessage(root, {
        target,
        content: [{ type: 'text', text: message }],
        signal: AbortSignal.timeout(10_000),
      })
      return true
    } catch (err) {
      ctx.logger?.warn?.(`[orchestrator] failed to send notice to "${target}": ${err?.message ?? err}`)
      return false
    }
  }

  async function runReconcilePass(root, teamKey, options = {}) {
    let state
    try {
      state = await store.readState(root)
    } catch {
      return { actionsTaken: [], converged: false }
    }
    if (!state || !Array.isArray(state.items) || state.items.length === 0) {
      return { actionsTaken: [], converged: false }
    }

    if (state.phase === RUN_PHASE.FINALIZED || state.phase === RUN_PHASE.ABORTED) {
      return { actionsTaken: [], converged: false, skipped: 'inactive-run' }
    }

    const teamId = state.teamId ?? teamKey ?? root.id
    const actionsTaken = []
    let members = []
    try {
      members = (await roster.listMembers(root)).map((member) => ({
        ...member,
        agent: (() => {
          try {
            return ctx.agents?.get?.(member.id)
          } catch {
            return undefined
          }
        })(),
      }))
    } catch {
      members = []
    }
    const memberMap = new Map(members.map((m) => [m.name, m]))
    let stateRev = Number.isInteger(state.rev) ? state.rev : 0
    lastRevByTeam.set(teamId, stateRev)
    tracker.setStallDelay(teamId, (state.settings?.stallNudgeDelaySeconds ?? settings.stallNudgeDelaySeconds ?? 45) * 1000)

    // Refresh stall tracking against current item progress and member activity
    refreshStallTracking({ teamId, items: state.items, memberMap, nowMs: now() })

    const recordStallEvent = createStallEventRecorder({
      store,
      root,
      teamId,
      sentForRev,
      stallTracker,
      lastRevByTeam,
      getStateRev: () => stateRev,
      setStateRev: (rev) => { stateRev = rev },
    })

    const maybeHandleStall = createStallController({
      root,
      teamId,
      settings,
      now,
      members,
      actionsTaken,
      stallTracker,
      cooldowns,
      sendNotice,
      recordEvent: recordStallEvent,
      getRunSettings: () => state.settings,
    })

    const maybeHandleActiveStall = createActiveStallController({
      root,
      teamId,
      settings,
      now,
      members,
      actionsTaken,
      stallTracker,
      sendNotice,
      recordEvent: recordStallEvent,
      getRunSettings: () => state.settings,
    })

    // Live budget breaker: sampling the projection is cheap and lets the team
    // stop spending before the gate, instead of only failing at finalize.
    const sampledUsage = readUsage(members, state)
    if (sampledUsage !== null && (settings.tokenBudgetPerMember > 0 || settings.tokenBudgetPerRun > 0)) {
      const total = (totals) => ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'].reduce((sum, key) => sum + (Number.isFinite(totals?.[key]) ? totals[key] : 0), 0)
      const violations = []
      if (settings.tokenBudgetPerRun > 0 && total(sampledUsage.totals) > settings.tokenBudgetPerRun) {
        violations.push(`run used ${total(sampledUsage.totals)} tokens (budget ${settings.tokenBudgetPerRun})`)
      }
      if (settings.tokenBudgetPerMember > 0) {
        for (const [name, totals] of Object.entries(sampledUsage.members)) {
          if (total(totals) > settings.tokenBudgetPerMember) violations.push(`member "${name}" used ${total(totals)} tokens (budget ${settings.tokenBudgetPerMember})`)
        }
      }
      if (violations.length > 0) {
        const leadMember = members.find((m) => m.role === 'lead') ?? { name: 'lead' }
        if (!alreadySentForRev(teamId, 'budget-alert', leadMember.name, '', stateRev)) {
          const ok = await sendNotice(root, leadMember.name, `[BUDGET] ${violations.join('; ')}. Automatic wakes are paused at this revision; inspect team_flow_status {view:"full"} and either raise the budget or stop the run.`)
          if (ok) markNotified(teamId, 'budget-alert', leadMember.name, '', stateRev)
        }
        return { actionsTaken: [{ type: 'budget-paused' }], converged: false, budgetExceeded: true }
      }
    }

    const lazyEnabled = Boolean(settings.lazyStaffing ?? state.settings?.lazyStaffing)

    // External review checkpoint (wave boundary): pause before provisioning or
    // dispatching the next wave so an external reviewer can inspect and approve
    // or reject completed wave items. `scope === 'finalize'` is handled inside
    // `runConvergencePhase` after approved worktrees have merged cleanly.
    const extCheck = evaluateExternalCheckpoint(state, { settings })
    if (extCheck.required && extCheck.checkpoint?.scope === 'wave') {
      let checkpoint = extCheck.checkpoint
      if (!extCheck.awaiting) {
        const updated = await store.mutateState(root, (current) => {
          if (current === null) return current
          checkpoint = requestExternalCheckpoint(current, checkpoint, { actor: 'orchestrator' })
          return current
        })
        if (updated) {
          state = updated
          stateRev = Number.isInteger(state.rev) ? state.rev : stateRev
          lastRevByTeam.set(teamId, stateRev)
        }
      }
      const leadMember = members.find((m) => m.role === 'lead') ?? { name: 'lead' }
      if (!alreadySentForRev(teamId, 'external-review-pause', leadMember.name, checkpoint.checkpointKey, stateRev)) {
        const msg = `[EXTERNAL_REVIEW_PAUSED] Wave ${checkpoint.wave} completed (${(checkpoint.itemIds ?? []).join(', ')}). Next-wave dispatch is paused awaiting external review (checkpoint: ${checkpoint.checkpointKey}). Stop dispatching further work and report this pause point so the external reviewer can approve or reject.`
        const ok = await sendNotice(root, leadMember.name, msg)
        if (ok) markNotified(teamId, 'external-review-pause', leadMember.name, checkpoint.checkpointKey, stateRev)
      }
      actionsTaken.push({ type: 'external-review-paused', scope: checkpoint.scope, wave: checkpoint.wave, itemIds: checkpoint.itemIds })
      return { actionsTaken, converged: false, awaitingExternalReview: true }
    }

    // Provision every newly unblocked worktree in one batch before dispatch.
    // This keeps one state mutation for the whole wave instead of one per item
    // and avoids re-reading the state after each add.
    if (
      settings.autoWakeUnblocked &&
      state.settings?.gitEnabled &&
      state.settings?.worktreeIsolation !== 'off' &&
      state.settings?.autoWorktree !== false
    ) {
      const needsWorktree = []
      for (const item of state.items) {
        if (item.status !== ITEM_STATUS.PENDING && item.status !== ITEM_STATUS.CHANGES_REQUESTED) continue
        if (isItemBlockedByExternalReview(state, item, { settings })) continue
        if (typeof item.owner !== 'string' || item.owner.length === 0) continue
        if (item.git?.worktreePath) continue
        if (!dependenciesAllowStart(state, item)) continue
        needsWorktree.push(item.id)
      }
      if (needsWorktree.length > 0) {
        const provisioned = await provisionWorktrees({
          cwd: store.workingDir(root),
          state,
          itemIds: needsWorktree,
          agent: root,
          store,
        }).catch(() => null)
        if (provisioned?.ok === true && provisioned.state) {
          state = provisioned.state
          stateRev = Number.isInteger(state.rev) ? state.rev : stateRev
          lastRevByTeam.set(teamId, stateRev)
        }
      }
    }

    // Caps how many workers are awake on unfinished items; over-cap items stay READY.
    const workerGovernor = createWorkerDispatchGovernor({ items: state.items, members, maxActiveWorkers: state.settings?.maxActiveWorkers ?? settings.maxActiveWorkers ?? 0, onSuppressed: () => { metrics.dispatchSuppressed += 1 } })

    const tryLazySpawn = createLazySpawner({
      ctx,
      roster,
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
      getStateRev: () => stateRev,
      itemProgressFingerprint,
      lazyEnabled,
      force: Boolean(options.force),
    })

    const computeDiffForItem = createPassDiffCache({ store, settings, root, getState: () => state })

    // Per-member queue so multiple unblocked/review assignments coalesce into 1 digest
    const queuedDispatches = new Map()
    const enqueueDispatch = (targetName, entry) => {
      if (entry.kind === 'wake-worker' && !workerGovernor.acquire(targetName)) return false
      const list = queuedDispatches.get(targetName) ?? []
      list.push(entry)
      queuedDispatches.set(targetName, list)
      return true
    }

    // 1. Check unblocked tasks and wake or lazy-spawn assigned workers
    if (settings.autoWakeUnblocked) {
      for (const item of state.items) {
        const blockers = Array.isArray(item.blockedBy) ? item.blockedBy : []
        const isUnblocked = dependenciesAllowStart(state, item)
        const earlyFrom = isUnblocked ? earlyStartDependencies(state, item).map((dependency) => dependency.id) : []
        const earlyKey = `${teamId}:${item.id}`
        const earlyNote = earlyFrom.length > 0
          ? `\n\nEarly start: upstream ${earlyFrom.join(', ')} is still in review (host verify passed)${item.git?.worktreePath ? ' and its branch is merged into your worktree' : ''}. Build on it now; team_flow_report is accepted only after ${earlyFrom.join(', ')} is approved. If you finish first, end your turn: you will be told when to report.`
          : ''

        if ((item.status === ITEM_STATUS.PENDING || item.status === ITEM_STATUS.CHANGES_REQUESTED) && isUnblocked) {
          if (isItemBlockedByExternalReview(state, item, { settings })) continue
          if (item.owner && typeof item.owner === 'string' && item.owner.length > 0) {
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

            const upstreamHandoffs = blockers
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

                let msg
                let shortLine
                let detailSnippet
                if (isRework) {
                  const latestReview = Array.isArray(item.reviews) && item.reviews.length > 0 ? item.reviews.at(-1) : null
                  const findings = latestReview?.findings ?? []
                  const findingsDigest = findings.length > 0
                    ? findings.map((f, i) => `  ${i + 1}. [${f.id ?? `F${i + 1}`}] (${f.severity ?? 'issue'}): ${f.file ? `${f.file}:${f.line ?? ''} ` : ''}${f.claim ?? f.comment ?? ''}`).join('\n')
                    : '  (Reviewer requested changes; please inspect review record in status.)'
                  msg = `[AUTO_DISPATCH] Task ${item.id} "${item.subject}" requires rework based on reviewer findings (Round ${latestReview?.round ?? '?'}).${wt}\nReviewer findings:\n${findingsDigest}\n\nDo NOT call team_flow_status (findings are self-contained above). Address these findings inside your worktree, run real tests, and call team_flow_review_respond with one response per finding id (fixed | rebut | accepted_risk) and updated evidence.`
                  shortLine = `[REWORK] ${item.id} "${item.subject}" (Round ${latestReview?.round ?? '?'})${wt}`
                  detailSnippet = findingsDigest.slice(0, 600)
                } else {
                  const dod = Array.isArray(item.definitionOfDone) && item.definitionOfDone.length > 0
                    ? ` Definition of done:\n${item.definitionOfDone.map((d) => `  - ${d}`).join('\n')}`
                    : ''
                  const handoffInfo = upstreamHandoffs.length > 0
                    ? `\nUpstream handoffs:\n${upstreamHandoffs.map((h) => `  - ${h}`).join('\n')}`
                    : ''
                  msg = `[AUTO_DISPATCH] Task ${item.id} "${item.subject}" is ready and unblocked.${wt} The backing task has been automatically claimed for you. Declared write scopes: ${scopes}.${dod}${handoffInfo}\n\nDo NOT call team_flow_status or claim again. Start work directly inside your worktree, verify with real commands, and call team_flow_report when done.${earlyNote}`
                  shortLine = `[TASK] ${item.id} "${item.subject}" (scope: ${scopes})${wt}`
                  detailSnippet = `${dod.trim()}${handoffInfo}`.slice(0, 600) || `Scope: ${scopes}`
                }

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
      }
    }

    // 2. Check pending reviews and wake or lazy-spawn assigned reviewers
    if (settings.autoWakeReviewers) {
      for (const item of state.items) {
        if (
          item.status === ITEM_STATUS.IN_REVIEW ||
          (item.report &&
            item.status !== ITEM_STATUS.APPROVED &&
            item.status !== ITEM_STATUS.CHANGES_REQUESTED &&
            item.status !== ITEM_STATUS.ESCALATED)
        ) {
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
    }

    // One audit write for every stall nudge/escalation sent in this pass.
    await recordStallEvent.flush()

    // Flush coalesced per-member dispatches (1 message per member) in parallel.
    await flushDispatches({
      queuedDispatches,
      runId: state.runId,
      teamId,
      stateRev,
      sendNotice: (target, message) => sendNotice(root, target, message),
      markNotified,
      actionsTaken,
    })
    // Dispatch is a message, not a board change: hand it to the timeline
    // recorder, which stamps the item on the next commit (docs/45 B4).
    if (timeline !== null) {
      const boardTeam = store.teamIdOf?.(root)
      for (const action of actionsTaken) {
        if (action?.type === 'wake-worker' || action?.type === 'lazy-spawn-worker') timeline.dispatched(boardTeam, action.itemId)
      }
    }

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

    // 5. Check team convergence (merges approved worktrees, then finalizes)
    const convergence = await runConvergencePhase({
      ctx,
      store,
      settings,
      now,
      teamId,
      root,
      state,
      stateRev,
      options,
      members,
      actionsTaken,
      readUsage,
      metricsSnapshot,
      thinkingRouter,
      isThrottled,
      alreadySentForRev,
      markNotified,
      sendNotice,
    })
    if (convergence.terminal !== null) return convergence.terminal
    return { actionsTaken, converged: convergence.converged }
  }

  const scheduler = createOrchestratorScheduler({
    ctx,
    roster,
    store,
    settings,
    now,
    metrics,
    lastRevByTeam,
    stallTracker,
    runPass: runReconcilePass,
  })

  return {
    reconcile: scheduler.reconcile,
    scheduleReconcile: scheduler.scheduleReconcile,
    markNotified,
    whenIdle: scheduler.whenIdle,
    startWatchdog: scheduler.startWatchdog,
    stopWatchdog: scheduler.stopWatchdog,
    isWatchdogRunning: scheduler.isWatchdogRunning,
    nextWatchdogDelayMs: scheduler.nextWatchdogDelayMs,
    metricsSnapshot,
  }
}
