/**
 * Planning tools: team_flow_plan and team_flow_plan_approval (split from
 * plan-and-gate.js, v2.6 PR-9A).
 */

import path from 'node:path'

import { WORKFLOW_PRESET_NAMES, applyWorkflowPreset, isBuiltinWorkflow, runSettings } from '../config.js'
import {
  renderQueueBrief,
  renderReviewerBrief,
  renderWorkerBrief,
  roleGuidance,
} from '../protocol.js'
import { buildWorkspaceQuickMap } from '../workspace-map.js'
import * as W from '../workflow.js'
import { loadWorkflowTemplate } from '../workflow-library.js'
import { autoProvisionWorktrees } from '../worktree-manager.js'
import { concludeTurnIfEnabled } from '../actionable.js'
import { discoverVerifyCommands } from '../verify-discovery.js'
import { pruneOrphanWorktrees } from '../worktree-gc.js'
import { itemProgressFingerprint } from '../orchestrator/notifications.js'
import {
  assertMemberName,
  formatToolValidationError,
  jsonOutput,
  makeRunId,
  normalizeItem,
  requireLead,
  requireRun,
  requireWritableRun,
  resolveCaller,
  runHook,
  sendPeer,
  staffEntries,
  taskDescription,
} from './shared.js'

export function buildDomainTools({ ctx, roster, settings, store, version, tokenUsage, orchestrator, thinkingRouter, refreshMemberTools, surfaceMetrics = null, timeline = null, triggerOrchestrator }) {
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
        const rawItems = Array.isArray(args.items) ? args.items : []
        const normalizedItems = rawItems.map((raw, index) => normalizeItem(raw, index))
        const workflowName = typeof args.workflow === 'string' ? args.workflow.trim() : ''
        let workflow = null
        if (workflowName.length > 0) {
          // Built-in templates (the presets, ADR-043) work with the switch off.
          const custom = settings.customWorkflows === true
          if (!custom && !isBuiltinWorkflow(workflowName)) throw new Error(`team_flow_plan workflow templates are off: set customWorkflows: true in the plugin config, use a built-in template (${WORKFLOW_PRESET_NAMES.join(', ')}), or plan without workflow.`)
          if (typeof args.preset === 'string' && args.preset.trim().length > 0) throw new Error('team_flow_plan takes either preset or workflow, not both.')
          workflow = await loadWorkflowTemplate({ name: workflowName, settings, artifactRoot: store.artifactRoot(agent), custom })
        }
        const presetApplied = applyWorkflowPreset(runSettings(settings), normalizedItems, rawItems, args.preset)
        let effective = presetApplied.settings
        const items = presetApplied.items
        const cwd = store.workingDir(agent)
        const discoveryNotes = []
        let verifyDiscovery = null
        const configuredVerifyCommands = Array.isArray(effective.gitVerifyCommands) ? effective.gitVerifyCommands : []
        if (configuredVerifyCommands.length > 0) {
          effective = { ...effective, verifyCommandsSource: 'configured' }
        } else if (effective.autoDiscoverVerifyCommands === true) {
          verifyDiscovery = await discoverVerifyCommands(cwd)
          if (verifyDiscovery.commands.length > 0) {
            effective = {
              ...effective,
              gitVerifyCommands: [...verifyDiscovery.commands],
              verifyCommandsSource: 'auto-discovered',
            }
            discoveryNotes.push(
              `autoDiscoverVerifyCommands: discovered ${verifyDiscovery.commands.join(', ')} (${verifyDiscovery.runtime})`,
            )
          } else {
            effective = { ...effective, verifyCommandsSource: 'none' }
            discoveryNotes.push(
              `autoDiscoverVerifyCommands: no safe verify runner discovered (${verifyDiscovery.runtime}${verifyDiscovery.reason ? `: ${verifyDiscovery.reason}` : ''}); staying fail-closed`,
            )
          }
        } else {
          effective = { ...effective, verifyCommandsSource: 'none' }
        }
        const workflowNotes = []
        if (workflow !== null && W.isSettingsOnlyTemplate(workflow.template)) {
          // Settings-only (every built-in): tune settings and item defaults, keep items unsplit.
          items.splice(0, items.length, ...W.applyItemDefaults(workflow.template.itemDefaults, items, rawItems))
          effective = { ...effective, ...workflow.template.settings }
          workflowNotes.push(`workflow "${workflow.template.name}" (${workflow.source}): settings only, ${items.length} item(s) kept as planned`)
        } else if (workflow !== null) {
          // Expand before staffing, hooks and validation so every stage item is
          // checked, announced and staffed like a hand-written one (ADR-033).
          if (effective.fastPath === true) throw new Error('team_flow_plan workflow templates cannot run on the fast path; turn fastPath off or plan without workflow.')
          const plannedCount = items.length
          const expanded = W.expandWorkflowTemplate(workflow.template, W.applyItemDefaults(workflow.template.itemDefaults, items, rawItems))
          items.splice(0, items.length, ...expanded.items)
          effective = { ...effective, ...expanded.settings }
          if (W.templateNeedsHostVerify(workflow.template)) {
            const verifyCommands = effective.gitVerifyCommands ?? settings.gitVerifyCommands
            if ((effective.hostVerifyOnReport ?? settings.hostVerifyOnReport) === false || !Array.isArray(verifyCommands) || verifyCommands.length === 0) {
              throw new Error(`workflow "${workflow.template.name}" has a host-verify stage: configure gitVerifyCommands and keep hostVerifyOnReport on.`)
            }
          }
          workflowNotes.push(`workflow "${workflow.template.name}" (${workflow.source}): ${plannedCount} item(s) expanded into ${items.length} stage item(s) (${workflow.template.stages.map((stage) => `${stage.id}:${stage.gate}`).join(' → ')}); stage items must not be rewritten`)
        }
        const roleAssignments = {}
        const poolNames = []
        const poolEntries = (Array.isArray(args.workers) ? args.workers : []).map((entry) => {
          const name = typeof entry === 'string' ? entry.trim() : typeof entry?.name === 'string' ? entry.name.trim() : ''
          const role = typeof entry === 'object' && entry !== null && typeof entry.role === 'string' ? entry.role.trim() : ''
          if (name.length === 0) throw new Error('workers[] entries need a member name')
          assertMemberName(name, 'workers[]')
          if (role.length > 0) {
            if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(role)) throw new Error(`worker role "${role}" is not lower-kebab-case`)
            if (settings.roles[role] === undefined) throw new Error(`unknown role "${role}"; configure it under roles in the plugin config`)
            roleAssignments[name] = role
          }
          return { name, role }
        })
        for (const entry of poolEntries) {
          if (!poolNames.includes(entry.name)) poolNames.push(entry.name)
        }
        if (poolEntries.filter((entry) => entry.name.length > 0).length !== new Set(poolEntries.map((entry) => entry.name)).size) {
          throw new Error('workers repeats a member name')
        }
        const fastPathNotes = []
        if (effective.fastPath === true) {
          const verifyCommands = effective.gitVerifyCommands ?? settings.gitVerifyCommands
          const hostVerifyOn = (effective.hostVerifyOnReport ?? settings.hostVerifyOnReport) !== false
          if (!hostVerifyOn || !Array.isArray(verifyCommands) || verifyCommands.length === 0) {
            throw new Error('team_flow_plan fast path needs host verification: configure gitVerifyCommands and keep hostVerifyOnReport on, or plan without preset "fast-path".')
          }
          const solo = poolNames[0] ?? items.find((entry) => typeof entry.owner === 'string' && entry.owner.length > 0)?.owner ?? 'worker'
          assertMemberName(solo, 'fast-path worker')
          for (const entry of items) {
            entry.owner = solo
            entry.assignment = 'lead'
            entry.reviewers = []
            entry.needsReview = false
          }
          fastPathNotes.push(`fast path: ${items.length} item(s) assigned to ${solo}; a passing host verify (${verifyCommands.join(', ')}) replaces peer review`)
        }
        const providerFor = (role) => {
          const configured = typeof role === 'string' && role.length > 0 ? settings.roles[role]?.provider : undefined
          return typeof configured === 'string' && configured.length > 0 ? configured : settings.freshProvider
        }
        for (const item of items) {
          await runHook('taskCreated', {
            item: { id: item.id, subject: item.subject, role: item.role, owner: item.owner ?? null, assignment: item.assignment, writeScopes: item.writeScopes },
            objective: String(args.objective ?? ''),
            actor: membership.name,
          }, { agent, settings: effective, store, signal: exec?.signal })
        }
        const plan = {
          objective: String(args.objective ?? '').trim(),
          acceptanceCriteria: (Array.isArray(args.acceptance_criteria) ? args.acceptance_criteria : []).map((entry) => String(entry).trim()).filter(Boolean),
          constraints: (Array.isArray(args.constraints) ? args.constraints : []).map((entry) => String(entry).trim()).filter(Boolean),
          items,
        }
        const validation = W.validatePlan(plan, effective)
        const preflight = W.preflightPlan(plan, effective)
        if (workflow !== null) {
          // A read-only workflow stage declares no write scope by design.
          const readOnly = new Set(items.filter((entry) => entry.workflowStage !== undefined && entry.writeScopes.length === 0).map((entry) => entry.id))
          validation.warnings = validation.warnings.filter((warning) => !/^item "(.+)" declares no write scope/.test(warning) || !readOnly.has(warning.match(/^item "(.+)" declares no write scope/)[1]))
        }
        const allErrors = [...new Set([...validation.errors, ...preflight.errors])]
        if (allErrors.length > 0) {
          throw new Error(
            formatToolValidationError({
              tool: 'team_flow_plan',
              reason: `the plan violates the workflow rules:\n- ${allErrors.join('\n- ')}`,
              example: {
                objective: '...',
                acceptance_criteria: ['...'],
                items: [
                  {
                    id: 'W1',
                    subject: '...',
                    owner: 'worker1',
                    reviewers: ['rev1'],
                    write_scopes: ['src/'],
                    definition_of_done: ['...'],
                  },
                ],
              },
            }),
          )
        }

        const fanned = W.fanOutReviewers(items, effective.reviewerFanout)
        if (fanned.added.length > 0) {
          items.splice(0, items.length, ...fanned.items)
          for (const entry of fanned.added) {
            if (roleAssignments[entry.from] !== undefined) roleAssignments[entry.name] = roleAssignments[entry.from]
          }
          validation.warnings.push(`reviewerFanout: added ${fanned.added.map((entry) => `${entry.name} (shares ${entry.from}'s same-wave reviews)`).join(', ')}`)
        }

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

        const openItems = currentItems.filter((item) => item.assignment === 'open')
        const assignedItems = currentItems.filter((item) => item.assignment !== 'open')
        const workerNames = new Set(assignedItems.map((item) => item.owner))
        // Zero-scouting digest: one bounded, read-only map per item (PR-7).
        // Failures stay silent; the brief simply omits the section.
        const workerSpawn = []
        for (const item of assignedItems) {
          const reviewing = currentItems.filter((other) => other.reviewers.includes(item.owner)).map((other) => other.id)
          const workspaceMap = settings.briefContextDigest === false ? '' : await buildWorkspaceQuickMap({ cwd, item }).catch(() => '')
          const brief = renderWorkerBrief(state, item, reviewing, settings.workerContext, { workspaceMap })
          const role = roleAssignments[item.owner] ?? (settings.roles[item.role] === undefined ? '' : item.role)
          workerSpawn.push({
            kind: 'worker',
            item_id: item.id,
            name: brief.name,
            description: brief.description,
            context: brief.context,
            provider: providerFor(role),
            prompt: brief.prompt + roleGuidance(settings, role),
          })
        }
        const queueSpawn = openItems.length === 0 ? [] : poolEntries.map((entry) => {
          const brief = renderQueueBrief(state, entry.name, openItems)
          const role = roleAssignments[entry.name] ?? entry.role ?? ''
          return {
            kind: 'worker-pool',
            name: brief.name,
            description: brief.description,
            context: brief.context,
            provider: providerFor(role),
            prompt: brief.prompt + roleGuidance(settings, role),
          }
        })
        const allReviewers = W.collectReviewers(currentItems)
        const reviewerSpawn = allReviewers
          .filter((reviewer) => reviewer !== 'lead' && !workerNames.has(reviewer) && !poolNames.includes(reviewer))
          .map((reviewer) => {
            const reviewed = currentItems.filter((item) => item.reviewers.includes(reviewer))
            const brief = renderReviewerBrief(state, reviewer, reviewed)
            const role = roleAssignments[reviewer] ?? (settings.roles.reviewer === undefined ? '' : 'reviewer')
            return {
              kind: 'reviewer',
              reviews: reviewed.map((item) => item.id),
              name: brief.name,
              description: brief.description,
              context: brief.context,
              provider: providerFor(role),
              prompt: brief.prompt + roleGuidance(settings, role),
            }
          })
        const autoSpawn = args.auto_spawn === undefined ? settings.autoStaff === true : args.auto_spawn === true
        const effectiveLazy = settings.lazyStaffing || settings.externalReviewGate === 'wave'
        const wave1Ids = new Set(validation.waves[0] ?? [])
        const wave1Workers = new Set(assignedItems.filter((item) => wave1Ids.has(item.id)).map((item) => item.owner))
        const immediateWorkers = effectiveLazy
          ? workerSpawn.filter((entry) => wave1Workers.has(entry.name))
          : workerSpawn
        const deferredEntries = effectiveLazy
          ? [
              ...workerSpawn.filter((entry) => !wave1Workers.has(entry.name)).map((entry) => ({ name: entry.name, kind: 'worker' })),
              ...reviewerSpawn.map((entry) => ({ name: entry.name, kind: 'reviewer' })),
            ]
          : []
        const seenDeferred = new Set()
        const deferred = []
        for (const entry of deferredEntries) {
          if (seenDeferred.has(entry.name)) continue
          seenDeferred.add(entry.name)
          deferred.push(entry)
        }
        const staffInputs = [
          ...immediateWorkers.map((entry) => ({ ...entry, kind: 'worker' })),
          ...queueSpawn.map((entry) => ({ ...entry, kind: 'worker-pool' })),
          ...(effectiveLazy ? [] : reviewerSpawn.map((entry) => ({ ...entry, kind: 'reviewer' }))),
        ]
        const staffed = autoSpawn
          ? await staffEntries({ ctx, roster, agent, entries: staffInputs, settings, signal: exec.signal })
          : { spawned: [], woken: [], skipped: [], failed: [], needs_spawn: staffInputs.map((entry) => ({ name: entry.name, kind: entry.kind, reason: 'auto_staff disabled' })) }
        if (effectiveLazy) {
          staffed.deferred = deferred
        }
        const teamKey = state.teamId ?? store.teamIdOf?.(agent) ?? agent.id
        const staffedNames = new Set([
          ...staffed.spawned.map((entry) => entry.name),
          ...staffed.woken,
        ])
        // `staffEntries` deduplicates by member name and delivers only the first
        // Wave-1 item brief per owner. Mark only those actually-delivered items
        // so any secondary Wave-1 item owned by the same worker stays eligible
        // for immediate orchestrator dispatch once the worker becomes idle (ADR-054).
        const deliveredItemByOwner = new Map()
        for (const entry of immediateWorkers) {
          if (staffedNames.has(entry.name) && !deliveredItemByOwner.has(entry.name)) {
            deliveredItemByOwner.set(entry.name, entry.item_id)
          }
        }
        const boardTeam = store.teamIdOf?.(agent) ?? teamKey
        for (const item of assignedItems) {
          if (wave1Ids.has(item.id) && deliveredItemByOwner.get(item.owner) === item.id) {
            orchestrator?.markNotified?.(teamKey, 'wake-worker', item.owner, item.id, state.rev, itemProgressFingerprint(item))
            timeline?.dispatched?.(boardTeam, item.id)
          }
        }
        const dualRole = allReviewers.filter((reviewer) => workerNames.has(reviewer))
        const leadReviews = allReviewers.includes('lead')
        const reviewerNotes = [
          ...(dualRole.length === 0 ? [] : [`Spawn ${dualRole.join(', ')} once: they own work items and also review, so their review duty is already inside their worker brief.`]),
          ...(leadReviews ? ['The Lead itself reviews at least one item; no extra spawn is needed for that.'] : []),
        ]
        const spawnContexts = [...new Set(workerSpawn.map((entry) => entry.context))].join('/')
        const quietLead = W.isLeadQuiescent(effective)
        // Every member the plan needs was spawned, woken or deferred by the
        // plugin. Repeating "spawn X now" to a quiet Lead only invites a
        // duplicate spawn through a tool the runtime no longer has.
        const fullyStaffed =
          autoSpawn &&
          staffed.needs_spawn.length === 0 &&
          staffed.failed.length === 0 &&
          !(openItems.length > 0 && queueSpawn.length === 0)
        const handStaffing = !(quietLead && fullyStaffed)
        const nextActions = [
          ...(staffed.spawned.length > 0 || staffed.woken.length > 0
            ? [`Team staffed automatically: spawned ${staffed.spawned.map((entry) => `${entry.name}(${entry.kind})`).join(', ') || '(none)'}; woke ${staffed.woken.join(', ') || '(none)'}.`]
            : []),
          ...(effectiveLazy && deferred.length > 0
            ? [`Lazy staffing active: deferred ${deferred.map((entry) => `${entry.name}(${entry.kind})`).join(', ')} until unblocked or awaiting review.`]
            : []),
          ...(staffed.needs_spawn.length > 0
            ? [`Capacity limit: ${staffed.needs_spawn.map((entry) => entry.name).join(', ')} need manual handling (${staffed.needs_spawn[0].reason}).`]
            : []),
          ...(staffed.failed.length > 0
            ? [`Staffing failures: ${staffed.failed.map((entry) => `${entry.name}: ${entry.error}`).join('; ')}`]
            : []),
          ...(handStaffing && workerSpawn.length > 0
            ? [`Spawn wave 1 owners now: ${(validation.waves[0] ?? []).filter((id) => assignedItems.some((item) => item.id === id)).join(', ') || '(none)'}. Pass each returned spawn prompt verbatim with spawn_teammate and its own context value (${spawnContexts || settings.workerContext}).`]
            : []),
          ...(openItems.length === 0 || !handStaffing
            ? []
            : [queueSpawn.length > 0
                ? `Open queue: ${openItems.map((item) => item.id).join(', ')}. Spawn the worker pool (${poolNames.join(', ')}) with the returned queue prompts and let them claim items with team_flow_work {action:"claim"}; do not assign by hand.`
                : `Open queue: ${openItems.map((item) => item.id).join(', ')}. Spawn workers yourself (pass workers:[...] next time for ready-made queue prompts) and tell them to claim with team_flow_work {action:"claim"}.`]),
          ...(handStaffing && reviewerSpawn.length > 0 ? [`Spawn reviewers upfront so review notifications can reach them: ${reviewerSpawn.map((entry) => entry.name).join(', ')}.`] : []),
          ...(handStaffing ? reviewerNotes : reviewerNotes.filter((note) => !note.startsWith('Spawn '))),
          quietLead
            ? 'Then end your turn: the orchestrator dispatches, wakes and nudges members and messages you only when a decision is needed. Do not poll with wait_agent or team_flow_status, and do not do the workers\' edits yourself.'
            : 'Then call wait_agent and re-read team_flow_status after each change; do not do the workers\' edits yourself.',
          ...validation.warnings,
          ...preflight.warnings,
        ]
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
    {
      name: 'team_flow_plan_approval',
      description:
        'Plan-first workflow: owner submits item plan; Lead or peer approver approves or rejects.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['submit', 'approve', 'reject', 'status'] },
          item_id: { type: 'string' },
          plan: {
            type: 'object',
            properties: {
              steps: { type: 'array', items: { type: 'string' } },
              files: { type: 'array', items: { type: 'string' } },
              risks: { type: 'array', items: { type: 'string' } },
            },
            description: 'submit: implementation plan.',
          },
          reason: { type: 'string', description: 'reject rationale or optional approve note.' },
        },
        required: ['action', 'item_id'],
        additionalProperties: false,
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          action: { type: 'string' },
          item_id: { type: 'string' },
          plan: {},
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['action', 'item_id'],
      }),
      async execute(args, exec) {
        const { agent, membership } = resolveCaller(roster, exec, 'team_flow_plan_approval')
        const action = String(args.action ?? '')
        const itemId = String(args.item_id ?? '')
        const now = new Date().toISOString()
        const warnings = []
        if (action === 'status') {
          const state = await requireRun(store, agent, 'team_flow_plan_approval')
          const item = W.findItem(state, itemId)
          return { action, item_id: item.id, plan: item.plan ?? null, warnings }
        }
        let plan = null
        await store.mutateState(agent, (current) => {
          if (current === null) throw new Error('no workflow run exists yet')
          requireWritableRun(current, 'team_flow_plan_approval')
          if (action === 'submit') {
            plan = W.submitPlan(current, {
              itemId,
              by: membership.name,
              plan: args.plan,
              autoApprove: current.settings.autoApprovePlan === true,
              now,
            })
            return current
          }
          if (action === 'approve' || action === 'reject') {
            const item = W.findItem(current, itemId)
            const approver = current.settings.planApprover === 'peer' ? item.reviewers[0] ?? 'lead' : 'lead'
            if (membership.role !== 'lead' && membership.name !== approver) {
              throw new Error(`item "${item.id}" plans are approved by "${approver}", not "${membership.name}"`)
            }
            plan = W.decidePlan(current, { itemId: item.id, by: membership.name, accept: action === 'approve', reason: args.reason, now })
            return current
          }
          throw new Error(`unknown team_flow_plan_approval action "${action}"`)
        })
        if (action === 'submit' && plan !== null && plan.status === 'pending') {
          refreshMemberTools?.(agent, 'lead', null)
          const failure = await sendPeer(roster, agent, 'lead', `[PLAN] ${membership.name} submitted a plan for ${itemId}: ${plan.steps.length} step(s); approve with team_flow_plan_approval {action:"approve", item_id:"${itemId}"}.`, exec.signal)
          if (failure !== null) warnings.push(failure)
        }
        if ((action === 'approve' || action === 'reject') && plan !== null) refreshMemberTools?.(agent, 'lead', null)
        return { action, item_id: itemId, plan, warnings }
      },
    },
  ]
}
