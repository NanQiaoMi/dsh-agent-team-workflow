/**
 * Status and repair tools: `team_flow_status` and `team_flow_repair`
 * (split from `gate-and-repair-tools.js`, ADR-056).
 */

import { reviewRequestMessageWithHead } from '../protocol.js'
import * as W from '../workflow.js'
import { worktreeHeadReader } from '../worktree-manager.js'
import {
  assertMemberName,
  isLiveMember,
  jsonOutput,
  requireLead,
  requireWritableRun,
  resolveCaller,
  sendPeer,
} from './shared.js'

export function buildStatusTools({ ctx, roster, settings, store }) {
  return [
    {
      name: 'team_flow_status',
      // Pure read of the board: safe alongside other reads.
      isConcurrencySafe: () => true,
      description:
        'Read board state, items, reviews, and next actions.',
      parameters: {
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          view: { type: 'string', enum: ['brief', 'full'] },
          since_rev: { type: 'integer' },
        },
        additionalProperties: false,
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          workflow_version: { type: 'integer' },
          run_id: {
            oneOf: [{ type: 'string' }, { type: 'null' }],
          },
          phase: { type: 'string' },
          objective: { type: 'string' },
          acceptance_criteria: { type: 'array', items: { type: 'string' } },
          me: { type: 'object', properties: { name: { type: 'string' }, role: { type: 'string' } } },
          counts: { type: 'object' },
          items: { type: 'array', items: {} },
          escalations: { type: 'array', items: {} },
          team: { type: 'array', items: {} },
          collaboration: {},
          next_actions: { type: 'array', items: { type: 'string' } },
          artifacts: {},
          settings: {},
        },
      }),
      async execute(args, exec) {
        const { agent, membership } = resolveCaller(roster, exec, 'team_flow_status')
        let state = await store.readState(agent)
        if (state !== null) {
          let members = []
          try {
            members = (await roster.listMembers(agent)).map((member) => ({ name: member.name, role: member.role }))
          } catch {
            members = []
          }
          const settled = W.settleExpiredProposals(state, { now: new Date().toISOString(), settings: state.settings, members })
          if (settled.length > 0) await store.writeState(agent, state)
        }
        let members = []
        try {
          members = (await roster.listMembers(agent)).map((member) => ({
            name: member.name,
            role: member.role,
            status: member.status,
            context: member.context,
            agent: (() => {
              try {
                return ctx.agents.get(member.id)
              } catch {
                return undefined
              }
            })(),
          }))
        } catch {
          members = []
        }
        const artifacts = {
          root: store.describeRoot(agent),
          team_dir: store.teamDir(agent),
          state_path: settings.writeArtifacts ? store.statePath(agent) : null,
          report_path: state?.artifacts?.reportPath ?? null,
        }
        const detailItemId = typeof args?.item_id === 'string' && args.item_id.length > 0 ? args.item_id : undefined
        if (state !== null && detailItemId !== undefined) W.findItem(state, detailItemId)
        const tasksById = new Map()
        try {
          for (const task of ctx.agentTeams.listTasks(agent)) tasksById.set(task.id, { id: task.id, revision: task.revision, status: task.status })
        } catch {
          /* a missing board only removes revision detail */
        }
        if (state === null) {
          return {
            workflow_version: W.WORKFLOW_VERSION,
            run_id: null,
            phase: 'none',
            objective: '',
            acceptance_criteria: [],
            me: { name: membership.name, role: membership.role },
            counts: { total: 0, approved: 0, pending: 0, in_review: 0, changes_requested: 0, escalated: 0 },
            items: [],
            escalations: [],
            team: members.map(({ name, role, status, context }) => ({ name, role, status, context })),
            next_actions:
              membership.role === 'lead'
                ? [`No workflow run exists. Call team_flow_plan to create one; keep the team at 1 implementation + 1 review + 1 verification item unless parallelism is justified.`]
                : ['No workflow run exists yet. Wait for the Lead to call team_flow_plan and send your spawn brief.'],
            artifacts,
            settings,
          }
        }
        const requestedView = args.view === 'brief' || args.view === 'full' ? args.view : settings.statusView
        const status = W.buildStatus(state, {
          me: { name: membership.name, role: membership.role },
          role: membership.role,
          settings: state.settings,
          members,
          artifacts,
          tasksById,
          detailItemId,
          view: requestedView,
          sinceRev: Number.isInteger(args.since_rev) ? args.since_rev : undefined,
        })
        return { ...status, workflow_version: W.WORKFLOW_VERSION, artifacts, settings }
      },
    },
  ]
}

export function buildRepairTools({ ctx, roster, store, refreshMemberTools, triggerOrchestrator }) {
  return [
    {
      name: 'team_flow_repair',
      description:
        'Lead-only. Repair a stuck item (reopen, reassign owner, or reset_review) with an audited reason.',
      parameters: {
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          action: { type: 'string', enum: ['reopen', 'reassign', 'reset_review'] },
          reason: { type: 'string' },
          owner: { type: 'string', description: 'reassign: new owner name.' },
          reviewer: { type: 'string', description: 'reset_review: reviewer name (optional).' },
        },
        required: ['item_id', 'action', 'reason'],
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          action: { type: 'string' },
          item_status: { type: 'string' },
          notified: { type: 'array', items: { type: 'string' } },
          sync_warnings: { type: 'array', items: { type: 'string' } },
          next_actions: { type: 'array', items: { type: 'string' } },
        },
      }),
      async execute(args, exec) {
        const { agent, membership } = resolveCaller(roster, exec, 'team_flow_repair')
        requireLead(membership, 'team_flow_repair')
        const now = new Date().toISOString()
        const action = String(args.action ?? '')
        if (!['reopen', 'reassign', 'reset_review'].includes(action)) throw new Error('action must be one of reopen / reassign / reset_review')
        const reason = String(args.reason ?? '').trim()
        if (reason.length === 0) throw new Error('every repair needs a reason; it is recorded in the audit trail')
        let outcome = null
        let state = await store.mutateState(agent, async (current) => {
          if (current === null) throw new Error('no workflow run exists yet')
          requireWritableRun(current, 'team_flow_repair')
          const item = W.findItem(current, String(args.item_id ?? ''))
          const entry = { at: now, by: membership.name, action, reason: reason.slice(0, 4000) }
          if (action === 'reopen') {
            item.report = null
            item.reportSeq = W.currentReportSeq(item) + 1
            item.reworkTotal = 0
            item.status = W.ITEM_STATUS.PENDING
            item.approvedAt = null
            item.approvedBy = null
            item.overrideReason = null
            item.archived = false
            item.updatedAt = now
            if (item.git) {
              item.git = {
                ...item.git,
                worktreeMergedAt: null,
                worktreeMergeSha: null,
                worktreeMergeError: null,
                worktreeMergeErrorAt: null,
              }
            }
            for (const review of item.reviews) if (review.status === 'pending') review.status = 'superseded'
            entry.detail = 'report cleared; earlier verdicts invalidated by a new report version'
          } else if (action === 'reassign') {
            const owner = assertMemberName(args.owner, 'owner')
            if (item.status === W.ITEM_STATUS.APPROVED) throw new Error(`item "${item.id}" is approved; reopen it before reassigning`)
            entry.detail = `owner ${item.owner} -> ${owner}`
            item.owner = owner
            if (item.status === W.ITEM_STATUS.ESCALATED) item.status = W.ITEM_STATUS.PENDING
            item.updatedAt = now
          } else {
            const candidate = args.reviewer === undefined ? (W.outstandingReviewers(item)[0] ?? item.reviewers[0]) : args.reviewer
            if (candidate === undefined) throw new Error('reset_review needs a reviewer: the item declares no reviewers and none was given')
            const reviewer = assertMemberName(candidate, 'reviewer')
            for (const review of item.reviews) if (review.status === 'pending') review.status = 'superseded'
            if (!item.reviewers.includes(reviewer)) item.reviewers.push(reviewer)
            const review = W.openReview(item, reviewer, { now, actor: membership.name })
            entry.detail = `round ${review.round} assigned to ${reviewer}`
          }
          item.repairLog = [...(item.repairLog ?? []), entry]
          W.appendEvent(current, { at: now, type: `repair/${action}`, actor: membership.name, detail: `${item.id}: ${reason.slice(0, 160)}` })
          outcome = { item }
          return current
        })
        const item = outcome.item
        const syncWarnings = []
        const notified = []

        if (action === 'reopen') {
          try {
            const task = item.taskId === null ? null : ctx.agentTeams.getTask(agent, item.taskId)
            if (task !== null && task.status === 'completed') {
              await ctx.agentTeams.updateTask(agent, { taskId: item.taskId, expectedRevision: task.revision, action: 'reopen' })
            }
          } catch (error) {
            syncWarnings.push(`backing Team task not reopened: ${error instanceof Error ? error.message : String(error)}`)
          }
          const failure = await sendPeer(
            roster,
            agent,
            item.owner,
            `[HANDOFF] ${item.id} "${item.subject}" was reopened by the Lead for rework.\nReason: ${reason}\nAction: re-read team_flow_status, redo the work inside ${item.writeScopes.join(', ') || 'the declared scope'}, then call team_flow_report again.`,
            exec.signal,
          )
          if (failure === null) notified.push(item.owner)
          else syncWarnings.push(failure)
        } else if (action === 'reassign') {
          try {
            const task = item.taskId === null ? null : ctx.agentTeams.getTask(agent, item.taskId)
            if (task !== null && (task.status === 'pending' || task.status === 'in_progress')) {
              await ctx.agentTeams.updateTask(agent, { taskId: item.taskId, expectedRevision: task.revision, action: 'reassign', owner: item.owner })
            }
          } catch (error) {
            syncWarnings.push(`backing Team task not reassigned: ${error instanceof Error ? error.message : String(error)}`)
          }
          const failure = await sendPeer(
            roster,
            agent,
            item.owner,
            `[HANDOFF] You are now the owner of ${item.id} "${item.subject}".\nReason for reassignment: ${reason}\nAction: call team_flow_status, do the work inside ${item.writeScopes.join(', ') || 'the declared scope'}, then report with team_flow_report.`,
            exec.signal,
          )
          if (failure === null) notified.push(item.owner)
          else syncWarnings.push(failure)
        } else {
          const target = W.pendingReview(item)?.reviewer ?? item.reviewers[0]
          if (!(await isLiveMember(roster, agent, target))) {
            syncWarnings.push(`reviewer "${target}" is not in the roster; spawn it, then reset the review again`)
          } else {
            const failure = await sendPeer(roster, agent, target, await reviewRequestMessageWithHead(state, item, null, item.resolvedReview, { readHead: worktreeHeadReader(store.workingDir(agent)) }), exec.signal)
            if (failure === null) notified.push(target)
            else syncWarnings.push(failure)
          }
        }

        const status = W.buildStatus(state, {
          me: { name: membership.name, role: membership.role },
          role: membership.role,
          settings: state.settings,
          members: [],
          artifacts: {},
        })
        triggerOrchestrator(agent)
        refreshMemberTools?.(agent, 'lead', state)
        if (action === 'reassign') refreshMemberTools?.(agent, item.owner, state)
        else if (action === 'reset_review') refreshMemberTools?.(agent, W.pendingReview(item)?.reviewer ?? null, state)
        return {
          item_id: item.id,
          action,
          item_status: item.status,
          notified,
          sync_warnings: syncWarnings,
          next_actions: status.next_actions,
        }
      },
    },
  ]
}
