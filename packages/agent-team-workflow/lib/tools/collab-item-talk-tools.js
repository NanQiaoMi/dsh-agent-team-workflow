/**
 * Peer collaboration item creation and channel messaging tools:
 * `team_flow_item` and `team_flow_talk` (split from `collab-tools.js`, ADR-056).
 */

import * as W from '../workflow.js'
import { autoProvisionWorktrees } from '../worktree-manager.js'
import {
  assertRoleAllowed,
  audienceFor,
  isLiveMember,
  jsonOutput,
  requireWritableRun,
  resolveCaller,
  runHook,
  sendPeer,
  taskDescription,
} from './shared.js'

export function buildDomainTools({ ctx, roster, settings, store, refreshMemberTools }) {
  return [
    {
      name: 'team_flow_item',
      description:
        'Add a run item.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create'] },
          subject: { type: 'string' },
          role: { type: 'string' },
          write_scopes: { type: 'array', items: { type: 'string' } },
          definition_of_done: { type: 'array', items: { type: 'string' } },
          owner: { type: 'string' },
          blocked_by: { type: 'array', items: { type: 'string' } },
          needs_review: { type: 'boolean' },
          reviewers: { type: 'array', items: { type: 'string' } },
          evidence_optional: { type: 'boolean' },
          lease_minutes: { type: 'integer' },
          complexity: { type: 'string', enum: ['trivial', 'normal', 'complex'] },
          thinking_tier: { type: 'string', enum: ['off', 'low', 'medium', 'high', 'max', 'inherit'] },
          review_depth: { type: 'string', enum: ['auto', 'light', 'standard', 'deep'] },
          review_profile: { type: 'string', enum: ['auto', 'code', 'security', 'api', 'docs', 'tests', 'refactor'] },
        },
        required: ['action', 'subject', 'write_scopes', 'definition_of_done'],
        additionalProperties: false,
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          subject: { type: 'string' },
          owner: {},
          assignment: { type: 'string' },
          status: { type: 'string' },
          task_id: {},
          origin: { type: 'string' },
          created_by: { type: 'string' },
          notifications: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
          next_actions: { type: 'array', items: { type: 'string' } },
        },
        required: ['item_id', 'subject'],
      }),
      async execute(args, exec) {
        const { agent, membership } = resolveCaller(roster, exec, 'team_flow_item')
        if (String(args.action ?? 'create') !== 'create') throw new Error('team_flow_item supports action:"create"')
        const writeScopes = Array.isArray(args.write_scopes) ? args.write_scopes : []
        const definitionOfDone = Array.isArray(args.definition_of_done) ? args.definition_of_done : []
        let item = null
        const warnings = []
        await store.mutateState(agent, async (current) => {
          if (current === null) throw new Error('no workflow run exists yet; the Lead must call team_flow_plan first')
          requireWritableRun(current, 'team_flow_item')
          assertRoleAllowed(settings, current, membership.name, 'team_flow_item')
          const taskIdByItem = new Map(current.items.filter((candidate) => typeof candidate.taskId === 'string').map((candidate) => [candidate.id, candidate.taskId]))
          const blockedByTasks = (Array.isArray(args.blocked_by) ? args.blocked_by : [])
            .map((blocker) => taskIdByItem.get(String(blocker)))
            .filter((taskId) => typeof taskId === 'string')
          item = W.createItem(current, {
            by: membership.name,
            subject: args.subject,
            role: args.role,
            writeScopes,
            definitionOfDone,
            owner: args.owner,
            blockedBy: args.blocked_by,
            needsReview: args.needs_review,
            reviewers: args.reviewers,
            evidenceOptional: args.evidence_optional,
            leaseMinutes: args.lease_minutes,
            complexity: args.complexity,
            thinkingTier: args.thinking_tier,
            reviewDepth: args.review_depth,
            reviewProfile: args.review_profile,
            now: new Date().toISOString(),
            maxItems: settings.maxItems,
            allowScopeOverlap: current.settings?.allowScopeOverlap,
          })
          await runHook('taskCreated', {
            item: { id: item.id, subject: item.subject, role: item.role, owner: item.owner === '' ? null : item.owner, assignment: item.assignment, writeScopes: item.writeScopes },
            objective: current.objective,
            actor: membership.name,
          }, { agent, settings: current.settings, store, signal: exec?.signal })
          try {
            const task = await ctx.agentTeams.createTask(agent, {
              subject: item.subject.slice(0, 200),
              description: taskDescription(current, item).slice(0, 16_384),
              ...(blockedByTasks.length === 0 ? {} : { blockedBy: blockedByTasks }),
              ...(item.writeScopes.length === 0 ? {} : { writeScopes: item.writeScopes }),
              signal: exec.signal,
            })
            item.taskId = task.id
            if (item.owner === membership.name) {
              try {
                await ctx.agentTeams.updateTask(agent, { taskId: task.id, expectedRevision: task.revision, action: 'claim' })
              } catch (error) {
                warnings.push(`backing task ${task.id} not claimed: ${error instanceof Error ? error.message : String(error)}`)
              }
            }
          } catch (error) {
            warnings.push(`backing Team task not created: ${error instanceof Error ? error.message : String(error)}`)
          }
          if (typeof item.owner === 'string' && item.owner.length > 0 && typeof item.role === 'string' && item.role.length > 0) {
            current.roleAssignments = { ...(current.roleAssignments ?? {}), [item.owner]: current.roleAssignments?.[item.owner] ?? item.role }
          }
          return current
        })
        const notifications = []
        if (item.owner !== undefined && item.owner !== null && item.owner !== '' && item.owner !== membership.name) {
          const failure = await sendPeer(roster, agent, item.owner, `[ITEM] ${membership.name} created ${item.id} "${item.subject}" for you.\nScope: ${item.writeScopes.join(', ')}\nDoD:\n${item.definitionOfDone.map((entry) => `- ${entry}`).join('\n')}\nAction: call team_flow_status, then do the work and report with team_flow_report.`, exec.signal)
          if (failure === null) notifications.push(item.owner)
          else warnings.push(failure)
        } else if (item.owner === '' || item.owner === null || item.owner === undefined) {
          const targets = audienceFor(await store.readState(agent), membership.name)
          for (const target of targets) {
            const failure = await sendPeer(roster, agent, target, `[ITEM] open queue item ${item.id} "${item.subject}" published by ${membership.name}: claim it with team_flow_work {action:"claim", item_id:"${item.id}"}.`, exec.signal)
            if (failure === null) notifications.push(target)
            else warnings.push(failure)
          }
        }
        const cwd = store.workingDir(agent)
        await autoProvisionWorktrees({ cwd, state: await store.readState(agent), agent, store }).catch(() => {})
        const state = await store.readState(agent)
        refreshMemberTools?.(agent, null, state)
        return {
          item_id: item.id,
          subject: item.subject,
          owner: item.owner === '' || item.owner === null || item.owner === undefined ? null : item.owner,
          assignment: item.assignment,
          status: item.status,
          task_id: item.taskId ?? null,
          origin: item.origin ?? 'member',
          created_by: item.createdBy ?? membership.name,
          notifications,
          warnings,
          next_actions: state === null ? [] : W.nextActions(state, { me: { name: membership.name, role: membership.role }, role: membership.role, members: (await roster.listMembers(agent)).map((member) => ({ name: member.name, role: member.role })), settings: state.settings, now: new Date().toISOString() }),
        }
      },
    },
    {
      name: 'team_flow_talk',
      description:
        'Peer channel: message a teammate or "team".',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string' },
          kind: { type: 'string', enum: [...W.CHANNEL_KINDS] },
          text: { type: 'string' },
          item_id: { type: 'string' },
          finding_id: { type: 'string' },
          reply_to: { type: 'string' },
        },
        required: ['target', 'text'],
        additionalProperties: false,
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          message_id: { type: 'string' },
          from: { type: 'string' },
          target: { type: 'string' },
          delivered_to: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['message_id'],
      }),
      async execute(args, exec) {
        const { agent, membership } = resolveCaller(roster, exec, 'team_flow_talk')
        const rawTarget = String(args.target ?? '').trim()
        const text = String(args.text ?? '').trim()
        if (text.length === 0) throw new Error('team_flow_talk needs non-empty text')
        let to = 'team'
        if (rawTarget !== 'team') {
          to = rawTarget
          if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(to)) throw new Error(`target "${to}" is not a member name (lower-kebab-case, digits allowed)`)
          if (!(await isLiveMember(roster, agent, to))) {
            throw new Error(`"${to}" is not in the live roster; call team_flow_status to see the members, or use target:"team"`)
          }
        }
        let message = null
        await store.mutateState(agent, (current) => {
          if (current === null) throw new Error('no workflow run exists yet; the Lead must call team_flow_plan first')
          requireWritableRun(current, 'team_flow_talk')
          message = W.postChannelMessage(current, {
            from: membership.name,
            to,
            kind: args.kind,
            text,
            itemId: args.item_id,
            findingId: args.finding_id,
            replyTo: args.reply_to,
            now: new Date().toISOString(),
          })
          return current
        })
        const warnings = []
        const delivered = []
        const targets = to === 'team' ? audienceFor(await store.readState(agent), membership.name) : [to]
        const prefix = `[CHANNEL ${message.id}] ${membership.name}${to === 'team' ? ' (to team)' : ''}${args.item_id ? ` [item ${args.item_id}]` : ''}: `
        for (const name of targets) {
          const failure = await sendPeer(roster, agent, name, `${prefix}${text}`, exec.signal)
          if (failure === null) delivered.push(name)
          else warnings.push(failure)
        }
        return { message_id: message.id, from: membership.name, target: to, delivered_to: delivered, warnings }
      },
    },
  ]
}
