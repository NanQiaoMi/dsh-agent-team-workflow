/**
 * Escalation tool (extracted from `execution-and-review.js`, v2.6 PR-9A).
 */

import * as W from '../workflow.js'
import { jsonOutput, requireLead, requireWritableRun, resolveCaller, sendPeer } from './shared.js'

export function buildDomainTools({ ctx, roster, settings, store }) {
  return [
    {
      name: 'team_flow_escalate',
      description:
        'Raise an escalation to the Lead, or resolve one as Lead.',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['blocker', 'conflict', 'scope_change', 'decision', 'arbitration'] },
          subject: { type: 'string' },
          detail: { type: 'string' },
          blocking: { type: 'boolean' },
          item_id: { type: 'string' },
          escalation_id: { type: 'string' },
          resolution: { type: 'string' },
        },
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          escalation_id: { type: 'string' },
          resolved: { type: 'boolean' },
          notified: { type: 'array', items: { type: 'string' } },
          sync_warnings: { type: 'array', items: { type: 'string' } },
          next_actions: { type: 'array', items: { type: 'string' } },
        },
      }),
      async execute(args, exec) {
        const { agent, membership } = resolveCaller(roster, exec, 'team_flow_escalate')
        const now = new Date().toISOString()
        const escalationId = typeof args.escalation_id === 'string' ? args.escalation_id.trim() : ''
        const resolving = escalationId.length > 0
        if (resolving) {
          requireLead(membership, 'team_flow_escalate (resolve mode)')
          const resolution = String(args.resolution ?? '').trim()
          if (resolution.length === 0) throw new Error('resolving an escalation requires a resolution text recording the decision (pass { escalation_id, resolution: "..." })')
          const state = await store.mutateState(agent, async (current) => {
            if (current === null) throw new Error('no workflow run exists yet; the Lead must call team_flow_plan first (team_flow_escalate)')
            const list = Array.isArray(current.escalations) ? current.escalations : []
            if (!list.some((candidate) => candidate.id === escalationId)) {
              const openIds = list.filter((candidate) => !candidate.resolved).map((candidate) => candidate.id)
              const allIds = list.map((candidate) => candidate.id)
              const hint = openIds.length > 0
                ? `open escalations: ${openIds.join(', ')}`
                : allIds.length > 0
                  ? `all escalations are already resolved (${allIds.join(', ')})`
                  : 'no escalations exist in this run'
              throw new Error(`unknown escalation "${escalationId}" (${hint})`)
            }
            W.resolveEscalation(current, { escalationId, resolution, actor: membership.name, now })
            return current
          })
          const status = W.buildStatus(state, { me: { name: membership.name, role: membership.role }, role: membership.role, settings: state.settings, members: [], artifacts: {} })
          return { escalation_id: escalationId, resolved: true, notified: [], sync_warnings: [], next_actions: status.next_actions }
        }
        const kind = String(args.kind ?? 'blocker')
        if (!W.ESCALATION_KINDS.includes(kind)) {
          throw new Error(`invalid team_flow_escalate kind "${kind}"; kind must be one of ${W.ESCALATION_KINDS.join(', ')}`)
        }
        const subject = String(args.subject ?? '').trim()
        if (subject.length === 0) {
          throw new Error(`a new escalation needs a subject (pass { kind: "${W.ESCALATION_KINDS.join('|')}", subject: "...", detail?: "..." }, or pass escalation_id + resolution to resolve an existing one)`)
        }
        const detail = String(args.detail ?? '').trim()
        let escalation = null
        const state = await store.mutateState(agent, async (current) => {
          if (current === null) throw new Error('no workflow run exists yet; the Lead must call team_flow_plan first (team_flow_escalate)')
          requireWritableRun(current, 'team_flow_escalate')
          const item = args.item_id === undefined || args.item_id === null ? null : W.findItem(current, String(args.item_id).trim())
          escalation = W.raiseEscalation(current, {
            kind,
            subject,
            detail,
            blocking: args.blocking !== false,
            itemId: item?.id ?? null,
            actor: membership.name,
            now,
          })
          return current
        })
        const syncWarnings = []
        const notified = []
        if (membership.role !== 'lead') {
          const failure = await sendPeer(
            roster,
            agent,
            'lead',
            `[BLOCKER] Escalation ${escalation.id} (${kind})${escalation.itemId === null ? '' : ` on ${escalation.itemId}`}: ${subject}\n\n${detail}\n\nCall team_flow_status and resolve it with team_flow_escalate {escalation_id:"${escalation.id}", resolution:"..."}.`,
            exec.signal,
          )
          if (failure === null) notified.push('lead')
          else syncWarnings.push(failure)
        }
        const status = W.buildStatus(state, { me: { name: membership.name, role: membership.role }, role: membership.role, settings: state.settings, members: [], artifacts: {} })
        return {
          escalation_id: escalation.id,
          resolved: false,
          notified,
          sync_warnings: syncWarnings,
          next_actions: status.next_actions,
        }
      },
    },
  ]
}
