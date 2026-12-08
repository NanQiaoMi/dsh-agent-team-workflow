/**
 * Staffing and stop tools (split from plan-and-gate.js,
 * v2.6 PR-9A).
 */

import { renderQueueBrief, renderReviewerBrief, renderWorkerBrief, roleGuidance } from '../protocol.js'
import { buildWorkspaceQuickMap } from '../workspace-map.js'
import * as W from '../workflow.js'
import {
  jsonOutput,
  requireLead,
  requireRun,
  resolveCaller,
  runHook,
  sendPeer,
  staffEntries,
} from './shared.js'

const STOP_ACTIONS = Object.freeze(['request', 'accept', 'reject', 'interrupt', 'status'])

export function buildDomainTools({ ctx, roster, settings, store, version, tokenUsage, orchestrator, thinkingRouter, refreshMemberTools, surfaceMetrics = null, triggerOrchestrator }) {
  return [
    {
      name: 'team_flow_staff',
      description:
        'Lead-only. Spawn missing owners/reviewers/pool and wake inactive ones with their brief.',
      parameters: {
        type: 'object',
        properties: {
          items: { type: 'array', items: { type: 'string' }, description: 'Target item ids (defaults to all unfinished).' },
          reason: { type: 'string' },
        },
        additionalProperties: false,
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          staffed: {},
          warnings: { type: 'array', items: { type: 'string' } },
          next_actions: { type: 'array', items: { type: 'string' } },
        },
      }),
      async execute(args, exec) {
        const { agent, membership } = resolveCaller(roster, exec, 'team_flow_staff')
        requireLead(membership, 'team_flow_staff')
        const state = await requireRun(store, agent, 'team_flow_staff')
        W.ensureCollaboration(state)
        const requested = Array.isArray(args.items) && args.items.length > 0
          ? args.items.map((id) => String(id))
          : state.items.filter((item) => item.status !== W.ITEM_STATUS.APPROVED).map((item) => item.id)
        const targets = requested.map((id) => W.findItem(state, id))
        const entries = []
        const providerFor = (role) => {
          const configured = typeof role === 'string' && role.length > 0 ? settings.roles[role]?.provider : undefined
          return typeof configured === 'string' && configured.length > 0 ? configured : settings.freshProvider
        }
        const roleOf = (name, fallback) => state.roleAssignments?.[name] ?? (settings.roles[fallback] === undefined ? '' : fallback)
        for (const item of targets) {
          if (typeof item.owner === 'string' && item.owner.length > 0) {
            const reviewing = state.items.filter((other) => other.reviewers.includes(item.owner)).map((other) => other.id)
            const role = roleOf(item.owner, item.role)
            const workspaceMap = settings.briefContextDigest === false
              ? ''
              : await buildWorkspaceQuickMap({ cwd: store.workingDir(agent), item }).catch(() => '')
            const brief = renderWorkerBrief(state, item, reviewing, state.settings.workerContext, { workspaceMap })
            entries.push({ ...brief, kind: 'worker', provider: providerFor(role), prompt: brief.prompt + roleGuidance(settings, role) })
          }
          for (const reviewer of item.reviewers) {
            const reviewed = state.items.filter((other) => other.reviewers.includes(reviewer))
            const role = roleOf(reviewer, 'reviewer')
            const brief = renderReviewerBrief(state, reviewer, reviewed)
            entries.push({ ...brief, kind: 'reviewer', provider: providerFor(role), prompt: brief.prompt + roleGuidance(settings, role) })
          }
        }
        const pool = Array.isArray(state.staffPool) ? state.staffPool : []
        const openItems = state.items.filter((item) => item.assignment === 'open' && (typeof item.owner !== 'string' || item.owner.length === 0))
        for (const name of pool) {
          if (openItems.length === 0) break
          const role = state.roleAssignments?.[name] ?? ''
          const brief = renderQueueBrief(state, name, openItems, state.settings.workerContext)
          entries.push({ ...brief, kind: 'worker-pool', provider: providerFor(role), prompt: brief.prompt + roleGuidance(settings, role) })
        }
        const staffed = await staffEntries({ ctx, roster, agent, entries, settings, signal: exec.signal })
        const warnings = staffed.failed.map((entry) => `${entry.name}: ${entry.error}`)
        if (staffed.skipped.length > 0) warnings.push(`already active (running): ${staffed.skipped.join(', ')} — wait for them to finish instead of re-staffing or polling`)
        if (staffed.needs_spawn.length > 0) warnings.push(`capacity limit: ${staffed.needs_spawn.map((entry) => entry.name).join(', ')}`)
        if (args.reason) warnings.push(`reason: ${String(args.reason).slice(0, 200)}`)
        return {
          staffed,
          warnings,
          next_actions: W.nextActions(state, { me: { name: membership.name, role: membership.role }, role: membership.role, members: (await roster.listMembers(agent)).map((member) => ({ name: member.name, role: member.role })), settings: state.settings, now: new Date().toISOString() }),
        }
      },
    },
    {
      name: 'team_flow_stop',
      description:
        'Graceful shutdown protocol: Lead requests/interrupts member stop; member accepts/rejects.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['request', 'accept', 'reject', 'interrupt', 'status'] },
          member: { type: 'string', description: 'request/interrupt: teammate name.' },
          reason: { type: 'string' },
          stop_id: { type: 'string', description: 'interrupt: optional stop record id.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          action: { type: 'string' },
          stop: {},
          stops: { type: 'array', items: {} },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['action'],
      }),
      async execute(args, exec) {
        const { agent, membership } = resolveCaller(roster, exec, 'team_flow_stop')
        const action = String(args.action ?? '')
        const now = new Date().toISOString()
        const warnings = []
        if (action === 'status') {
          const state = await requireRun(store, agent, 'team_flow_stop')
          W.ensureCollaboration(state)
          return { action, stops: (state.stops ?? []).slice(-16), warnings }
        }
        if (action === 'request' || action === 'interrupt') {
          requireLead(membership, `team_flow_stop ${action}`)
          const target = String(args.member ?? '').trim()
          if (target.length === 0) throw new Error(`team_flow_stop ${action} needs member (pass member: "<teammate-name>", not "lead")`)
          let record = null
          await store.mutateState(agent, async (current) => {
            if (current === null) throw new Error('no workflow run exists yet; the Lead must call team_flow_plan first (team_flow_stop)')
            W.ensureCollaboration(current)
            if (action === 'interrupt') {
              const open = (current.stops ?? []).filter((stop) => stop.target === target && stop.status !== 'rejected' && stop.status !== 'interrupted').at(-1)
              record = open === undefined
                ? W.requestStop(current, { by: membership.name, target, mode: 'interrupt', reason: args.reason, now })
                : W.escalateStopToInterrupt(current, { stopId: open.id, by: membership.name, now })
            } else {
              record = W.requestStop(current, { by: membership.name, target, mode: 'graceful', reason: args.reason, now })
            }
            return current
          })
          if (action === 'interrupt') {
            try {
              await roster.interrupt(agent, target)
            } catch (error) {
              warnings.push(`interrupt failed: ${error instanceof Error ? error.message : String(error)}`)
            }
            return { action, stop: record, warnings }
          }
          const failure = await sendPeer(roster, agent, target, `[SHUTDOWN] The Lead asks you to stop${typeof args.reason === 'string' && args.reason.trim().length > 0 ? `: ${args.reason.trim()}` : '.'}\nAccept with team_flow_stop {action:"accept", reason?} or reject with {action:"reject", reason:"why you should continue"}. Finish the current tool call safely before accepting.`, exec.signal)
          if (failure !== null) warnings.push(failure)
          return { action, stop: record, warnings }
        }
        if (action === 'accept' || action === 'reject') {
          let record = null
          await store.mutateState(agent, async (current) => {
            if (current === null) throw new Error('no workflow run exists yet; the Lead must call team_flow_plan first (team_flow_stop)')
            W.ensureCollaboration(current)
            if (action === 'accept') {
              await runHook('teammateIdle', {
                member: membership.name,
                stopId: W.pendingStopFor(current, membership.name)?.id ?? null,
                reason: typeof args.reason === 'string' ? args.reason : null,
              }, { agent, settings: current.settings, store, signal: exec?.signal })
            }
            record = W.respondStop(current, { by: membership.name, accept: action === 'accept', reason: args.reason, now })
            return current
          })
          const failure = await sendPeer(roster, agent, 'lead', `[SHUTDOWN] ${membership.name} ${action === 'accept' ? 'accepted' : 'rejected'} the stop request${typeof args.reason === 'string' && args.reason.trim().length > 0 ? `: ${args.reason.trim()}` : '.'}`, exec.signal)
          if (failure !== null) warnings.push(failure)
          return { action, stop: record, warnings }
        }
        throw new Error(`unknown team_flow_stop action "${action}"; valid actions: ${STOP_ACTIONS.join(', ')}`)
      },
    },
  ]
}
