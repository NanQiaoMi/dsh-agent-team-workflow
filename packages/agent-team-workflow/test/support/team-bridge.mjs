/**
 * Test-only bridge from the older Team doubles to the subagent runtime.
 *
 * The suites build a `ctx.agentTeams` double that knows `tryMembership` /
 * `listMembers` / `sendMessage` / `spawnTeammate` / `interrupt`. The plugin now
 * speaks to `ctx.subagents` + `agentTeams.isEnabled`, so this helper attaches an
 * equivalent `subagents` double derived from the very same membership data.
 * It lives under `test/` and is never imported by the plugin.
 *
 * The synthetic row id is `row.id ?? row.sessionId ?? row.name`, which is also
 * how a name is resolved back to an id, so a double that only tracks names
 * round-trips exactly like the real Session ids do.
 */

/**
 * @param ctx - a test context whose `agentTeams` double implements
 *   `tryMembership` (and usually `listMembers`).
 * @returns the same context, with `agentTeams.isEnabled` and `ctx.subagents`
 *   filled in when they are missing.
 */
export function bridgeTeam(ctx) {
  const teams = ctx?.agentTeams
  if (teams === undefined || teams === null || typeof teams.tryMembership !== 'function') return ctx
  if (ctx.subagents !== undefined) return ctx

  const roots = new Map()

  function identify(agent) {
    try {
      const membership = teams.tryMembership(agent)
      if (membership === undefined || membership === null) return membership
      const root = membership.root ?? agent
      const rootId = root.id ?? root.session?.id
      if (rootId !== undefined) roots.set(String(rootId), root)
      return { ...membership, root }
    } catch {
      return undefined
    }
  }

  function rowsOf(root) {
    let list = []
    try {
      list = teams.listMembers(root) ?? []
    } catch {
      list = []
    }
    return list.filter((row) => row !== null && row !== undefined && row.name !== 'lead')
  }

  function idOf(row) {
    return row.id ?? row.sessionId ?? row.name
  }

  function nameOfId(targetId) {
    if (targetId === undefined || targetId === null) return null
    for (const [rootId, root] of roots) {
      if (rootId === String(targetId)) return 'lead'
      for (const row of rowsOf(root)) {
        if (String(idOf(row)) === String(targetId)) return row.name
      }
    }
    return null
  }

  if (typeof teams.isEnabled !== 'function') {
    teams.isEnabled = (agent) => identify(agent) !== undefined
  }

  ctx.subagents = {
    rootOf(agent) {
      const membership = identify(agent)
      if (membership?.root === undefined || membership?.root === null) throw new Error('not a Team member')
      return membership.root
    },
    namesOf(agent) {
      const membership = identify(agent)
      return {
        self: membership?.name ?? 'lead',
        ...(typeof membership?.role === 'string' && membership.role.length > 0 ? { role: membership.role } : {}),
      }
    },
    async listDescendants(rootId) {
      const root = roots.get(String(rootId))
      if (root === undefined) return []
      return rowsOf(root).map((row) => ({
        kind: 'child',
        id: idOf(row),
        name: row.name,
        path: row.name,
        depth: 1,
        parentId: rootId,
        activity: row.status === 'inactive' ? 'inactive' : 'running',
        ...(row.agent === undefined ? {} : { agent: row.agent }),
        ...(typeof row.context === 'string' ? { provider: row.context } : {}),
      }))
    },
    async sendMessage(sender, targetId, content, options) {
      const target = nameOfId(targetId)
      if (target === null) throw new Error(`no member with id ${targetId}`)
      return teams.sendMessage(sender, { target, content, signal: options?.signal })
    },
    async startActivation(spec) {
      const result = await teams.spawnTeammate(spec.parent, {
        name: spec.name,
        description: spec.label,
        prompt: spec.prompt,
        context: spec.provider === 'fork' ? 'fork' : 'fresh',
        provider: spec.provider,
        signal: spec.signal,
      })
      return { name: result?.name ?? spec.name, childId: result?.id ?? result?.childId }
    },
    interrupt(targetId, authority) {
      const target = nameOfId(targetId)
      if (target === null) return undefined
      return teams.interrupt?.(authority?.agent, target)
    },
    getProvider(name) {
      return { name }
    },
  }
  return ctx
}
