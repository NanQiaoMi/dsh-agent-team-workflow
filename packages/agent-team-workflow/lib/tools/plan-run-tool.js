/**
 * Run-planning tool: `team_flow_plan` (split from `plan-tools.js`, ADR-056).
 */

import * as W from '../workflow.js'
import { autoProvisionWorktrees } from '../worktree-manager.js'
import { concludeTurnIfEnabled } from '../actionable.js'
import { pruneOrphanWorktrees } from '../worktree-gc.js'
import { preparePlanInputs, staffAndSummarizePlan } from './plan-helpers.js'
import {
  jsonOutput,
  makeRunId,
  requireLead,
  resolveCaller,
  taskDescription,
} from './shared.js'

export function buildPlanRunTools({ ctx, roster, settings, store, orchestrator, refreshMemberTools, timeline = null, triggerOrchestrator }) {
  return [
    {
      name: 'team_flow_plan',
      description:
        'Lead-only. Create a run with scoped items, DoD, deps, and reviewers.',
      parameters: {
        type: 'object',
        properties: {
          objective: { type: 'string' },
          acceptance_criteria: { type: 'array', items: { type: 'string' } },
          constraints: { type: 'array', items: { type: 'string' } },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                subject: { type: 'string' },
                owner: { type: 'string' },
                assignment: { type: 'string', enum: ['lead', 'open'] },
                role: { type: 'string' },
                write_scopes: { type: 'array', items: { type: 'string' } },
                blocked_by: { type: 'array', items: { type: 'string' } },
                definition_of_done: { type: 'array', items: { type: 'string' } },
                needs_review: { type: 'boolean' },
                reviewers: { type: 'array', items: { type: 'string' } },
                evidence_optional: { type: 'boolean' },
                complexity: { type: 'string', enum: ['trivial', 'normal', 'complex'] },
                thinking_tier: { type: 'string', enum: ['off', 'low', 'medium', 'high', 'max', 'inherit'] },
                review_depth: { type: 'string', enum: ['auto', 'light', 'standard', 'deep'] },
                review_profile: { type: 'string', enum: ['auto', 'code', 'security', 'api', 'docs', 'tests', 'refactor'] },
              },
              required: ['subject', 'definition_of_done'],
            },
          },
          workers: {
            type: 'array',
            items: {
              anyOf: [
                { type: 'string' },
                { type: 'object', properties: { name: { type: 'string' }, role: { type: 'string' } }, required: ['name'] },
              ],
            },
          },
          replace: { type: 'boolean' },
          preset: { type: 'string', enum: ['fast-fix', 'feature', 'pr-review', 'deep-audit', 'fast-path'] },
          // Named workflow template (ADR-033); the Lead policy says when to use it.
          workflow: { type: 'string' },
        },
        required: ['objective', 'acceptance_criteria', 'items'],
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          run_id: { type: 'string' },
          phase: { type: 'string' },
          waves: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
          items: { type: 'array', items: {} },
          spawn: { type: 'array', items: {} },
          queue_spawn: { type: 'array', items: {} },
          staffed: {},
          open_queue: { type: 'array', items: { type: 'string' } },
          reviewer_spawn: { type: 'array', items: {} },
          warnings: { type: 'array', items: { type: 'string' } },
          next_actions: { type: 'array', items: { type: 'string' } },
        },
      }),
      async execute(args, exec) {
        const { agent, membership } = resolveCaller(roster, exec, 'team_flow_plan')
        requireLead(membership, 'team_flow_plan')
        const now = new Date().toISOString()
        const {
          workflow,
          presetApplied,
          effective,
          items,
          cwd,
          discoveryNotes,
          verifyDiscovery,
          workflowNotes,
          roleAssignments,
          poolNames,
          poolEntries,
          fastPathNotes,
          plan,
          validation,
          preflight,
        } = await preparePlanInputs({ args, exec, agent, membership, settings, store })

        const outcome = await store.lock(agent, async () => {
          const existing = await store.readState(agent)
          if (existing !== null && args.replace !== true) {
            throw new Error(`run ${existing.runId} already exists (phase ${existing.phase}). Call team_flow_status to resume it, or pass replace:true to archive it and start a new run.`)
          }
          const archivedPaths = []
          if (existing !== null) {
            existing.phase = W.RUN_PHASE.ABORTED
            const saved = await store.writeArtifact(agent, `teams/${store.teamIdOf(agent)}/runs/${existing.runId}.json`, `${JSON.stringify(existing, null, 2)}\n`)
            if (saved !== null) archivedPaths.push(saved)
            store.notifyRunEnded?.(agent, existing)
          }

          // Replacing a run leaves its worktree registrations and temp files
          // behind; clear what is provably stale before the new run starts.
          if (existing !== null && existing.settings?.orphanWorktreeGc !== false) {
            await pruneOrphanWorktrees({ cwd: store.workingDir(agent), state: existing }).catch(() => null)
          }

          const runId = makeRunId(now)
          const state = W.createRun({
            workflowVersion: W.WORKFLOW_VERSION,
            runId,
            teamId: store.teamIdOf(agent),
            // A built-in reached through `workflow` records its preset name too, so
            // everything keyed on the preset (tool pruning, reports) is unchanged.
            preset: presetApplied.preset ?? (workflow?.source === 'builtin' ? workflow.template.name : null),
            objective: plan.objective,
            acceptanceCriteria: plan.acceptanceCriteria,
            constraints: plan.constraints,
            settings: effective,
            items,
            actor: membership.name,
            now,
            artifacts: { statePath: store.statePath(agent), reportPath: null, root: store.describeRoot(agent) },
          })
          state.staffPool = [...poolNames]
          if (workflow !== null) state.workflow = { name: workflow.template.name, source: workflow.source, path: workflow.path, template: workflow.template }

          // Create backing shared tasks in wave order so dependencies exist first.
          const created = []
          const taskIdByItem = new Map()
          try {
            for (const wave of validation.waves) {
              for (const itemId of wave) {
                const item = items.find((candidate) => candidate.id === itemId)
                const blockedBy = item.blockedBy.map((blocker) => taskIdByItem.get(blocker)).filter((value) => typeof value === 'string')
                const task = await ctx.agentTeams.createTask(agent, {
                  subject: item.subject.slice(0, 200),
                  description: taskDescription(state, item).slice(0, 16_384),
                  ...(blockedBy.length === 0 ? {} : { blockedBy }),
                  ...(item.writeScopes.length === 0 ? {} : { writeScopes: item.writeScopes }),
                  signal: exec.signal,
                })
                taskIdByItem.set(item.id, task.id)
                item.taskId = task.id
                created.push(task.id)
              }
            }
          } catch (error) {
            for (const taskId of created.reverse()) {
              try {
                const task = ctx.agentTeams.getTask(agent, taskId)
                await ctx.agentTeams.updateTask(agent, { taskId, expectedRevision: task.revision, action: 'delete' })
              } catch {
                /* rollback is best effort */
              }
            }
            throw new Error(`could not create the backing Team tasks: ${error instanceof Error ? error.message : String(error)}`)
          }
          for (const item of items) {
            item.createdAt = now
            item.updatedAt = now
          }
          W.appendEvent(state, { at: now, type: 'run/tasks-created', actor: membership.name, detail: `${created.length} backing task(s)` })
          if (verifyDiscovery !== null && verifyDiscovery.commands.length > 0) {
            W.appendEvent(state, {
              at: now,
              type: 'run/verify-discovered',
              actor: 'host',
              detail: `auto-discovered (${verifyDiscovery.runtime}): ${verifyDiscovery.commands.join(', ')}`,
            })
          }
          await store.writeState(agent, state)

          // Only after the new board is durable may the archived run's tasks be
          // removed. Retried in passes because the board refuses to delete a
          // blocker that still has dependents.
          if (existing !== null) {
            let pendingTasks = existing.items.map((item) => item.taskId).filter((taskId) => typeof taskId === 'string')
            for (let pass = 0; pass < 4 && pendingTasks.length > 0; pass += 1) {
              const remaining = []
              for (const taskId of pendingTasks) {
                try {
                  const task = ctx.agentTeams.getTask(agent, taskId)
                  if (task.status === 'deleted') continue
                  await ctx.agentTeams.updateTask(agent, { taskId, expectedRevision: task.revision, action: 'delete' })
                } catch {
                  remaining.push(taskId)
                }
              }
              if (remaining.length === pendingTasks.length) break
              pendingTasks = remaining
            }
          }
          return { state, archivedPaths }
        })
        let state = outcome.state
        const archived = outcome.archivedPaths

        // Auto-provision worktrees if enabled
        await autoProvisionWorktrees({ cwd, state, agent, store }).catch(() => {})
        state = (await store.readState(agent)) ?? state
        const currentItems = Array.isArray(state?.items) ? state.items : items

        const {
          openItems,
          workerSpawn,
          queueSpawn,
          reviewerSpawn,
          staffed,
          handStaffing,
          nextActions,
        } = await staffAndSummarizePlan({
          args,
          exec,
          ctx,
          roster,
          agent,
          settings,
          effective,
          store,
          state,
          currentItems,
          cwd,
          roleAssignments,
          poolEntries,
          poolNames,
          validation,
          preflight,
          orchestrator,
          timeline,
        })
        triggerOrchestrator(agent)
        refreshMemberTools?.(agent, null, state)
        // Nothing left for the Lead to do by hand: end the turn instead of
        // letting it start polling an orchestrated board.
        if (!handStaffing) concludeTurnIfEnabled(exec, true)
        return {
          run_id: state.runId,
          phase: state.phase,
          waves: validation.waves,
          items: currentItems.map((item) => ({ id: item.id, subject: item.subject, owner: item.owner, task_id: item.taskId, reviewers: item.reviewers, write_scopes: item.writeScopes })),
          spawn: workerSpawn,
          queue_spawn: queueSpawn,
          staffed,
          open_queue: openItems.map((item) => item.id),
          reviewer_spawn: reviewerSpawn,
          preflight_warnings: preflight.warnings,
          warnings: [...archived.map((path) => `archived previous run state to ${path}`), ...discoveryNotes, ...fastPathNotes, ...workflowNotes, ...validation.warnings, ...preflight.warnings],
          next_actions: nextActions,
        }
      },
    },
  ]
}

export { buildPlanRunTools as buildDomainTools }
