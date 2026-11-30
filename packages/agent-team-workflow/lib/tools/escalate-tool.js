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
        const resolving = typeof args.escalation_id === 'string' && args.escalation_id.length > 0
        if (resolving) {
          requireLead(membership, 'team_flow_escalate (resolve mode)')
          const resolution = String(args.resolution ?? '').trim()
          if (resolution.length === 0) throw new Error('resolving an escalation requires a resolution text recording the decision')
          const state = await store.mutateState(agent, async (current) => {
            if (current === null) throw new Error('no workflow run exists yet')
            W.resolveEscalation(current, { escalationId: String(args.escalation_id), resolution, actor: membership.name, now })
            return current
          })
          const status = W.buildStatus(state, { me: { name: membership.name, role: membership.role }, role: membership.role, settings: state.settings, members: [], artifacts: {} })
          return { escalation_id: String(args.escalation_id), resolved: true, notified: [], sync_warnings: [], next_actions: status.next_actions }
        }
        const kind = String(args.kind ?? 'blocker')
        if (!W.ESCALATION_KINDS.includes(kind)) throw new Error(`kind must be one of ${W.ESCALATION_KINDS.join('/')}`)
        const subject = String(args.subject ?? '').trim()
        if (subject.length === 0) throw new Error('a new escalation needs a subject')
        const detail = String(args.detail ?? '').trim()
        let escalation = null
        const state = await store.mutateState(agent, async (current) => {
          if (current === null) throw new Error('no workflow run exists yet')
          requireWritableRun(current, 'team_flow_escalate')
          const item = args.item_id === undefined ? null : W.findItem(current, String(args.item_id))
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
