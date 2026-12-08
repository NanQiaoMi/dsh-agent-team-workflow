/**
 * Agent Team Workflow — a Cordis Host plugin for DeepSeek Harness.
 *
 * It layers a standard, injected multi-agent workflow on top of the shipped
 * Agent Teams runtime (`ctx.agentTeams`, with member identity, messaging and
 * staffing resolved through `lib/roster.js` over `ctx.subagents`) instead of
 * replacing it:
 *
 *   plan → parallel independent execution → mutual review → quality gates → converge
 *
 * Three things are added to every Team member:
 *   1. an injected protocol section in the system prompt (the "injection");
 *   2. the workflow tools that make each phase transition auditable;
 *   3. a persisted run board under `<cwd>/.agentteam/` acting as a blackboard.
 *
 * Tooling is installed in the exact Agent scope of each Team member, following
 * the same per-Agent lifecycle the shipped Team tools use, so a non-Team
 * subagent never sees the workflow tools.
 */

import { resolveSettings, WORKFLOW_VERSION } from './lib/config.js'
import { createStore } from './lib/store.js'
import { createRoster } from './lib/roster.js'
import { buildPolicy } from './lib/protocol.js'
import { buildTools } from './lib/tools.js'
import { registerDashboardRoute } from './lib/dashboard-route.js'
import { registerMemberRoute } from './lib/member-route.js'
import { registerWorkflowRoute } from './lib/workflow-route.js'
import { registerHistoryRoute } from './lib/history-route.js'
import { createRunHistoryRecorder } from './lib/run-history.js'
import { summarizeTranscript } from './lib/transcript.js'
import { installToolSandbox } from '../tool-guard-kit/index.js'
import { teamSubjectResolver } from './lib/tool-guard.js'
import { scopeGuardReason } from './lib/scope-guard.js'
import { createOrchestrator } from './lib/orchestrator.js'
import { filterToolsByRole, resolveAllowedToolNames, resolveFullRoleToolNames } from './lib/tool-matrix.js'
import { createThinkingRouter } from './lib/thinking-router.js'
import { computeUsage, createUsageLedger } from './lib/telemetry.js'
import { createTimelineRecorder, tokenTotalOf } from './lib/timeline.js'
import { pendingReviewFor } from './lib/workflow.js'
import { resolveMemberRole } from './lib/member-role.js'

export const name = 'agent-team-workflow'

/** Services this plugin needs; the plugin stays inactive without Agent Teams. */
export const inject = ['agents', 'agentTeams', 'subagents', 'tools', 'systemPrompt', 'workingDirectory']

const VERSION = '2.0.0'

/** Shared tool list, built once per plugin instance. */
export function apply(ctx, config = {}) {
  const settings = resolveSettings(config)
  const roster = createRoster({ ctx })
  // Efficiency timeline (docs/45 B4) and live usage capture (ADR-054):
  // buffered observations folded into the next commit with zero extra writes.
  let timeline = null
  let foldLiveUsage = null
  const store = createStore({
    ctx,
    roster,
    settings,
    decorate: (agent, previous, next) => {
      if (settings.boardEfficiencyTimeline !== false) timeline?.apply(store.teamIdOf(agent), previous, next)
      if (settings.persistLiveUsage !== false) foldLiveUsage?.(agent, next)
    },
  })

  // Optional seam: query model reasoning capabilities from Host LLM runtime.
  let resolveModelInfoFn = null
  ctx.inject(['llm'], (scope) => {
    resolveModelInfoFn = (provider, model, signal) => scope.llm.resolveModelInfo(provider, model, signal)
    scope.effect(() => () => {
      resolveModelInfoFn = null
    }, 'agent-team-workflow: llm capability seam')
  })

  // Prefix-stable tool surface (docs/evidence/dsh-capability-probes.md, Probe-3/4).
  // `defer`/`stable` register the role's whole matrix once per member so the
  // prompt tool block never changes between turns; `dynamic` keeps the
  // stage-pruned surface. Mutations are counted for the run report.
  const surfaceStrategy = settings.toolSurfaceStrategy
  const surfaceMetrics = { toolSurfaceMutations: 0, surfaceStrategy }

  // Per-member token ledger: the Host projection is only readable while a
  // session is live, so members are sampled on every status transition and
  // right before disposal; usage capture merges these samples (P0).
  const usageLedger = createUsageLedger()
  const ledgerKeys = new Map()
  const teamRoots = new Map()
  const disposedLeadTeams = new Set()
  const sampleUsage = (agent) => {
    if (agent === null || agent === undefined) return
    let key = null
    try {
      const membership = roster.tryMembership(agent)
      if (membership !== undefined) {
        let runId = null
        try {
          runId = store.peekCachedState?.(agent)?.runId ?? null
        } catch {
          runId = null
        }
        const teamId = store.teamIdOf(agent)
        key = { teamId, runId, member: { name: membership.name, role: membership.role } }
        ledgerKeys.set(agent.id, key)
        if (membership.role === 'lead' || membership.root) teamRoots.set(teamId, membership.root ?? agent)
      }
    } catch {
      key = null
    }
    key = key ?? ledgerKeys.get(agent.id) ?? null
    if (key === null) return
    usageLedger.sample(key.teamId, key.runId, key.member, agent, tokenUsage)
  }
  if (settings.boardEfficiencyTimeline !== false) {
    timeline = createTimelineRecorder({
      tokensTotal: (teamId, runId) => usageLedger.entries(teamId, runId ?? null).reduce((sum, entry) => sum + tokenTotalOf(entry.totals), 0),
    })
  }
  const recordStatus = (agent, status) => {
    if (timeline === null) return
    const key = ledgerKeys.get(agent?.id)
    if (key !== undefined) timeline.memberStatus(key.teamId, key.member, status)
  }

  const thinkingRouter = createThinkingRouter({
    ctx,
    roster,
    store,
    settings,
    resolveModelInfo: () => resolveModelInfoFn,
    tokenUsage: () => tokenUsage,
    usageLedger,
  })
  const buildLiveUsageSnapshot = (agent, state) => {
    if (!state || typeof state !== 'object') return null
    const teamId = state.teamId ?? store.teamIdOf(agent)
    const liveMembers = []
    const seen = new Set()
    for (const candidate of [...(ctx.agents?.list?.() ?? []), ...installed.keys()]) {
      if (!candidate || seen.has(candidate)) continue
      seen.add(candidate)
      const membership = roster.tryMembership(candidate)
      if (membership === undefined) continue
      if (store.teamIdOf(candidate) !== teamId) continue
      sampleUsage(candidate)
      liveMembers.push({ name: membership.name, role: membership.role, agent: candidate })
    }
    const ledger = usageLedger.entries(teamId, state.runId)
    const routing = thinkingRouter?.snapshot?.(teamId) ?? null
    const usage = computeUsage({ members: liveMembers, read: tokenUsage, state, routing, metrics: surfaceMetrics, ledger })
    if (Object.keys(usage.members).length === 0) return null
    if (routing !== null) usage.routing = routing
    return usage
  }
  foldLiveUsage = (agent, next) => {
    if (!next || typeof next !== 'object') return
    if (next.phase === 'finalized' && next.usage) return
    const snapshot = buildLiveUsageSnapshot(agent, next)
    if (snapshot !== null) next.usage = snapshot
  }
  const flushTeamUsage = (agent) => {
    if (settings.persistLiveUsage === false || !agent) return
    const cached = store.peekCachedState?.(agent)
    if (!cached || cached.phase === 'finalized') return
    const snapshot = buildLiveUsageSnapshot(agent, cached)
    if (snapshot !== null) store.flushUsageSync?.(agent, snapshot)
  }
  const flushAllLiveUsage = () => {
    if (settings.persistLiveUsage === false) return
    for (const agent of installed.keys()) sampleUsage(agent)
    for (const rootAgent of teamRoots.values()) flushTeamUsage(rootAgent)
  }
  // Cross-run history (ADR-037): one summary line per ended run.
  const runHistory = createRunHistoryRecorder({
    store,
    settings,
    routing: (teamId) => thinkingRouter?.snapshot?.(teamId) ?? null,
    ledger: (teamId, runId) => usageLedger.entries(teamId, runId ?? null),
    logger: ctx.logger,
  })
  ctx.effect(() => {
    const offState = store.subscribe(runHistory.record)
    const offEnded = store.onRunEnded(runHistory.record)
    return () => {
      offState()
      offEnded()
    }
  }, 'agent-team-workflow: run history recorder')
  const orchestrator = createOrchestrator({ ctx, roster, store, settings, tokenUsage: () => tokenUsage, thinkingRouter, surfaceMetrics, usageLedger, timeline })
  const installed = new Map()

  const computeDuties = (membership, state) => {
    const duties = []
    if (!state || !Array.isArray(state.items)) return duties
    const isReviewer = state.items.some((item) =>
      (Array.isArray(item.reviewers) && item.reviewers.some((r) => (typeof r === 'string' ? r : r?.name) === membership.name)) ||
      pendingReviewFor(item, membership.name) !== null ||
      (Array.isArray(item.reviewRequests) && item.reviewRequests.some((req) => req?.status === 'open' && req?.reviewer === membership.name)),
    )
    if (isReviewer) duties.push('reviewer')
    const isImplementer = state.items.some((item) => item.owner === membership.name)
    if (isImplementer) duties.push('implementer')
    return duties
  }

  /**
   * The role used for protocol text and the tool matrix. The runtime reports
   * every member as `teammate`, so the board decides (lib/member-role.js):
   * explicit assignment, then owned items, then reviewer duty.
   * @param membership - Team identity `{ name, role }`.
   * @param state - cached run state, or null.
   * @returns the effective role name.
   */
  const roleOf = (membership, state) => resolveMemberRole(membership, state)

  let tools = []

  const syncAgentTools = (agent, stateHint = null) => {
    const entry = installed.get(agent)
    if (!entry) {
      maybeInstall(agent)
      return
    }
    const membership = roster.tryMembership(agent)
    if (membership === undefined) return
    // `defer` installs the whole role surface once: there is nothing to
    // reconcile, so no state read or registration happens on refresh.
    if (surfaceStrategy === 'defer') return
    let state = stateHint
    if (!state) {
      try {
        state = typeof store.peekCachedState === 'function' ? store.peekCachedState(agent) : store.cachedState(agent)
      } catch {
        state = null
      }
    }
    const duties = computeDuties(membership, state)
    // The role is fixed at install (it also chose the prompt policy); duties
    // picked up later only add tools, they never switch the base matrix.
    const memberRole = entry.role ?? roleOf(membership, state)
    const allowedNames = resolveAllowedToolNames({
      role: memberRole,
      duties,
      settings,
      preset: state?.preset ?? null,
      state,
      memberName: membership.name,
    })
    const targetTools = filterToolsByRole(tools, allowedNames)
    const targetNames = new Set(targetTools.map((def) => def.name))
    if (surfaceStrategy === 'stable') {
      // Add-only: a wider duty set may introduce a tool, but nothing is ever
      // removed, so the cached prefix only ever grows at its tail.
      for (const def of targetTools) {
        if (entry.toolDisposers.has(def.name)) continue
        entry.toolDisposers.set(def.name, agent.ctx.tools.register(def))
        surfaceMetrics.toolSurfaceMutations += 1
      }
      return
    }
    for (const [name, dispose] of entry.toolDisposers) {
      if (targetNames.has(name)) continue
      dispose()
      entry.toolDisposers.delete(name)
      surfaceMetrics.toolSurfaceMutations += 1
    }
    for (const def of targetTools) {
      if (entry.toolDisposers.has(def.name)) continue
      entry.toolDisposers.set(def.name, agent.ctx.tools.register(def))
      surfaceMetrics.toolSurfaceMutations += 1
    }
  }

  let scopeGuardInstalled = false
  const ensureScopeGuard = () => {
    if (scopeGuardInstalled) return
    scopeGuardInstalled = true
    ctx.effect(
      () => ctx.tools.guard((exec) => scopeGuardReason(exec, roster, store, settings)),
      'agent-team-workflow.scopeGuard()',
    )
  }

  const refreshMemberTools = (callerAgent, memberName = null, stateHint = null) => {
    try {
      if (stateHint?.settings?.enforceWriteScopes === true) ensureScopeGuard()
      const callerMembership = roster.tryMembership(callerAgent)
      if (!callerMembership) return
      const seen = new Set()
      const candidates = [...(ctx.agents?.list?.() ?? []), ...installed.keys()]
      for (const targetAgent of candidates) {
        if (!targetAgent || seen.has(targetAgent)) continue
        seen.add(targetAgent)
        const targetMembership = roster.tryMembership(targetAgent)
        if (!targetMembership) continue
        const sameTeam =
          targetMembership.root === callerMembership.root ||
          (callerMembership.root?.id && targetMembership.root?.id === callerMembership.root.id)
        if (!sameTeam) continue
        if (memberName !== null && targetMembership.name !== memberName) continue
        syncAgentTools(targetAgent, stateHint)
      }
    } catch {
      /* best-effort tool refresh */
    }
  }

  tools = buildTools({
    ctx,
    roster,
    settings,
    store,
    version: VERSION,
    tokenUsage: () => tokenUsage,
    orchestrator,
    thinkingRouter,
    refreshMemberTools,
    surfaceMetrics,
    usageLedger,
    timeline,
  })

  // Start autonomous watchdog timer
  orchestrator.startWatchdog()
  ctx.effect(
    () => () => orchestrator.stopWatchdog(),
    'agent-team-workflow.watchdog()',
  )

  // Team mode can be switched on after the Lead already exists, so installation
  // is also retried on every status transition instead of only on agent/created.
  if (typeof ctx.on === 'function') {
    ctx.on('agent/status', ({ agent, status }) => {
      if (!installed.has(agent)) maybeInstall(agent)
      sampleUsage(agent)
      recordStatus(agent, status)
      if (status !== 'idle' && status !== 'error') return
      if (roster.tryMembership(agent) === undefined) return
      orchestrator.scheduleReconcile(agent)
    })
  }

  // Native-tool sandbox: one global guard that only acts on teammates whose
  // role names a tool policy (allow/deny/readOnly). The mechanism lives in the
  // reusable @local/dsh-tool-guard-kit; this plugin binds it to the run board.
  installToolSandbox(ctx, {
    policies: settings.roles,
    resolveSubject: teamSubjectResolver(roster, store),
    failOpen: true,
    auditLimit: 64,
    label: 'agent-team-workflow.toolSandbox()',
  })

  // Runtime write-scope guard: installed eagerly when enabled at plugin level,
  // and lazily via ensureScopeGuard() if a run enables enforceWriteScopes.
  if (settings.enforceWriteScopes) {
    ensureScopeGuard()
  }

  const maybeInstall = (agent) => {
    if (installed.has(agent)) return
    const membership = roster.tryMembership(agent)
    if (membership === undefined) return

    // Inspect cached state to see if member has reviewer/implementer duties in any planned item
    let state = null
    try {
      state = typeof store.peekCachedState === 'function' ? store.peekCachedState(agent) : store.cachedState(agent)
    } catch {
      /* cachedState is best-effort */
    }
    if (state?.settings?.enforceWriteScopes === true) ensureScopeGuard()
    const duties = computeDuties(membership, state)
    const memberRole = roleOf(membership, state)
    const policy = buildPolicy(settings, memberRole)

    const allowedNames = resolveAllowedToolNames({
      role: memberRole,
      duties,
      settings,
      preset: state?.preset ?? null,
      state,
      memberName: membership.name,
    })
    // Prefix-stable strategies register the role's full surface once. Tools the
    // member cannot use yet are deferred (schema not loaded) instead of being
    // removed and re-added later, which would invalidate the prompt cache.
    const fullNames = surfaceStrategy === 'dynamic'
      ? allowedNames
      : resolveFullRoleToolNames({ role: memberRole, settings })
    const scopedTools = filterToolsByRole(tools, fullNames).map((definition) =>
      surfaceStrategy === 'defer' && allowedNames !== null && !allowedNames.has(definition.name)
        ? { ...definition, deferLoading: true }
        : definition,
    )

    const { dispose, toolDisposers } = install(agent, ctx, { settings, tools: scopedTools, store, policy, thinkingRouter })
    installed.set(agent, { dispose, toolDisposers, role: memberRole })
    if (membership.role === 'lead' || membership.root) {
      teamRoots.set(store.teamIdOf(agent), membership.root ?? agent)
    }
    // Warm the prompt-context summary so the first step already sees the run
    // instead of waiting for the member to call a tool. Best effort: a missing
    // or unreadable board is not an installation failure.
    void store.readState(agent).catch(() => undefined)
  }

  const disposeEntry = (entry) => {
    if (!entry) return
    entry.dispose?.()
  }

  for (const agent of ctx.agents.list()) maybeInstall(agent)
  ctx.on('agent/created', ({ agent }) => maybeInstall(agent))
  ctx.on('agent/disposed', ({ agent }) => {
    // Disposal fires before the session detaches: last chance to read usage.
    sampleUsage(agent)
    recordStatus(agent, 'disposed')
    const disposedKey = ledgerKeys.get(agent?.id) ?? null
    ledgerKeys.delete(agent?.id)
    if (disposedKey !== null) {
      if (disposedKey.member?.role === 'lead') {
        disposedLeadTeams.add(disposedKey.teamId)
        flushTeamUsage(agent)
      } else if (disposedLeadTeams.has(disposedKey.teamId)) {
        flushTeamUsage(teamRoots.get(disposedKey.teamId) ?? agent)
      }
    }
    disposeEntry(installed.get(agent))
    installed.delete(agent)
    thinkingRouter.clearAgent(agent.id)
  })
  ctx.effect(
    () => () => {
      flushAllLiveUsage()
      for (const entry of installed.values()) disposeEntry(entry)
      installed.clear()
      teamRoots.clear()
      disposedLeadTeams.clear()
      thinkingRouter.dispose()
    },
    'agent-team-workflow.scopedTools()',
  )

  // The live board is served through Connection's authenticated Fetch fence.
  // Profiles without a browser surface (headless runs) simply never get the
  // route, and the Host-side workflow keeps working unchanged.
  // Optional seam: read the token-meter projection when the Host provides it.
  // A missing service leaves usage unknown instead of failing the plugin.
  let tokenUsage = () => null
  ctx.inject(['sessionProjections'], (scope) => {
    const read = (agent) => {
      try {
        const totals = scope.sessionProjections.stateOf(agent.session, 'tokenUsage')
        return totals === null || totals === undefined ? null : { ...totals }
      } catch {
        return null
      }
    }
    tokenUsage = read
    scope.effect(() => () => {
      flushAllLiveUsage()
      tokenUsage = () => null
    }, 'agent-team-workflow: token usage seam')
  })

  // Optional seam: read a teammate's session log for the transcript panel.
  let readSessionEvents = () => null
  ctx.inject(['sessionQuery'], (scope) => {
    readSessionEvents = async (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return null
      const record = await scope.sessionQuery.readSession(sessionId)
      return record === null || record === undefined ? null : record.events ?? null
    }
    scope.effect(() => () => {
      readSessionEvents = () => null
    }, 'agent-team-workflow: session transcript seam')
  })

  ctx.inject(['connection'], (scope) => {
    scope.effect(
      () => registerDashboardRoute({ connection: scope.connection, ctx, roster, store, settings, thinkingRouter, usageLedger }),
      'agent-team-workflow: live board route',
    )
    scope.effect(
      () => registerMemberRoute({
        connection: scope.connection,
        ctx,
        roster,
        store,
        settings,
        transcript: async (sessionId, options) => {
          const events = await readSessionEvents(sessionId)
          if (events === null) return null
          return summarizeTranscript(events, options)
        },
      }),
      'agent-team-workflow: member view route',
    )
    scope.effect(
      () => registerWorkflowRoute({ connection: scope.connection, ctx, roster, store, settings }),
      'agent-team-workflow: workflow catalogue route',
    )
    scope.effect(
      () => registerHistoryRoute({ connection: scope.connection, ctx, roster, store, settings }),
      'agent-team-workflow: run history route',
    )
  })

  ctx.logger?.info?.(`agent-team-workflow ${VERSION} applied (policy=${settings.injectPolicy}, artifacts=${settings.artifactsDir})`)
}

/**
 * Keep a registry-provided prompt order usable on Hosts that moved or removed
 * the placement key.
 * @param value - value returned by `getSectionOrder` / `getContextOrder`.
 * @param fallback - order to use when the Host has no such placement.
 * @returns a finite order.
 */
function finiteOrder(value, fallback) {
  return Number.isFinite(value) ? value : fallback
}

/**
 * Install the workflow surface in one exact Agent scope.
 * @param agent - exact live Team member.
 * @param ctx - plugin context (root) for shared services.
 * @param options - `{ settings, tools, store, policy }`.
 * @returns `{ dispose, toolDisposers }`; `toolDisposers` is keyed by tool name so
 *   a later refresh can remove a tool the member may no longer use.
 */
function install(agent, ctx, options) {
  const scoped = agent.ctx
  const disposers = []
  const toolDisposers = new Map()
  const register = (disposer) => disposers.push(disposer)
  try {
    if (options.settings.injectPolicy) {
      // Placement keys come from the Host's registry; a Host that does not own
      // `TEAM_POLICY`/`TEAM_IDENTITY` still gets a finite order (both throw on
      // a non-finite one).
      const sectionOrder = finiteOrder(scoped.systemPrompt.getSectionOrder?.('TEAM_POLICY'), 600)
      const contextOrder = finiteOrder(scoped.systemPrompt.getContextOrder?.('TEAM_IDENTITY'), sectionOrder) + 1
      register(
        scoped.systemPrompt.section({
          name: 'team:workflow',
          order: sectionOrder,
          text: options.policy,
        }),
      )
      register(
        scoped.systemPrompt.context({
          name: 'team:workflow-state',
          order: contextOrder,
          required: true,
          text: () => options.store.cachedSummary(agent) ?? '',
        }),
      )
    }
    for (const definition of options.tools) {
      toolDisposers.set(definition.name, scoped.tools.register(definition))
    }
    if (options.thinkingRouter) register(options.thinkingRouter.install(agent))
  } catch (error) {
    for (const dispose of [...toolDisposers.values()].reverse()) dispose()
    for (const dispose of disposers.reverse()) dispose()
    throw error
  }
  return {
    toolDisposers,
    dispose: () => {
      for (const dispose of [...toolDisposers.values()].reverse()) dispose()
      toolDisposers.clear()
      for (const dispose of disposers.reverse()) dispose()
    },
  }
}

export { WORKFLOW_VERSION }
