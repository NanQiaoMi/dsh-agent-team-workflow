/**
 * Adaptive Thinking / Reasoning Effort Router for Agent Teams.
 *
 * Maps workflow semantics (role × stage × item complexity) into concrete
 * provider-validated `reasoningEffort` values via `agent.model.select()` and
 * `ctx.llm.resolveModelInfo`.
 *
 * DSH ≥ 0.2.1-rc.2 fixed a step's provider/model/effort before
 * `agent/request` runs and rejects any waterfall proposal that changes them
 * (`use agent.model.select() before step preparation`). A selection can only be
 * recorded between steps, so the router decides at step boundaries and whenever
 * the run board is committed; `agent/request` is observed for telemetry only.
 * Never invents unsupported efforts and fails open when capability probing is
 * unavailable.
 */

import { createRoster } from './roster.js'
import { computeUsage } from './telemetry.js'
import { mapTierToEffort } from './thinking-effort.js'
import { selectThinkingPlan } from './thinking-plan.js'

export { BUDGET_DOWNGRADE_RATIO, computeBudgetPressure, mapTierToEffort } from './thinking-effort.js'
export { ITEM_COMPLEXITIES, selectThinkingPlan, THINKING_MODES, THINKING_TIERS } from './thinking-plan.js'

const MODEL_CACHE_TTL_MS = 5 * 60_000
const MODEL_CACHE_MAX = 64

/**
 * Create the per-plugin thinking router instance that installs the model
 * selection and telemetry hooks on Team members, caches model capabilities, and
 * tracks telemetry per Team run.
 */
export function createThinkingRouter({ ctx, roster = null, store, settings, resolveModelInfo = () => null, tokenUsage = () => null, usageLedger = null } = {}) {
  roster = roster ?? createRoster({ ctx })
  const modelCache = new Map() // `${provider}:${model}` -> { info, expiresAt }
  const lastDecision = new Map() // agentId -> { teamId, meta } for the next request
  const telemetryByTeam = new Map() // teamId -> Map<memberName, record>

  async function probeModelInfo(provider, model, signal) {
    if (!provider || !model) return null
    try {
      let fn = null
      if (typeof resolveModelInfo === 'function') {
        if (resolveModelInfo.length === 0) {
          const inner = resolveModelInfo()
          if (typeof inner === 'function') fn = inner
          else if (inner && typeof inner.then === 'function') {
            const awaited = await inner
            if (typeof awaited === 'function') fn = awaited
            else return awaited ?? null
          } else if (inner && typeof inner === 'object') {
            return inner
          }
        } else {
          fn = resolveModelInfo
        }
      }
      if (fn !== null) {
        return (await fn(provider, model, signal)) ?? null
      }
      if (typeof ctx?.llm?.resolveModelInfo === 'function') {
        return (await ctx.llm.resolveModelInfo(provider, model, signal)) ?? null
      }
      return null
    } catch (err) {
      ctx?.logger?.debug?.(`[thinking-router] resolveModelInfo(${provider}, ${model}) failed: ${err?.message ?? err}`)
      return null
    }
  }

  async function getCachedModelInfo(provider, model, signal) {
    if (!provider || !model) return null
    const key = `${provider}:${model}`
    const now = Date.now()
    const cached = modelCache.get(key)
    if (cached && cached.expiresAt > now) return cached.info
    const info = await probeModelInfo(provider, model, signal)
    if (info !== null) {
      if (modelCache.size >= MODEL_CACHE_MAX) {
        const oldest = modelCache.keys().next().value
        if (oldest !== undefined) modelCache.delete(oldest)
      }
      modelCache.set(key, { info, expiresAt: now + MODEL_CACHE_TTL_MS })
    }
    return info
  }

  function record(teamId, memberName, meta) {
    if (!teamId || !memberName) return
    let teamMap = telemetryByTeam.get(teamId)
    if (!teamMap) {
      teamMap = new Map()
      telemetryByTeam.set(teamId, teamMap)
    }
    const prev = teamMap.get(memberName) ?? {
      member: memberName,
      role: meta.role ?? 'implementer',
      provider: meta.provider ?? null,
      model: meta.model ?? null,
      requestedTier: meta.requestedTier ?? 'inherit',
      resolvedEffort: meta.resolvedEffort ?? null,
      stage: meta.stage ?? null,
      reason: meta.reason ?? null,
      budgetDowngraded: meta.budgetDowngraded === true,
      itemId: meta.itemId ?? null,
      calls: 0,
      byEffort: {},
      switches: 0,
      updatedAt: null,
    }
    const effortBucket = meta.resolvedEffort ?? 'default'
    const byEffort = { ...prev.byEffort, [effortBucket]: (prev.byEffort[effortBucket] ?? 0) + 1 }
    // Each provider/model/effort change reprices the cached prompt prefix.
    const nextProvider = meta.provider ?? prev.provider
    const nextModel = meta.model ?? prev.model
    const nextEffort = meta.resolvedEffort ?? null
    const switched =
      prev.calls > 0 &&
      (nextProvider !== prev.provider || nextModel !== prev.model || nextEffort !== prev.resolvedEffort)
    teamMap.set(memberName, {
      member: memberName,
      role: meta.role ?? prev.role,
      provider: nextProvider,
      model: nextModel,
      requestedTier: meta.requestedTier ?? prev.requestedTier,
      resolvedEffort: nextEffort,
      stage: meta.stage ?? prev.stage,
      reason: meta.reason ?? prev.reason,
      budgetDowngraded: meta.budgetDowngraded === true,
      itemId: meta.itemId ?? null,
      calls: prev.calls + 1,
      byEffort,
      switches: (Number.isInteger(prev.switches) ? prev.switches : 0) + (switched ? 1 : 0),
      updatedAt: new Date().toISOString(),
    })
  }

  function snapshot(teamId) {
    const teamMap = telemetryByTeam.get(teamId)
    if (!teamMap || teamMap.size === 0) return null
    const result = {}
    for (const [name, entry] of teamMap.entries()) {
      result[name] = { ...entry, byEffort: { ...entry.byEffort } }
    }
    return result
  }

  function clearAgent(agentId) {
    if (agentId) lastDecision.delete(agentId)
  }

  function clearCache() {
    modelCache.clear()
    lastDecision.clear()
  }

  /** @returns the Host-recorded selection for one Agent, or null when unusable. */
  function readSelection(agent) {
    try {
      const current = agent?.model?.current?.()
      if (current === null || current === undefined) return null
      if (typeof current.provider !== 'string' || current.provider.length === 0) return null
      if (typeof current.model !== 'string' || current.model.length === 0) return null
      return current
    } catch {
      return null
    }
  }

  /** @returns the token-budget usage sample the router reasons about, or null. */
  async function usageFor({ membership, agent, state, effectiveSettings }) {
    if (!(effectiveSettings?.tokenBudgetPerRun > 0) || typeof tokenUsage !== 'function') return null
    try {
      const inner = tokenUsage.length === 0 ? tokenUsage() : tokenUsage
      if (inner && typeof inner === 'object') return inner
      if (typeof inner !== 'function') return null
      const rawMembers = (await roster?.listMembers?.(membership.root ?? agent)) ?? []
      const members = rawMembers.length > 0
        ? rawMembers.map((m) => ({ name: m.name, role: m.role, agent: m.agent ?? (m.session ? { session: m.session } : agent) }))
        : [{ name: membership.name, role: membership.role, agent }]
      const ledger = state?.teamId ? (usageLedger?.entries?.(state.teamId, state.runId) ?? null) : null
      return computeUsage({ members, read: inner, state, ledger })
    } catch {
      return null
    }
  }

  /**
   * Decide one member's selection for its next step and record it on the Agent
   * when it differs from what the Host would use.
   *
   * Called at step boundaries and after every board commit; the new runtime
   * fixes a step's selection before `agent/request`, so the choice applies from
   * the following step on. Never throws: routing is an optimization, and a
   * failure here must not break the member's turn.
   *
   * @param agent - live Team member.
   * @param options - `{ state?, signal? }`; a supplied state skips the read.
   * @returns `{ changed, selection, meta, teamId }`, or null when no decision applies.
   */
  async function applyFor(agent, { state: stateHint = null, signal } = {}) {
    try {
      if (settings?.thinkingRouting === 'off') return null
      const membership = roster.tryMembership(agent)
      if (!membership) return null
      const current = readSelection(agent)
      if (current === null) return null

      let state = stateHint
      if (state === null) {
        state = (typeof store?.peekCachedState === 'function'
          ? store.peekCachedState(agent)
          : store?.cachedState?.(agent)) ?? null
        if (state === null && typeof store?.readState === 'function') state = await store.readState(agent)
      }

      const teamId = state?.teamId ?? store?.teamIdOf?.(membership.root ?? agent) ?? membership.root?.id ?? agent.id
      const effectiveSettings = state?.settings
        ? {
            ...settings,
            ...state.settings,
            roles: {
              ...(settings?.roles ?? {}),
              ...(state.settings.roles ?? {}),
            },
          }
        : settings
      const usage = await usageFor({ membership, agent, state, effectiveSettings })
      const plan = selectThinkingPlan({ membership, state, settings: effectiveSettings, usage })

      const namedModel =
        typeof plan.llmProvider === 'string' && plan.llmProvider.length > 0 &&
        typeof plan.model === 'string' && plan.model.length > 0
      // "inherit" without a role model route means: leave the selection alone.
      if (plan.tier === 'inherit' && !namedModel) return null

      let provider = current.provider
      let model = current.model
      let modelInfo = null
      if (namedModel) {
        const overrideInfo = await getCachedModelInfo(plan.llmProvider, plan.model, signal)
        if (overrideInfo !== null) {
          provider = plan.llmProvider
          model = plan.model
          modelInfo = overrideInfo
        } else {
          ctx?.logger?.warn?.(
            `[thinking-router] role "${plan.role}" model override ${plan.llmProvider}/${plan.model} unavailable; keeping ${current.provider}/${current.model}`,
          )
        }
      }

      let effort
      if (plan.tier !== 'inherit') {
        if (modelInfo === null) modelInfo = await getCachedModelInfo(provider, model, signal)
        if (modelInfo === null) {
          // Capability metadata is unavailable: fail open and keep the route and
          // effort the Host already selected rather than guessing.
          const meta = {
            role: plan.role,
            provider,
            model,
            requestedTier: plan.tier,
            resolvedEffort: current.reasoningEffort ?? null,
            stage: plan.stage,
            reason: plan.reason ?? null,
            budgetDowngraded: plan.budgetDowngraded === true,
            itemId: plan.itemId,
          }
          lastDecision.set(agent.id, { teamId, meta })
          return { changed: false, selection: current, meta, teamId }
        }
        effort = mapTierToEffort(plan.tier, modelInfo.reasoning, { bias: plan.bias }).effort
      }

      const selection = { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
      const unchanged =
        current.provider === provider &&
        current.model === model &&
        (current.reasoningEffort ?? undefined) === effort
      if (!unchanged) {
        try {
          agent.model.select(selection)
        } catch (error) {
          ctx?.logger?.warn?.(`[thinking-router] model.select(${provider}/${model}) failed: ${error?.message ?? error}`)
        }
      }
      const meta = {
        role: plan.role,
        provider,
        model,
        requestedTier: plan.tier,
        resolvedEffort: effort ?? null,
        stage: plan.stage,
        reason: plan.reason ?? null,
        budgetDowngraded: plan.budgetDowngraded === true,
        itemId: plan.itemId,
      }
      lastDecision.set(agent.id, { teamId, meta })
      return { changed: !unchanged, selection, meta, teamId }
    } catch (error) {
      ctx?.logger?.debug?.(`[thinking-router] selection skipped: ${error?.message ?? error}`)
      return null
    }
  }

  /**
   * Re-decide every live member of one Team after a board commit.
   * @param agent - any member of the Team whose state was written.
   * @param state - the committed state.
   */
  async function refreshTeam(agent, state) {
    try {
      const members = (await roster.listMembers(agent)) ?? []
      for (const member of members) {
        const target = member?.agent
        if (target === null || target === undefined) continue
        await applyFor(target, { state })
      }
    } catch {
      /* best-effort refresh */
    }
  }

  let unsubscribeStore = null
  if (typeof store?.subscribe === 'function') {
    unsubscribeStore = store.subscribe((agent, state) => {
      void refreshTeam(agent, state)
    })
  }

  /**
   * Install routing on a single Team member.
   *
   * `agent/pre-step` decides for the following step; the board observer and the
   * install-time decision cover the first step of a turn. `agent/request` is
   * observed for telemetry only — the runtime rejects any route or effort it
   * proposes.
   * @param {object} agent - live Agent with `agent.ctx` and `agent.model`.
   * @returns {() => void} disposer
   */
  function install(agent) {
    if (typeof agent?.ctx?.on !== 'function') return () => {}
    const disposers = []
    disposers.push(
      agent.ctx.on(
        'agent/pre-step',
        async (payload, next) => {
          await applyFor(payload?.agent ?? agent, { signal: payload?.signal })
          return next()
        },
        { prepend: true },
      ),
    )
    disposers.push(
      agent.ctx.on(
        'agent/request',
        (payload, next) => {
          const target = payload?.agent ?? agent
          const decision = lastDecision.get(target.id)
          if (decision !== undefined) {
            const membership = roster.tryMembership(target)
            if (membership) record(decision.teamId, membership.name, decision.meta)
          }
          return next()
        },
        { prepend: true },
      ),
    )
    void applyFor(agent)
    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* already disposed */
        }
      }
      lastDecision.delete(agent.id)
    }
  }

  /** Stop observing the board and drop cached decisions. */
  function dispose() {
    if (typeof unsubscribeStore === 'function') unsubscribeStore()
    unsubscribeStore = null
    clearCache()
  }

  return {
    install,
    applyFor,
    snapshot,
    clearAgent,
    clearCache,
    dispose,
  }
}
