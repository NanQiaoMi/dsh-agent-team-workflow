/**
 * Shared plan-time preparation and post-lock staffing helpers for `team_flow_plan`
 * (extracted verbatim from `plan-tools.js`, ADR-056).
 */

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
import { discoverVerifyCommands } from '../verify-discovery.js'
import { itemProgressFingerprint } from '../orchestrator/notifications.js'
import {
  assertMemberName,
  formatToolValidationError,
  normalizeItem,
  runHook,
  staffEntries,
} from './shared.js'

/** Format a concise valid-roles hint from `settings.roles` for error messages. */
function formatValidRolesHint(roles) {
  const valid = Object.keys(roles ?? {}).sort()
  return valid.length > 0
    ? `valid roles: ${valid.join(', ')}; or omit role to use default`
    : 'no roles configured; omit role to use default'
}

/**
 * Normalize items, load templates/presets, auto-discover verify commands,
 * validate workers/fastPath, run `taskCreated` hooks, validate/preflight,
 * and fan out reviewers before acquiring the store lock.
 */
export async function preparePlanInputs({ args, exec, agent, membership, settings, store }) {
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
      const hostVerifyOn = (effective.hostVerifyOnReport ?? settings.hostVerifyOnReport) !== false
      if (!hostVerifyOn || !Array.isArray(verifyCommands) || verifyCommands.length === 0) {
        const missing = []
        if (!hostVerifyOn) missing.push('hostVerifyOnReport is off')
        if (!Array.isArray(verifyCommands) || verifyCommands.length === 0) missing.push('gitVerifyCommands is empty')
        throw new Error(`workflow "${workflow.template.name}" has a host-verify stage: configure gitVerifyCommands (or enable autoDiscoverVerifyCommands) and keep hostVerifyOnReport on (${missing.join('; ')}), or plan without workflow.`)
      }
    }
    workflowNotes.push(`workflow "${workflow.template.name}" (${workflow.source}): ${plannedCount} item(s) expanded into ${items.length} stage item(s) (${workflow.template.stages.map((stage) => `${stage.id}:${stage.gate}`).join(' → ')}); stage items must not be rewritten`)
  }
  const roleAssignments = {}
  const poolNames = []
  const poolEntries = (Array.isArray(args.workers) ? args.workers : []).map((entry) => {
    const name = typeof entry === 'string' ? entry.trim() : typeof entry?.name === 'string' ? entry.name.trim() : ''
    const role = typeof entry === 'object' && entry !== null && typeof entry.role === 'string' ? entry.role.trim() : ''
    if (name.length === 0) throw new Error('workers[] entries need a member name (string or { name, role? })')
    assertMemberName(name, 'workers[]')
    if (role.length > 0) {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(role)) throw new Error(`worker role "${role}" is not lower-kebab-case (${formatValidRolesHint(settings.roles)})`)
      if (settings.roles[role] === undefined) throw new Error(`unknown role "${role}" (${formatValidRolesHint(settings.roles)}); configure it under roles in the plugin config`)
      roleAssignments[name] = role
    }
    return { name, role }
  })
  const duplicatePoolNames = []
  for (const entry of poolEntries) {
    if (!poolNames.includes(entry.name)) poolNames.push(entry.name)
    else if (entry.name.length > 0 && !duplicatePoolNames.includes(entry.name)) duplicatePoolNames.push(entry.name)
  }
  if (duplicatePoolNames.length > 0) {
    throw new Error(`workers repeats a member name: ${duplicatePoolNames.join(', ')} (each worker name must be unique)`)
  }
  const fastPathNotes = []
  if (effective.fastPath === true) {
    const verifyCommands = effective.gitVerifyCommands ?? settings.gitVerifyCommands
    const hostVerifyOn = (effective.hostVerifyOnReport ?? settings.hostVerifyOnReport) !== false
    if (!hostVerifyOn || !Array.isArray(verifyCommands) || verifyCommands.length === 0) {
      const missing = []
      if (!hostVerifyOn) missing.push('hostVerifyOnReport is off')
      if (!Array.isArray(verifyCommands) || verifyCommands.length === 0) missing.push('gitVerifyCommands is empty')
      throw new Error(`team_flow_plan fast path needs host verification (${missing.join('; ')}): configure gitVerifyCommands (or enable autoDiscoverVerifyCommands) and keep hostVerifyOnReport on, or plan without preset "fast-path" (valid presets: ${WORKFLOW_PRESET_NAMES.join(', ')}).`)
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

  return {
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
  }
}

/**
 * Render worker/queue/reviewer spawn briefs, perform eager/lazy staffing, record
 * Wave-1 notification marks/timeline dispatches, and build `next_actions`.
 */
export async function staffAndSummarizePlan({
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
}) {
  const providerFor = (role) => {
    const configured = typeof role === 'string' && role.length > 0 ? settings.roles[role]?.provider : undefined
    return typeof configured === 'string' && configured.length > 0 ? configured : settings.freshProvider
  }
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

  return { openItems, workerSpawn, queueSpawn, reviewerSpawn, staffed, handStaffing, nextActions }
}
