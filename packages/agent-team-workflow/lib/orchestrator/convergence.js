/**
 * Team convergence phase of one reconcile pass (extracted from
 * `lib/orchestrator.js`, v2.6 PR-9A).
 *
 * Handles, once every item is approved: merging approved worktrees, the
 * autonomous finalize path (quality gate, integration verification, report,
 * worktree cleanup) and the "converged, please finalize" notice.
 */

import { appendEvent, evaluateExternalCheckpoint, evaluateGates, isLeadQuiescent, ITEM_STATUS, requestExternalCheckpoint, RUN_PHASE } from '../workflow.js'
import { renderReportMarkdown } from '../protocol.js'
import {
  autoCleanupRunWorktrees,
  autoMergeApprovedWorktree,
  createApprovalMergeContext,
  readRunHeadSha,
  runIntegrationVerify,
  toIntegrationGateRecord,
} from '../worktree-manager.js'
import { pruneOrphanWorktrees } from '../worktree-gc.js'

const TOKEN_KEYS = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
const tokenTotal = (totals) => TOKEN_KEYS.reduce((sum, key) => sum + (Number.isFinite(totals?.[key]) ? totals[key] : 0), 0)

/**
 * Run the convergence phase (merge → finalize → notice) of a reconcile pass.
 * Mutates `state` locally as worktrees merge and appends to `actionsTaken`.
 * @returns `{ converged, terminal }`; `terminal` is a final pass result when
 * the phase ended the pass (finalized, integration failure, duplicate skip).
 */
export async function runConvergencePhase({
  ctx,
  store,
  settings,
  now,
  teamId,
  root,
  state,
  stateRev: initialRev,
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
}) {
  // 5. Check team convergence
  let stateRev = Number.isInteger(initialRev) ? initialRev : (Number.isInteger(state.rev) ? state.rev : 0)
  const allApproved = state.items.length > 0 && state.items.every((it) => it.status === ITEM_STATUS.APPROVED)
  const requiresWorktreeMerge = Boolean(state.settings?.gitEnabled && (state.settings?.worktreeIsolation ?? 'off') !== 'off' && state.settings?.autoMergeWorktree !== false)
  if (allApproved && requiresWorktreeMerge) {
    const unmergedReady = state.items.filter(
      (it) => it.git?.worktreeBranch && !it.git?.worktreeMergedAt && !it.git?.worktreeMergeError,
    )
    if (unmergedReady.length > 0) {
      const cwd = store.workingDir(root)
      const mergeContext = await createApprovalMergeContext({ cwd, state })
      let mergedAny = false
      for (const it of unmergedReady) {
        const result = await autoMergeApprovedWorktree({ cwd, state, itemId: it.id, agent: root, store, repo: mergeContext }).catch(() => null)
        if (result?.ok === true) {
          it.git = {
            ...(it.git ?? {}),
            worktreeMergedAt: result.mergedAt,
            worktreeMergeMethod: 'squash',
            worktreeMergeError: null,
            worktreeConflictedFiles: null,
          }
          mergedAny = true
        }
      }
      // One refresh covers all merges in this pass; per-item reads are not
      // needed because the loop only consumes each item once.
      if (mergedAny) {
        state = (await store.readState(root)) ?? state
        stateRev = Number.isInteger(state?.rev) ? state.rev : stateRev
      }
    }
  }
  const allApprovedAndMerged = allApproved && state.items.every((it) =>
    !it.git?.worktreeMergeError &&
    (!requiresWorktreeMerge || !it.git?.worktreeBranch || Boolean(it.git?.worktreeMergedAt)),
  )
  const converged = allApproved || state.phase === RUN_PHASE.CONVERGED

  if (!converged || state.phase === RUN_PHASE.FINALIZED) return { converged, terminal: null }

  // External review checkpoint (pre-finalize / final wave): pause after all
  // approved worktrees have merged so the external reviewer can inspect the
  // unified branch before finalization and worktree cleanup.
  const extCheck = evaluateExternalCheckpoint(state, { settings })
  if (extCheck.required && extCheck.checkpoint) {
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
      }
    }
    const leadMember = members.find((m) => m.role === 'lead') ?? { name: 'lead' }
    if (!alreadySentForRev(teamId, 'external-review-pause', leadMember.name, checkpoint.checkpointKey, stateRev)) {
      const msg = `[EXTERNAL_REVIEW_PAUSED] All items are approved (${(checkpoint.itemIds ?? []).join(', ')}). Finalization is paused awaiting external review (checkpoint: ${checkpoint.checkpointKey}). Report completion of the current wave and wait for external approve/reject.`
      const ok = await sendNotice(root, leadMember.name, msg)
      if (ok) markNotified(teamId, 'external-review-pause', leadMember.name, checkpoint.checkpointKey, stateRev)
    }
    actionsTaken.push({ type: 'external-review-paused', scope: checkpoint.scope, wave: checkpoint.wave, itemIds: checkpoint.itemIds })
    return {
      converged: true,
      terminal: { actionsTaken, converged: true, finalized: false, awaitingExternalReview: true },
    }
  }

  // Auto-finalize if configured and all items are approved and merged cleanly
  if ((state.settings?.autoFinalize ?? settings.autoFinalize) && allApprovedAndMerged) {
    let nativeTasks = []
    try {
      nativeTasks = ctx.agentTeams.listTasks(root).map((task) => ({ id: task.id, status: task.status, revision: task.revision }))
    } catch {
      nativeTasks = []
    }
    const nowIso = new Date().toISOString()
    const routingSnapshot = thinkingRouter?.snapshot?.(teamId) ?? null
    const usage = readUsage(members, state, { routing: routingSnapshot })
    if (usage !== null && routingSnapshot !== null) usage.routing = routingSnapshot
    const gate = evaluateGates(state, { settings: state.settings, members, nativeTasks, overrides: [], now: nowIso })
    // The autonomous path must capture usage exactly like team_flow_gate
    // does, otherwise live budgets and the board's usage panel are blind.
    if (usage !== null) gate.usage = usage
    if (usage !== null) {
      const budget = {
        perMember: state.settings?.tokenBudgetPerMember ?? settings.tokenBudgetPerMember ?? 0,
        perRun: state.settings?.tokenBudgetPerRun ?? settings.tokenBudgetPerRun ?? 0,
      }
      if (budget.perMember > 0) {
        for (const [name, totals] of Object.entries(usage.members)) {
          const used = tokenTotal(totals)
          if (used > budget.perMember) gate.teamFailures.push(`member "${name}" used ${used} tokens (budget ${budget.perMember})`)
        }
      }
      if (budget.perRun > 0 && tokenTotal(usage.totals) > budget.perRun) {
        gate.teamFailures.push(`run used ${tokenTotal(usage.totals)} tokens (budget ${budget.perRun})`)
      }
      if (gate.teamFailures.length > 0) gate.pass = false
    }
    if (gate.pass) {
      const itemsSignature = state.items
        .map((it) => `${it.id}:${it.status}:${it.approvedAt ?? ''}:${it.git?.worktreeMergeSha ?? ''}`)
        .join('|')
      const currentRunSha = await readRunHeadSha(store.workingDir(root), state.git?.branch ?? null)
      const prevIntegration = state.integrationGate
      if (
        prevIntegration?.pass === false &&
        prevIntegration.itemsSignature === itemsSignature &&
        (prevIntegration.runSha == null || prevIntegration.runSha === currentRunSha)
      ) {
        return {
          converged: true,
          terminal: { actionsTaken, converged: true, finalized: false, integrationFailed: true, skippedDuplicate: true },
        }
      }

      let integrationGate = null
      const integration = await runIntegrationVerify({
        cwd: store.workingDir(root),
        state,
        cacheFile: settings.writeArtifacts === false ? null : (store.verifyCachePath?.(root) ?? null),
      })
      if (integration.skipped !== true) {
        integrationGate = toIntegrationGateRecord({ ...integration, itemsSignature })
        gate.integration = integrationGate
        if (!integration.ok) {
          const failureDetail = integration.summary || integration.error || 'integration verification failed'
          gate.pass = false
          gate.teamFailures.push(`integration gate failed: ${failureDetail}`)
          const updated = await store.mutateState(root, (current) => {
            current.integrationGate = integrationGate
            current.gate = gate
            current.orchestratorMetrics = metricsSnapshot()
            current.updatedAt = nowIso
            appendEvent(current, {
              at: nowIso,
              type: 'gate/integration-failed',
              actor: 'orchestrator',
              detail: failureDetail,
            })
            if ((integrationGate.cacheHits ?? 0) > 0) {
              appendEvent(current, { at: nowIso, type: 'verify/cache-hit', actor: 'host', detail: `integration ${integrationGate.cacheHits} command(s)` })
            }
            return current
          })
          stateRev = updated?.rev ?? stateRev
          const leadMember = members.find((m) => m.role === 'lead') ?? { name: 'lead' }
          if (options.force || (!isThrottled(teamId, 'integration-gate-failed', leadMember.name, '') && !alreadySentForRev(teamId, 'integration-gate-failed', leadMember.name, '', stateRev))) {
            const msg = `[INTEGRATION_GATE_FAILED] All ${state.items.length} work items in run "${state.runId}" were approved, but post-merge integration verification failed on branch "${integration.branch ?? 'workspace'}".\nFailure: ${failureDetail}\nAuto-finalize was blocked. Inspect the failure and repair via team_flow_repair or create a fix item.`
            const ok = await sendNotice(root, leadMember.name, msg)
            if (ok) markNotified(teamId, 'integration-gate-failed', leadMember.name, '', stateRev)
          }
          actionsTaken.push({ type: 'integration-gate-failed', runId: state.runId, error: failureDetail })
          return { converged: true, terminal: { actionsTaken, converged: true, finalized: false, integrationFailed: true } }
        }
      }

      let reportPath = null
      await store.mutateState(root, async (current) => {
        if (integrationGate !== null) current.integrationGate = integrationGate
        current.gate = gate
        current.orchestratorMetrics = metricsSnapshot()
        if (usage !== null) current.usage = usage
        current.updatedAt = nowIso
        current.phase = RUN_PHASE.FINALIZED
        current.finalizedAt = nowIso
        if (integrationGate !== null) {
          appendEvent(current, {
            at: nowIso,
            type: 'gate/integration-passed',
            actor: 'orchestrator',
            detail: `${integrationGate.results.length} command(s) passed (${integrationGate.durationMs}ms)`,
          })
          if ((integrationGate.cacheHits ?? 0) > 0) {
            appendEvent(current, { at: nowIso, type: 'verify/cache-hit', actor: 'host', detail: `integration ${integrationGate.cacheHits} command(s)` })
          }
        }
        const markdown = renderReportMarkdown(current, gate)
        reportPath = await store.writeArtifact(root, `teams/${store.teamIdOf(root)}/report.md`, markdown)
        current.artifacts = { ...(current.artifacts ?? {}), reportPath }
        appendEvent(current, {
          at: nowIso,
          type: 'run/finalized',
          actor: 'orchestrator',
          detail: reportPath === null ? 'finalized' : `report at ${reportPath}`,
        })
        return current
      })

      // Close shared tasks
      for (const item of state.items) {
        if (item.taskId === null) continue
        try {
          const task = ctx.agentTeams.getTask(root, item.taskId)
          if (task.status === 'pending') {
            const claimed = await ctx.agentTeams.updateTask(root, { taskId: item.taskId, expectedRevision: task.revision, action: 'claim' })
            await ctx.agentTeams.updateTask(root, { taskId: item.taskId, expectedRevision: claimed.revision, action: 'complete' })
          } else if (task.status === 'in_progress') {
            await ctx.agentTeams.updateTask(root, { taskId: item.taskId, expectedRevision: task.revision, action: 'complete' })
          }
        } catch {
          /* best effort */
        }
      }

      // Clean up worktrees
      const cwd = store.workingDir(root)
      await autoCleanupRunWorktrees({ cwd, state, agent: root, store }).catch(() => {})
      await pruneOrphanWorktrees({ cwd, state }).catch(() => null)

      actionsTaken.push({ type: 'auto-finalize', runId: state.runId, reportPath })

      const leadMember = members.find((m) => m.role === 'lead') ?? { name: 'lead' }
      const reportNotice = reportPath ? ` Final report written to ${reportPath}.` : ''
      const quietTail = isLeadQuiescent(state.settings ?? settings)
        ? ' No reply or tool call is needed: do not call team_flow_gate again. Summarize the deliverable for the user and end your turn.'
        : ''
      const msg = `[TEAM_FINALIZED] All ${state.items.length} work items in run "${state.runId}" are approved and all quality gates have passed! The run has been automatically finalized.${reportNotice}${quietTail}`
      await sendNotice(root, leadMember.name, msg)

      return { converged: true, terminal: { actionsTaken, converged: true, finalized: true } }
    }
  }

  if ((state.settings?.autoNotifyConverged ?? settings.autoNotifyConverged) && !state.convergedNotified) {
    const leadMember = members.find((m) => m.role === 'lead') ?? { name: 'lead' }
    if (options.force || (!isThrottled(teamId, 'converge-notice', leadMember.name, '') && !alreadySentForRev(teamId, 'converge-notice', leadMember.name, '', stateRev))) {
      const msg = `[TEAM_CONVERGED] All ${state.items.length} work items have been approved! The team has converged. Please run team_flow_gate {finalize: true} to verify final quality gates and produce the final delivery report.`
      const ok = await sendNotice(root, leadMember.name, msg)
      if (ok) {
        markNotified(teamId, 'converge-notice', leadMember.name, '', stateRev)
        actionsTaken.push({ type: 'notify-converged', target: leadMember.name })
        try {
          await store.mutateState(root, (s) => {
            s.convergedNotified = true
            return s
          })
        } catch {}
      }
    }
  }

  return { converged, terminal: null }
}
