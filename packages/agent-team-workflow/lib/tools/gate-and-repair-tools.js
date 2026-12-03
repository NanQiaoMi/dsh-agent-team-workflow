/**
 * Status, quality-gate and repair tools (split from plan-and-gate.js,
 * v2.6 PR-9A).
 */

import fs from 'node:fs'
import path from 'node:path'

import { renderReportMarkdown, reviewRequestMessageWithHead } from '../protocol.js'
import { concludeTurnIfEnabled } from '../actionable.js'
import { computeUsage } from '../telemetry.js'
import * as W from '../workflow.js'
import {
  autoCleanupRunWorktrees,
  runIntegrationVerify,
  toIntegrationGateRecord,
  worktreeHeadReader,
} from '../worktree-manager.js'
import { pruneOrphanWorktrees } from '../worktree-gc.js'
import {
  assertMemberName,
  isLiveMember,
  jsonOutput,
  requireLead,
  requireWritableRun,
  resolveCaller,
  sendPeer,
} from './shared.js'

export function buildDomainTools({ ctx, roster, settings, store, version, tokenUsage, orchestrator, thinkingRouter, refreshMemberTools, surfaceMetrics = null, usageLedger = null, triggerOrchestrator }) {
  return [
    {
      name: 'team_flow_status',
      // Pure read of the board: safe alongside other reads.
      isConcurrencySafe: () => true,
      description:
        'Read board state, items, reviews, and next actions.',
      parameters: {
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          view: { type: 'string', enum: ['brief', 'full'] },
          since_rev: { type: 'integer' },
        },
        additionalProperties: false,
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          workflow_version: { type: 'integer' },
          run_id: {
            oneOf: [{ type: 'string' }, { type: 'null' }],
          },
          phase: { type: 'string' },
          objective: { type: 'string' },
          acceptance_criteria: { type: 'array', items: { type: 'string' } },
          me: { type: 'object', properties: { name: { type: 'string' }, role: { type: 'string' } } },
          counts: { type: 'object' },
          items: { type: 'array', items: {} },
          escalations: { type: 'array', items: {} },
          team: { type: 'array', items: {} },
          collaboration: {},
          next_actions: { type: 'array', items: { type: 'string' } },
          artifacts: {},
          settings: {},
        },
      }),
      async execute(args, exec) {
        const { agent, membership } = resolveCaller(roster, exec, 'team_flow_status')
        let state = await store.readState(agent)
        if (state !== null) {
          let members = []
          try {
            members = (await roster.listMembers(agent)).map((member) => ({ name: member.name, role: member.role }))
          } catch {
            members = []
          }
          const settled = W.settleExpiredProposals(state, { now: new Date().toISOString(), settings: state.settings, members })
          if (settled.length > 0) await store.writeState(agent, state)
        }
        let members = []
        try {
          members = (await roster.listMembers(agent)).map((member) => ({
            name: member.name,
            role: member.role,
            status: member.status,
            context: member.context,
            agent: (() => {
              try {
                return ctx.agents.get(member.id)
              } catch {
                return undefined
              }
            })(),
          }))
        } catch {
          members = []
        }
        const artifacts = {
          root: store.describeRoot(agent),
          team_dir: store.teamDir(agent),
          state_path: settings.writeArtifacts ? store.statePath(agent) : null,
          report_path: state?.artifacts?.reportPath ?? null,
        }
        const detailItemId = typeof args?.item_id === 'string' && args.item_id.length > 0 ? args.item_id : undefined
        if (state !== null && detailItemId !== undefined) W.findItem(state, detailItemId)
        const tasksById = new Map()
        try {
          for (const task of ctx.agentTeams.listTasks(agent)) tasksById.set(task.id, { id: task.id, revision: task.revision, status: task.status })
        } catch {
          /* a missing board only removes revision detail */
        }
        if (state === null) {
          return {
            workflow_version: W.WORKFLOW_VERSION,
            run_id: null,
            phase: 'none',
            objective: '',
            acceptance_criteria: [],
            me: { name: membership.name, role: membership.role },
            counts: { total: 0, approved: 0, pending: 0, in_review: 0, changes_requested: 0, escalated: 0 },
            items: [],
            escalations: [],
            team: members.map(({ name, role, status, context }) => ({ name, role, status, context })),
            next_actions:
              membership.role === 'lead'
                ? [`No workflow run exists. Call team_flow_plan to create one; keep the team at 1 implementation + 1 review + 1 verification item unless parallelism is justified.`]
                : ['No workflow run exists yet. Wait for the Lead to call team_flow_plan and send your spawn brief.'],
            artifacts,
            settings,
          }
        }
        const requestedView = args.view === 'brief' || args.view === 'full' ? args.view : settings.statusView
        const status = W.buildStatus(state, {
          me: { name: membership.name, role: membership.role },
          role: membership.role,
          settings: state.settings,
          members,
          artifacts,
          tasksById,
          detailItemId,
          view: requestedView,
          sinceRev: Number.isInteger(args.since_rev) ? args.since_rev : undefined,
        })
        return { ...status, workflow_version: W.WORKFLOW_VERSION, artifacts, settings }
      },
    },
    {
      name: 'team_flow_gate',
      description:
        'Lead-only. Evaluate quality gates and optionally finalize the run.',
      parameters: {
        type: 'object',
        properties: {
          finalize: { type: 'boolean', description: 'Finalize and write report when gates pass.' },
          overrides: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                item_id: { type: 'string' },
                reason: { type: 'string' },
              },
              required: ['item_id', 'reason'],
            },
            description: 'Explicit Lead risk acceptances.',
          },
          external_review: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['approve', 'reject'] },
              summary: { type: 'string' },
              item_ids: { type: 'array', items: { type: 'string' } },
              findings: { type: 'array', items: { type: 'object' } },
            },
            required: ['action'],
          },
        },
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          pass: { type: 'boolean' },
          finalized: { type: 'boolean' },
          item_gates: { type: 'array', items: {} },
          team_failures: { type: 'array', items: { type: 'string' } },
          report_path: {},
          next_actions: { type: 'array', items: { type: 'string' } },
        },
      }),
      async execute(args, exec) {
        const { agent, membership } = resolveCaller(roster, exec, 'team_flow_gate')
        requireLead(membership, 'team_flow_gate')
        const now = new Date().toISOString()

        if (args.external_review && typeof args.external_review === 'object') {
          const ext = args.external_review
          let decisionResult = null
          const updatedState = await store.mutateState(agent, (current) => {
            if (current === null) throw new Error('no workflow run exists yet')
            if (ext.action === 'approve') {
              decisionResult = W.approveExternalCheckpoint(current, {
                reviewer: ext.reviewer ?? 'external',
                summary: ext.summary ?? '',
                settings: current.settings,
                now,
              })
            } else if (ext.action === 'reject') {
              decisionResult = W.rejectExternalCheckpoint(current, {
                reviewer: ext.reviewer ?? 'external',
                summary: ext.summary ?? '',
                itemIds: Array.isArray(ext.item_ids) ? ext.item_ids : [],
                findings: Array.isArray(ext.findings) ? ext.findings : [],
                settings: current.settings,
                now,
              })
            } else {
              throw new Error(`unsupported external_review action "${ext.action}"`)
            }
            return current
          })
          triggerOrchestrator?.(agent, { force: true })
          return {
            pass: true,
            finalized: false,
            item_gates: [],
            team_failures: [],
            report_path: null,
            external_review: decisionResult?.externalReview ?? updatedState?.externalReview ?? null,
            next_actions:
              ext.action === 'approve'
                ? ['External checkpoint approved; orchestrator resumed for next wave or finalization.']
                : [`External review rejected items [${(decisionResult?.reopenedItems ?? []).join(', ')}]; orchestrator woke workers for rework.`],
          }
        }
        // A finalized run is immutable: re-evaluating it would re-check reports
        // against worktrees that were already cleaned up and append a spurious
        // `gate/failed` after `run/finalized` (seen in the v2.6 A/B, after-3).
        const existing = await store.readState(agent)
        if (existing?.phase === W.RUN_PHASE.FINALIZED) {
          const finalizedReport = existing.artifacts?.reportPath ?? null
          if (W.isLeadQuiescent(existing.settings ?? settings)) concludeTurnIfEnabled(exec, true)
          return {
            pass: existing.gate?.pass ?? true,
            finalized: true,
            item_gates: existing.gate?.itemGates ?? [],
            team_failures: existing.gate?.teamFailures ?? [],
            integration_gate: existing.integrationGate ?? null,
            report_path: finalizedReport,
            next_actions: [`Run ${existing.runId} is already finalized${finalizedReport ? ` (report: ${finalizedReport})` : ''}. Nothing to gate; give the user the deliverable and end your turn.`],
          }
        }
        const overrides = (Array.isArray(args.overrides) ? args.overrides : []).map((override) => ({
          itemId: String(override?.item_id ?? ''),
          reason: String(override?.reason ?? '').trim(),
        }))
        for (const override of overrides) if (override.reason.length === 0) throw new Error(`override for "${override.itemId}" needs a reason`)

        let nativeTasks = []
        let members = []
        try {
          nativeTasks = ctx.agentTeams.listTasks(agent).map((task) => ({ id: task.id, status: task.status, revision: task.revision }))
        } catch {
          nativeTasks = []
        }
        try {
          members = (await roster.listMembers(agent)).map((member) => ({
            name: member.name,
            role: member.role,
            status: member.status,
            context: member.context,
            agent: (() => {
              try {
                return ctx.agents.get(member.id)
              } catch {
                return undefined
              }
            })(),
          }))
        } catch {
          members = []
        }

        let gate = null
        let reportPath = null
        let state = await store.mutateState(agent, async (current) => {
          if (current === null) throw new Error('no workflow run exists yet')
          for (const override of overrides) W.findItem(current, override.itemId)
          // Capture token usage (when the Host exposes the token-meter projection)
          // so the gate can enforce budgets and the board can show real numbers.
          const readUsage = tokenUsage?.()
          const usageTeamId = current.teamId ?? store.teamIdOf?.(agent)
          const routingSnapshot = thinkingRouter?.snapshot?.(usageTeamId) ?? null
          const ledger = usageLedger?.entries?.(usageTeamId, current.runId) ?? null
          const usage = computeUsage({ members, read: readUsage, state: current, now, routing: routingSnapshot, metrics: surfaceMetrics, ledger })
          if (routingSnapshot !== null) usage.routing = routingSnapshot
          current.usage = usage
          gate = W.evaluateGates(current, { settings: current.settings, members, nativeTasks, overrides, now })
          // Worktree isolation is only real if reported artifacts actually live
          // in the item's worktree; a report pointing at the shared checkout is
          // a scope violation, not a parallel result.
          if ((current.settings.worktreeIsolation ?? 'off') !== 'off') {
            for (const item of current.items) {
              const worktree = item.git?.worktreePath
              if (typeof worktree !== 'string' || worktree.length === 0 || item.report === null || item.report === undefined) continue
              const files = Array.isArray(item.report.files) ? item.report.files : []
              const missing = files.filter((file) => {
                try {
                  return !fs.existsSync(path.resolve(worktree, W.normalizePath(file)))
                } catch {
                  return true
                }
              })
              if (missing.length === 0) continue
              const itemGate = gate.itemGates.find((entry) => entry.id === item.id)
              if (itemGate !== undefined) {
                itemGate.pass = false
                itemGate.failures.push(`reported files missing from the item worktree: ${missing.join(', ')}`)
                gate.pass = false
              }
            }
          }
          const tokenTotal = (totals) => ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'].reduce((sum, key) => sum + (Number.isFinite(totals?.[key]) ? totals[key] : 0), 0)
          const budget = { perMember: current.settings.tokenBudgetPerMember, perRun: current.settings.tokenBudgetPerRun }
          if (budget.perMember > 0) {
            for (const [name, totals] of Object.entries(usage.members)) {
              const used = tokenTotal(totals)
              if (used > budget.perMember) {
                gate.pass = false
                gate.teamFailures.push(`member "${name}" used ${used} tokens (budget ${budget.perMember})`)
              }
            }
          }
          if (budget.perRun > 0 && tokenTotal(usage.totals) > budget.perRun) {
            gate.pass = false
            gate.teamFailures.push(`run used ${tokenTotal(usage.totals)} tokens (budget ${budget.perRun})`)
          }
          current.gate = gate
          current.updatedAt = now
          if (typeof orchestrator?.metricsSnapshot === 'function') {
            current.orchestratorMetrics = orchestrator.metricsSnapshot()
          }
          if (args.finalize === true && !gate.pass) {
            W.appendEvent(current, { at: now, type: 'gate/failed', actor: membership.name, detail: `${gate.itemGates.filter((entry) => !entry.pass).length} item gate(s) failed` })
          }
          return current
        })

        if (args.finalize === true && gate.pass) {
          // Run post-merge integration verification outside the state lock so
          // teammates and status checks are never blocked for the configured
          // integration timeout.
          const integration = await runIntegrationVerify({
            cwd: store.workingDir(agent),
            state,
            cacheFile: settings.writeArtifacts === false ? null : (store.verifyCachePath?.(agent) ?? null),
            signal: exec?.signal ?? null,
          })
          state = await store.mutateState(agent, async (current) => {
            if (current === null) throw new Error('no workflow run exists yet')
            if (integration.skipped !== true) {
              const integrationGate = toIntegrationGateRecord(integration)
              current.integrationGate = integrationGate
              gate.integration = integrationGate
              if (!integration.ok) {
                const failureDetail = integration.summary || integration.error || 'integration verification failed'
                gate.pass = false
                gate.teamFailures.push(`integration gate failed: ${failureDetail}`)
                W.appendEvent(current, { at: now, type: 'gate/integration-failed', actor: membership.name, detail: failureDetail })
              } else {
                W.appendEvent(current, {
                  at: now,
                  type: 'gate/integration-passed',
                  actor: membership.name,
                  detail: `${integrationGate.results.length} command(s) passed (${integrationGate.durationMs}ms)`,
                })
              }
              if ((integrationGate.cacheHits ?? 0) > 0) {
                W.appendEvent(current, { at: now, type: 'verify/cache-hit', actor: 'host', detail: `integration ${integrationGate.cacheHits} command(s)` })
              }
            }
            if (gate.pass) {
              for (const override of overrides) {
                const item = W.findItem(current, override.itemId)
                item.overrideReason = override.reason
              }
              current.gate = gate
              current.updatedAt = now
              current.phase = W.RUN_PHASE.FINALIZED
              current.finalizedAt = now
              const markdown = renderReportMarkdown(current, gate)
              reportPath = await store.writeArtifact(agent, `teams/${store.teamIdOf(agent)}/report.md`, markdown)
              current.artifacts = { ...(current.artifacts ?? {}), reportPath }
              W.appendEvent(current, { at: now, type: 'run/finalized', actor: membership.name, detail: reportPath === null ? 'finalized' : `report at ${reportPath}` })
            } else {
              current.gate = gate
              current.updatedAt = now
              W.appendEvent(current, { at: now, type: 'gate/failed', actor: membership.name, detail: `${gate.itemGates.filter((entry) => !entry.pass).length} item gate(s) failed` })
            }
            if (typeof orchestrator?.metricsSnapshot === 'function') {
              current.orchestratorMetrics = orchestrator.metricsSnapshot()
            }
            return current
          })
        }

        if (args.finalize === true && !gate.pass) {
          const failures = gate.itemGates
            .filter((entry) => !entry.pass)
            .map((entry) => `${entry.id}: ${entry.failures.join('; ')}`)
          throw new Error(`the gate did not pass, so the run was not finalized:\n- ${[...gate.teamFailures, ...failures].join('\n- ')}\nFix the causes, or accept specific items with an override reason.`)
        }
        if (args.finalize === true && gate.pass) {
          // Convergence also closes the shared board: a finalized run leaves no
          // half-open backing task behind for a later reader to misread.
          for (const item of state.items) {
            if (item.taskId === null) continue
            try {
              const task = ctx.agentTeams.getTask(agent, item.taskId)
              if (task.status === 'pending') {
                const claimed = await ctx.agentTeams.updateTask(agent, { taskId: item.taskId, expectedRevision: task.revision, action: 'claim' })
                await ctx.agentTeams.updateTask(agent, { taskId: item.taskId, expectedRevision: claimed.revision, action: 'complete' })
              } else if (task.status === 'in_progress') {
                await ctx.agentTeams.updateTask(agent, { taskId: item.taskId, expectedRevision: task.revision, action: 'complete' })
              }
            } catch {
              /* finalize already succeeded; task cleanup is best effort */
            }
          }
          const cwd = store.workingDir(agent)
          await autoCleanupRunWorktrees({ cwd, state, agent, store }).catch(() => {})
          await pruneOrphanWorktrees({ cwd, state }).catch(() => null)
          state = (await store.readState(agent)) ?? state
        }
        if (args.finalize === true && gate.pass && W.isLeadQuiescent(state.settings ?? settings)) concludeTurnIfEnabled(exec, true)
        const overrideArgs = overrides.map((override) => ({ item_id: override.itemId, reason: override.reason }))
        const nextActions =
          args.finalize === true && gate.pass
            ? [`Run finalized. Report: ${reportPath ?? '(artifacts disabled)'}. Give the user the committed deliverable and the verification evidence; do not re-plan.`]
            : gate.pass
              ? [
                  overrideArgs.length === 0
                    ? 'Gate passes. Call team_flow_gate {finalize:true} to converge the run and write the report.'
                    : `Gate passes only with the overrides you supplied, and they are persisted only by a passing finalize. Call team_flow_gate {finalize:true, overrides:${JSON.stringify(overrideArgs)}}.`,
                ]
              : ['Gate does not pass yet. Read item_gates failures and steer the owners/reviewers; do not finalize.']
        return {
          pass: gate.pass,
          finalized: args.finalize === true && gate.pass,
          item_gates: gate.itemGates,
          team_failures: gate.teamFailures,
          integration_gate: state.integrationGate ?? null,
          report_path: reportPath,
          next_actions: nextActions,
        }
      },
    },
    {
      name: 'team_flow_repair',
      description:
        'Lead-only. Repair a stuck item (reopen, reassign owner, or reset_review) with an audited reason.',
      parameters: {
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          action: { type: 'string', enum: ['reopen', 'reassign', 'reset_review'] },
          reason: { type: 'string' },
          owner: { type: 'string', description: 'reassign: new owner name.' },
          reviewer: { type: 'string', description: 'reset_review: reviewer name (optional).' },
        },
        required: ['item_id', 'action', 'reason'],
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          action: { type: 'string' },
          item_status: { type: 'string' },
          notified: { type: 'array', items: { type: 'string' } },
          sync_warnings: { type: 'array', items: { type: 'string' } },
          next_actions: { type: 'array', items: { type: 'string' } },
        },
      }),
      async execute(args, exec) {
        const { agent, membership } = resolveCaller(roster, exec, 'team_flow_repair')
        requireLead(membership, 'team_flow_repair')
        const now = new Date().toISOString()
        const action = String(args.action ?? '')
        if (!['reopen', 'reassign', 'reset_review'].includes(action)) throw new Error('action must be one of reopen / reassign / reset_review')
        const reason = String(args.reason ?? '').trim()
        if (reason.length === 0) throw new Error('every repair needs a reason; it is recorded in the audit trail')
        let outcome = null
        let state = await store.mutateState(agent, async (current) => {
          if (current === null) throw new Error('no workflow run exists yet')
          requireWritableRun(current, 'team_flow_repair')
          const item = W.findItem(current, String(args.item_id ?? ''))
          const entry = { at: now, by: membership.name, action, reason: reason.slice(0, 4000) }
          if (action === 'reopen') {
            item.report = null
            item.reportSeq = W.currentReportSeq(item) + 1
            item.reworkTotal = 0
            item.status = W.ITEM_STATUS.PENDING
            item.approvedAt = null
            item.approvedBy = null
            item.overrideReason = null
            item.archived = false
            item.updatedAt = now
            if (item.git) {
              item.git = {
                ...item.git,
                worktreeMergedAt: null,
                worktreeMergeSha: null,
                worktreeMergeError: null,
                worktreeMergeErrorAt: null,
              }
            }
            for (const review of item.reviews) if (review.status === 'pending') review.status = 'superseded'
            entry.detail = 'report cleared; earlier verdicts invalidated by a new report version'
          } else if (action === 'reassign') {
            const owner = assertMemberName(args.owner, 'owner')
            if (item.status === W.ITEM_STATUS.APPROVED) throw new Error(`item "${item.id}" is approved; reopen it before reassigning`)
            entry.detail = `owner ${item.owner} -> ${owner}`
            item.owner = owner
            if (item.status === W.ITEM_STATUS.ESCALATED) item.status = W.ITEM_STATUS.PENDING
            item.updatedAt = now
          } else {
            const candidate = args.reviewer === undefined ? (W.outstandingReviewers(item)[0] ?? item.reviewers[0]) : args.reviewer
            if (candidate === undefined) throw new Error('reset_review needs a reviewer: the item declares no reviewers and none was given')
            const reviewer = assertMemberName(candidate, 'reviewer')
            for (const review of item.reviews) if (review.status === 'pending') review.status = 'superseded'
            if (!item.reviewers.includes(reviewer)) item.reviewers.push(reviewer)
            const review = W.openReview(item, reviewer, { now, actor: membership.name })
            entry.detail = `round ${review.round} assigned to ${reviewer}`
          }
          item.repairLog = [...(item.repairLog ?? []), entry]
          W.appendEvent(current, { at: now, type: `repair/${action}`, actor: membership.name, detail: `${item.id}: ${reason.slice(0, 160)}` })
          outcome = { item }
          return current
        })
        const item = outcome.item
        const syncWarnings = []
        const notified = []

        if (action === 'reopen') {
          try {
            const task = item.taskId === null ? null : ctx.agentTeams.getTask(agent, item.taskId)
            if (task !== null && task.status === 'completed') {
              await ctx.agentTeams.updateTask(agent, { taskId: item.taskId, expectedRevision: task.revision, action: 'reopen' })
            }
          } catch (error) {
            syncWarnings.push(`backing Team task not reopened: ${error instanceof Error ? error.message : String(error)}`)
          }
          const failure = await sendPeer(
            roster,
            agent,
            item.owner,
            `[HANDOFF] ${item.id} "${item.subject}" was reopened by the Lead for rework.\nReason: ${reason}\nAction: re-read team_flow_status, redo the work inside ${item.writeScopes.join(', ') || 'the declared scope'}, then call team_flow_report again.`,
            exec.signal,
          )
          if (failure === null) notified.push(item.owner)
          else syncWarnings.push(failure)
        } else if (action === 'reassign') {
          try {
            const task = item.taskId === null ? null : ctx.agentTeams.getTask(agent, item.taskId)
            if (task !== null && (task.status === 'pending' || task.status === 'in_progress')) {
              await ctx.agentTeams.updateTask(agent, { taskId: item.taskId, expectedRevision: task.revision, action: 'reassign', owner: item.owner })
            }
          } catch (error) {
            syncWarnings.push(`backing Team task not reassigned: ${error instanceof Error ? error.message : String(error)}`)
          }
          const failure = await sendPeer(
            roster,
            agent,
            item.owner,
            `[HANDOFF] You are now the owner of ${item.id} "${item.subject}".\nReason for reassignment: ${reason}\nAction: call team_flow_status, do the work inside ${item.writeScopes.join(', ') || 'the declared scope'}, then report with team_flow_report.`,
            exec.signal,
          )
          if (failure === null) notified.push(item.owner)
          else syncWarnings.push(failure)
        } else {
          const target = W.pendingReview(item)?.reviewer ?? item.reviewers[0]
          if (!(await isLiveMember(roster, agent, target))) {
            syncWarnings.push(`reviewer "${target}" is not in the roster; spawn it, then reset the review again`)
          } else {
            const failure = await sendPeer(roster, agent, target, await reviewRequestMessageWithHead(state, item, null, item.resolvedReview, { readHead: worktreeHeadReader(store.workingDir(agent)) }), exec.signal)
            if (failure === null) notified.push(target)
            else syncWarnings.push(failure)
          }
        }

        const status = W.buildStatus(state, {
          me: { name: membership.name, role: membership.role },
          role: membership.role,
          settings: state.settings,
          members: [],
          artifacts: {},
        })
        triggerOrchestrator(agent)
        refreshMemberTools?.(agent, 'lead', state)
        if (action === 'reassign') refreshMemberTools?.(agent, item.owner, state)
        else if (action === 'reset_review') refreshMemberTools?.(agent, W.pendingReview(item)?.reviewer ?? null, state)
        return {
          item_id: item.id,
          action,
          item_status: item.status,
          notified,
          sync_warnings: syncWarnings,
          next_actions: status.next_actions,
        }
      },
    },
  ]
}
