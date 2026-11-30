/**
 * Team roster port: the plugin's only door to Agent Teams identity.
 *
 * DSH ≥ 0.2.1-rc.2 replaced the Team-scoped roster/messaging/membership API
 * with the standard subagent runtime: `ctx.agentTeams` now owns only Team mode
 * and the shared task board, while members are ordinary subagents of the Lead.
 * Everything the workflow needs about *who is on the team* is resolved here:
 *
 *   - identity:   `ctx.subagents.rootOf` + `namesOf` (root name is `lead`)
 *   - roster:     `ctx.subagents.listDescendants(rootSessionId)` rows
 *   - delivery:   `ctx.subagents.sendMessage(sender, targetSessionId, …)`
 *   - staffing:   `ctx.subagents.startActivation({ provider, name, … })`
 *   - stopping:   `ctx.subagents.interrupt(targetSessionId, { kind: 'ancestor' })`
 *
 * The returned object deliberately keeps the old Team-member shapes
 * (`{ id, name, role, status }`, `{ root, name, role }`) so the workflow state
 * machine, protocol text, gates and board stay unchanged.
 */

/** The Lead's fixed model-facing name in the subagent tree. */
export const LEAD_NAME = 'lead'

/**
 * A spawnable member name, matching the runtime's catalog rule: 1–32 lower-case
 * letters, digits or hyphens starting with a letter, never `lead`.
 */
const MEMBER_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

/**
 * @param value - candidate name.
 * @returns whether the runtime would accept it as a child's catalog name.
 */
export function isSpawnableName(value) {
  return typeof value === 'string' && MEMBER_NAME_PATTERN.test(value) && value !== LEAD_NAME
}

/**
 * Take the leaf segment of a model-facing path (`lead/worker-a` → `worker-a`).
 * @param pathOrId - slash-separated agent path or a Session id.
 * @returns the leaf name, or null when nothing usable remains.
 */
export function leafNameOf(pathOrId) {
  if (typeof pathOrId !== 'string') return null
  const trimmed = pathOrId.trim()
  if (trimmed.length === 0) return null
  const split = trimmed.lastIndexOf('/')
  const leaf = split < 0 ? trimmed : trimmed.slice(split + 1)
  return leaf.length === 0 ? null : leaf
}

/**
 * Map one descendant row's activity to the workflow's roster status.
 * @param activity - `running` or `inactive` from the catalog listing.
 * @returns the roster status string used by the board and dispatch governor.
 */
function statusOf(activity) {
  return activity === 'running' ? 'running' : 'inactive'
}

/**
 * Accept either a roster port or a raw Cordis plugin context.
 *
 * Public helpers (guards, subject resolvers) are called both by the plugin
 * (which passes its shared port) and by tests or embedding code that only has `ctx`;
 * this keeps one signature for both without duplicating the port.
 * @param value - a roster port, or a context that can build one.
 * @returns a roster port, or null when the value cannot provide identity.
 */
export function asRoster(value) {
  if (value !== null && typeof value === 'object' && typeof value.tryMembership === 'function') return value
  if (value !== null && typeof value === 'object' && (value.agentTeams !== undefined || value.subagents !== undefined)) {
    return createRoster({ ctx: value })
  }
  return null
}

/**
 * Build the roster port for one plugin instance.
 * @param options - `{ ctx }` with the Cordis plugin context.
 * @returns the port used by every workflow module.
 */
export function createRoster({ ctx }) {
  /** @returns the subagent runtime when the Host provides it. */
  function subagents() {
    const service = ctx?.subagents
    return service !== null && typeof service === 'object' ? service : null
  }

  /** @returns the Team service when the Host provides it. */
  function teams() {
    const service = ctx?.agentTeams
    return service !== null && typeof service === 'object' ? service : null
  }

  /**
   * @param agent - exact live Agent.
   * @returns whether the agent's subagent tree has Team mode enabled.
   */
  function isTeamAgent(agent) {
    try {
      return teams()?.isEnabled?.(agent) === true
    } catch {
      return false
    }
  }

  /**
   * Resolve one agent's Team identity, synchronously.
   * @param agent - exact live Agent.
   * @returns `{ id, name, role, root }` for a Team member, else undefined.
   */
  function tryMembership(agent) {
    const sub = subagents()
    if (sub === null || agent === null || agent === undefined) return undefined
    if (!isTeamAgent(agent)) return undefined
    let root
    try {
      root = sub.rootOf(agent)
    } catch {
      return undefined
    }
    if (root === undefined || root === null) return undefined
    if (root === agent) return { id: agent.id, name: LEAD_NAME, role: 'lead', root: agent }
    let name = null
    let declaredRole = null
    try {
      const info = sub.namesOf?.(agent)
      name = leafNameOf(info?.self)
      // The subagent runtime has no role concept; a Host that wires one into
      // `namesOf` (desktop roles) keeps it, everything else is `teammate`.
      if (typeof info?.role === 'string' && info.role.length > 0) declaredRole = info.role
    } catch {
      name = null
    }
    return { id: agent.id, name: name ?? String(agent.id), role: declaredRole ?? 'teammate', root }
  }

  /**
   * Like {@link tryMembership}, but a non-member is a caller error.
   * @param agent - exact live Agent.
   * @returns the Team identity.
   * @throws when the agent does not belong to a Team-enabled tree.
   */
  function membership(agent) {
    const found = tryMembership(agent)
    if (found === undefined) {
      throw new Error('this tool runs inside an Agent Team; enable Team mode first (the Lead must be the root of the tree)')
    }
    return found
  }

  /**
   * @param agent - any live member or Lead.
   * @returns the tree's root Agent, or the agent itself outside a Team.
   */
  function rootOf(agent) {
    return tryMembership(agent)?.root ?? agent
  }

  /**
   * @param agent - any live member or Lead.
   * @returns whether the agent is the Lead of a Team-enabled tree.
   */
  function isLead(agent) {
    return tryMembership(agent)?.role === 'lead'
  }

  /**
   * List the live roster of one Team, Lead first.
   * @param agent - any live member or Lead.
   * @returns roster rows `{ id, name, role, status, context, path? }`.
   */
  async function listMembers(agent) {
    const sub = subagents()
    const root = rootOf(agent)
    if (sub === null || !isTeamAgent(root)) return []
    const rootId = root.id ?? root.session?.id
    const members = [
      { id: rootId, name: LEAD_NAME, role: 'lead', status: 'running', context: LEAD_NAME, agent: root },
    ]
    let rows = []
    try {
      rows = await sub.listDescendants(rootId)
    } catch {
      return members
    }
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row?.kind !== 'child' || row.id === undefined || row.id === null) continue
      const name = leafNameOf(row.path) ?? (typeof row.name === 'string' && row.name.length > 0 ? row.name : null)
      if (name === null || name === LEAD_NAME) continue
      const member = {
        id: row.id,
        name,
        role: 'teammate',
        status: statusOf(row.activity),
      }
      let live = null
      try {
        live = ctx?.agents?.get?.(row.id) ?? null
      } catch {
        live = null
      }
      if (live !== null && live !== undefined) member.agent = live
      if (row.agent !== undefined && row.agent !== null) member.agent = row.agent
      if (typeof row.provider === 'string' && row.provider.length > 0) member.context = row.provider
      if (typeof row.path === 'string' && row.path.length > 0) member.path = row.path
      members.push(member)
    }
    return members
  }

  /**
   * Resolve a member name to its durable Session id.
   * @param agent - any live member or Lead.
   * @param name - `lead` or a roster member name.
   * @returns the Session id, or null when no such live member exists.
   */
  async function resolveId(agent, name) {
    const wanted = typeof name === 'string' ? name.trim() : ''
    if (wanted.length === 0) return null
    const root = rootOf(agent)
    if (wanted === LEAD_NAME) return root?.id ?? null
    const members = await listMembers(agent)
    return members.find((member) => member.name === wanted)?.id ?? null
  }

  /**
   * Deliver one peer message by member name.
   * @param sender - exact live sender Agent.
   * @param options - `{ target, content, signal? }`; `target` is a member name.
   * @returns the accepted inbox message id.
   * @throws when the target is not a live member or delivery fails.
   */
  async function sendMessage(sender, options = {}) {
    const sub = subagents()
    if (sub === null) throw new Error('the subagent runtime is unavailable; cannot deliver messages')
    const targetId = await resolveId(sender, options.target)
    if (targetId === null) throw new Error(`"${options.target}" is not a live Team member`)
    const signal = options.signal ?? AbortSignal.timeout(15_000)
    return sub.sendMessage(sender, targetId, options.content ?? [], { signal })
  }

  /**
   * @returns whether this Host can spawn members (the subagent runtime exists).
   */
  function canSpawn() {
    return subagents() !== null
  }

  /**
   * Spawn one new member subagent under the Lead.
   * @param sender - exact live Lead Agent (the parent).
   * @param options - `{ name, description, prompt, context, provider, signal? }`.
   * @returns the activation `{ childId, name, messageId? }`.
   * @throws when the name is not spawnable or the runtime rejects the start.
   */
  async function spawnTeammate(sender, options = {}) {
    const sub = subagents()
    if (sub === null) throw new Error('the subagent runtime is unavailable; cannot spawn teammates')
    const name = typeof options.name === 'string' ? options.name.trim() : ''
    if (!isSpawnableName(name)) {
      throw new Error(`"${name}" is not a spawnable member name (lower-kebab-case starting with a letter, at most 32 characters, never "lead")`)
    }
    const context = options.context === 'fork' ? 'fork' : 'fresh'
    const provider = typeof options.provider === 'string' && options.provider.length > 0
      ? options.provider
      : context === 'fork'
        ? 'fork'
        : 'spawn'
    return sub.startActivation({
      provider,
      label: String(options.description ?? `${name} for the Agent Team workflow`).slice(0, 200),
      name,
      prompt: options.prompt ?? [{ type: 'text', text: '' }],
      parent: sender,
      signal: options.signal ?? AbortSignal.timeout(30_000),
      delivery: 'parent',
    })
  }

  /**
   * Interrupt one live member's current turn, as an ancestor of the tree.
   * @param sender - exact live ancestor Agent (the Lead, or the member's creator).
   * @param target - member name.
   * @returns whether a live activation was interrupted.
   * @throws when the target is not a live member or the runtime refuses.
   */
  async function interrupt(sender, target) {
    const sub = subagents()
    if (sub === null) throw new Error('the subagent runtime is unavailable; cannot interrupt members')
    const targetId = await resolveId(sender, target)
    if (targetId === null) throw new Error(`"${target}" is not a live Team member`)
    sub.interrupt(targetId, { kind: 'ancestor', agent: sender })
    return true
  }

  return {
    LEAD_NAME,
    isTeamAgent,
    tryMembership,
    membership,
    rootOf,
    isLead,
    listMembers,
    resolveId,
    sendMessage,
    canSpawn,
    spawnTeammate,
    interrupt,
  }
}
