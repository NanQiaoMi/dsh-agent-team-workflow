/**
 * Quality-gate and finalization tool: `team_flow_gate`
 * (split from `gate-and-repair-tools.js`, ADR-056).
 */

import fs from 'node:fs'
import path from 'node:path'

import { renderReportMarkdown } from '../protocol.js'
import { concludeTurnIfEnabled } from '../actionable.js'
import { computeUsage } from '../telemetry.js'
import * as W from '../workflow.js'
import {
  autoCleanupRunWorktrees,
  runIntegrationVerify,
  toIntegrationGateRecord,
} from '../worktree-manager.js'
import { pruneOrphanWorktrees } from '../worktree-gc.js'
import {
  jsonOutput,
  requireLead,
  resolveCaller,
} from './shared.js'

export function buildGateTools({ ctx, roster, settings, store, tokenUsage, orchestrator, thinkingRouter, surfaceMetrics = null, usageLedger = null, triggerOrchestrator }) {
  return [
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
  ]
}

export { buildGateTools as buildDomainTools }
