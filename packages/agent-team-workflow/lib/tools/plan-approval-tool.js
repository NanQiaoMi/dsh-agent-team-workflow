/**
 * Plan-first approval tool: `team_flow_plan_approval` (split from `plan-tools.js`, ADR-056).
 */

import * as W from '../workflow.js'
import {
  jsonOutput,
  requireRun,
  requireWritableRun,
  resolveCaller,
  sendPeer,
} from './shared.js'

export function buildPlanApprovalTools({ roster, store, refreshMemberTools }) {
  return [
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

export { buildPlanApprovalTools as buildDomainTools }
