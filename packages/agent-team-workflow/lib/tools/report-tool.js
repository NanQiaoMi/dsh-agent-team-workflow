/**
 * Work report tool: `team_flow_report` (extracted from `execution-and-review.js`, docs/46 S1).
 */

import { maybeConcludeTurn } from '../actionable.js'
import { validateItemHandoff } from '../devkit.js'
import { reviewRequestMessageWithHead } from '../protocol.js'
import { classifyDiffRisk } from '../review-policy.js'
import { runHostVerifyIfEnabled } from '../host-verify.js'
import * as W from '../workflow.js'
import { autoCommitWorktreeIfSafe, findMisplacedMainCheckoutFiles, worktreeHeadReader } from '../worktree-manager.js'
import { mergeAndProvisionAfterApproval } from '../review-merge.js'
import {
  assertRoleAllowed,
  clip,
  formatToolValidationError,
  isLiveMember,
  jsonOutput,
  reportView,
  requireWritableRun,
  resolveCaller,
  reviewDiffFor,
  sendPeer,
  syncTaskComplete,
} from './shared.js'

function effectiveRunSettings(state, settings) {
  if (!state?.settings || typeof state.settings !== 'object') return settings
  const merged = { ...settings }
  for (const [key, value] of Object.entries(state.settings)) {
    if (value !== undefined) merged[key] = value
  }
  return merged
}

export function buildDomainTools({ ctx, roster, settings, store, orchestrator, triggerOrchestrator }) {
  return [
    {
      name: 'team_flow_report',
      description:
        'Owner-only. Submit the work report to start review.',
      parameters: {
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          summary: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          commands: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                command: { type: 'string' },
                exit_code: { type: 'integer' },
                note: { type: 'string' },
              },
              required: ['command', 'exit_code'],
            },
          },
          evidence: { type: 'array', items: { type: 'string' } },
          open_questions: { type: 'array', items: { type: 'string' } },
          risks: { type: 'array', items: { type: 'string' } },
          deviation: { type: 'string' },
          handoff_packet: {
            type: 'object',
            properties: {
              contract_id: { type: 'string' },
              entry: { type: 'string' },
              exports: { type: 'array', items: { type: 'string' } },
              notes: { type: 'string' },
            },
          },
        },
        required: ['item_id', 'summary', 'files'],
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          status: { type: 'string' },
          reported: { type: 'boolean' },
          files: { type: 'array', items: { type: 'string' } },
          commands: { type: 'array', items: {} },
          review_round: {},
          reviewer: {},
          handoff_packet: {},
          contract_validation: {},
          contract_warnings: { type: 'array', items: { type: 'string' } },
          scope_warnings: { type: 'array', items: { type: 'string' } },
          sequence_warnings: { type: 'array', items: { type: 'string' } },
          sync_warnings: { type: 'array', items: { type: 'string' } },
          notified: { type: 'array', items: { type: 'string' } },
          next_actions: { type: 'array', items: { type: 'string' } },
        },
      }),
      async execute(args, exec) {
        const { agent, membership } = resolveCaller(roster, exec, 'team_flow_report')
        let outcome = null
        const now = new Date().toISOString()
        const commands = (Array.isArray(args.commands) ? args.commands : []).map((command) => ({
          command: String(command?.command ?? '').trim(),
          exitCode: Number.isInteger(command?.exit_code) ? command.exit_code : null,
          note: command?.note === undefined ? null : String(command.note),
        }))
        const files = (Array.isArray(args.files) ? args.files : []).map((file) => W.normalizePath(file)).filter((file) => file.length > 0)
        const cwd = store.workingDir(agent)
        const snapshot = await store.readState(agent)
        const snapshotSettings = effectiveRunSettings(snapshot, settings)
        const targetItem = snapshot?.items?.find((it) => it.id === String(args.item_id ?? ''))
        if (targetItem && W.isItemBlockedByExternalReview(snapshot, targetItem, { settings: snapshotSettings })) {
          const ext = snapshot.externalReview
          throw new Error(
            `team_flow_report blocked: external review checkpoint is awaiting on wave ${ext?.wave ?? 0} (${(ext?.itemIds ?? []).join(', ')}); downstream item "${targetItem.id}" cannot report until the external reviewer approves.`,
          )
        }
        let autoCommit = null
        let hostVerified = null
        if (targetItem && targetItem.owner === membership.name && targetItem.status !== W.ITEM_STATUS.APPROVED) {
          const effectiveSnapshot = snapshot ? { ...snapshot, settings: snapshotSettings } : snapshot
          autoCommit = await autoCommitWorktreeIfSafe({ cwd, state: effectiveSnapshot, item: targetItem })
          if (autoCommit.ok === false) {
            if (autoCommit.outOfScope && !args.deviation) {
              throw new Error(
                `team_flow_report rejected: worktree has uncommitted changes outside declared writeScopes (${autoCommit.outside.join(', ')}). Revert or move them inside scope before reporting, or explain in "deviation".`,
              )
            }
            if (!autoCommit.outOfScope && !args.deviation) {
              throw new Error(`team_flow_report rejected: failed to auto-commit worktree changes: ${autoCommit.error}`)
            }
          } else if (autoCommit.committed === true && Array.isArray(autoCommit.files)) {
            for (const committedFile of autoCommit.files) {
              const normalized = W.normalizePath(committedFile)
              if (normalized.length > 0 && !files.includes(normalized)) {
                files.push(normalized)
              }
            }
          }
          if (
            autoCommit?.ok !== false &&
            autoCommit?.clean === true &&
            snapshotSettings.preReportCheck !== false &&
            !args.deviation &&
            files.length > 0 &&
            targetItem.git?.worktreePath
          ) {
            const misplaced = await findMisplacedMainCheckoutFiles({ cwd, item: targetItem, reportedFiles: files })
            if (misplaced.length > 0) {
              throw new Error(
                `team_flow_report rejected: item "${targetItem.id}" has an isolated worktree (${targetItem.git.worktree ?? targetItem.git.worktreePath}), but edits (${misplaced.slice(0, 8).join(', ')}) were modified in the main checkout instead of the item worktree (worktree branch has 0 commits). Apply your changes inside ${targetItem.git.worktree ?? targetItem.git.worktreePath} and restore the main checkout before reporting, or explain in "deviation".`,
              )
            }
          }
          hostVerified = await runHostVerifyIfEnabled({
            cwd,
            snapshot: effectiveSnapshot,
            item: targetItem,
            settings: snapshotSettings,
            now,
            toolName: 'team_flow_report',
            allowDeviation: Boolean(args.deviation),
            cacheFile: settings.writeArtifacts === false ? null : (store.verifyCachePath?.(agent) ?? null),
            signal: exec?.signal ?? null,
          })
        }
        const handoffPacket = args.handoff_packet && typeof args.handoff_packet === 'object'
          ? {
              contract_id: args.handoff_packet.contract_id ? String(args.handoff_packet.contract_id).trim() : null,
              entry: args.handoff_packet.entry ? String(args.handoff_packet.entry).trim() : null,
              exports: (Array.isArray(args.handoff_packet.exports) ? args.handoff_packet.exports : []).map((e) => String(e).trim()).filter(Boolean),
              notes: args.handoff_packet.notes ? clip(String(args.handoff_packet.notes).trim(), 1000) : null,
            }
          : null
        const contractValidation = handoffPacket?.contract_id
          ? await validateItemHandoff(cwd, handoffPacket)
          : null
        if (handoffPacket && contractValidation && contractValidation.skipped !== true) {
          if ((!handoffPacket.exports || handoffPacket.exports.length === 0) && Array.isArray(contractValidation.actualExports)) {
            handoffPacket.exports = contractValidation.actualExports
          }
          handoffPacket.validation = {
            ok: contractValidation.ok,
            contractId: contractValidation.contractId,
            missing: contractValidation.missing ?? [],
            error: contractValidation.error ?? null,
          }
        }
        const report = {
          summary: clip(String(args.summary ?? '').trim(), 4000),
          files,
          commands,
          evidence: (Array.isArray(args.evidence) ? args.evidence : []).map((entry) => clip(entry, 1000)),
          openQuestions: (Array.isArray(args.open_questions) ? args.open_questions : []).map((entry) => clip(entry, 1000)),
          risks: (Array.isArray(args.risks) ? args.risks : []).map((entry) => clip(entry, 1000)),
          deviation: args.deviation === undefined ? null : clip(args.deviation, 2000),
          contractValidation: contractValidation && contractValidation.skipped !== true ? contractValidation : null,
          hostVerified,
        }
        let state = await store.mutateState(agent, (current) => {
          if (current === null) throw new Error('no workflow run exists yet; the Lead must call team_flow_plan first')
          requireWritableRun(current, 'team_flow_report')
          const runCfg = effectiveRunSettings(current, settings)
          assertRoleAllowed(runCfg, current, membership.name, 'team_flow_report')
          const item = W.findItem(current, String(args.item_id ?? ''))
          if (item.owner !== membership.name) {
            throw new Error(`item "${item.id}" belongs to "${item.owner}"; only its owner may report it. If the owner is stuck, message it or escalate.`)
          }
          if (item.status === W.ITEM_STATUS.APPROVED) throw new Error(`item "${item.id}" is already approved; do not report it again`)

          if (runCfg.preReportCheck !== false) {
            const failedCommands = commands.filter((c) => Number.isInteger(c.exitCode) && c.exitCode !== 0)
            if (failedCommands.length > 0 && !args.deviation) {
              const summary = failedCommands.map((c) => `"${c.command}" (exit code ${c.exitCode})`).join(', ')
              throw new Error(
                formatToolValidationError({
                  tool: 'team_flow_report',
                  reason: `verification command failed: ${summary}. Fix the failing command(s) before reporting, or explain the failure in "deviation".`,
                  missing: ['commands[].exit_code === 0'],
                  example: { item_id: item.id, summary: '...', files: ['...'], commands: [{ command: 'npm test', exit_code: 0 }], evidence: ['...'] },
                }),
              )
            }
            if (runCfg.strictScopes) {
              const outside = files.filter((f) => item.writeScopes.length > 0 && !item.writeScopes.some((s) => W.pathInScope(f, s)))
              if (outside.length > 0 && !args.deviation) {
                throw new Error(
                  formatToolValidationError({
                    tool: 'team_flow_report',
                    reason: `modified files outside declared writeScopes (${outside.join(', ')}). In strictScopes mode, revert outside files or explain in "deviation".`,
                    missing: ['files inside writeScopes'],
                    example: { item_id: item.id, files: item.writeScopes, deviation: 'explain why out-of-scope file was modified' },
                  }),
                )
              }
            }
            if (runCfg.strictContracts && contractValidation && !contractValidation.ok && !args.deviation) {
              const summary = contractValidation.error || `missing required methods [${contractValidation.missing.join(', ')}]`
              throw new Error(
                formatToolValidationError({
                  tool: 'team_flow_report',
                  reason: `contract "${contractValidation.contractId}" violation: ${summary}. Fix missing exports or explain in "deviation".`,
                  missing: contractValidation.missing ?? [],
                  example: { item_id: item.id, handoff_packet: { contract_id: contractValidation.contractId, entry: '...', exports: ['...'] } },
                }),
              )
            }
          }

          const applied = W.applyReport(current, { itemId: item.id, caller: membership.name, report, handoffPacket, now, settings: runCfg })
          if (autoCommit?.committed === true) {
            applied.item.git = {
              ...(applied.item.git ?? {}),
              lastAutoCommitSha: autoCommit.sha ?? null,
              autoCommitCount: (applied.item.git?.autoCommitCount ?? 0) + 1,
            }
            W.appendEvent(current, {
              at: now,
              type: 'git/auto-commit',
              actor: 'worktree-manager',
              detail: `${item.id} (${autoCommit.files.length} file(s), ${autoCommit.sha?.slice(0, 7) ?? ''})`,
            })
          }
          if (hostVerified !== null) {
            W.appendEvent(current, {
              at: now,
              type: 'git/host-verified',
              actor: 'host',
              detail: `${item.id} ${hostVerified.ok ? 'passed' : 'failed'} (${hostVerified.commands.length} command(s), ${hostVerified.sha?.slice(0, 7) ?? 'workspace'})`,
            })
            if (hostVerified.cacheHits > 0) {
              W.appendEvent(current, { at: now, type: 'verify/cache-hit', actor: 'host', detail: `${item.id} ${hostVerified.cacheHits} command(s)` })
            }
          }
          applied.item.resolvedReview = classifyDiffRisk({ files: applied.item.report.files, item: applied.item, settings: runCfg })
          outcome = applied
          return current
        })
        const effective = effectiveRunSettings(state, settings)
        const item = outcome.item
        const scopeWarnings = item.report.files.filter((file) => item.writeScopes.length > 0 && !item.writeScopes.some((scope) => W.pathInScope(file, scope)))
        const syncWarnings = []
        const completed = await syncTaskComplete(ctx, agent, item.taskId)
        if (completed !== null) syncWarnings.push(completed)
        const notified = []
        const teamKey = state.teamId ?? store.teamIdOf?.(agent) ?? agent.id
        if (item.status === W.ITEM_STATUS.ESCALATED) {
          const escalation = state.escalations.at(-1)
          const failure = await sendPeer(
            roster,
            agent,
            'lead',
            `[BLOCKER] ${item.id} "${item.subject}" needs arbitration after reporting (escalation ${escalation?.id ?? 'unknown'}).\n${escalation?.detail ?? ''}\nCall team_flow_status, then resolve it with team_flow_escalate or record a gate override.`,
            exec.signal,
          )
          if (failure === null) {
            notified.push('lead')
            orchestrator?.markNotified?.(teamKey, 'arbitrate-escalation', 'lead', item.id, state.rev)
          } else syncWarnings.push(failure)
        } else if (item.status === W.ITEM_STATUS.APPROVED) {
          state = await mergeAndProvisionAfterApproval({ cwd, state: { ...state, settings: effective }, itemId: item.id, agent, store, orchestrator })
        } else {
          const reviewTargets = Array.isArray(outcome.nextReviewers) && outcome.nextReviewers.length > 0
            ? outcome.nextReviewers
            : (outcome.review !== null && outcome.nextReviewer !== null ? [outcome.nextReviewer] : [])
          if (reviewTargets.length > 0) {
            const cwd = store.workingDir(agent)
            const diff = await reviewDiffFor({ ctx, cwd, state, item, settings: effective })
            const risk = classifyDiffRisk({ files: item.report.files, diff, item, settings: effective })
            if (risk.depth !== item.resolvedReview?.depth || risk.changedLines !== item.resolvedReview?.changedLines || risk.profile !== item.resolvedReview?.profile) {
              item.resolvedReview = risk
              state = await store.mutateState(agent, (current) => {
                if (current === null) return current
                const target = W.findItem(current, item.id)
                target.resolvedReview = risk
                return current
              })
            }
            for (const targetReviewer of reviewTargets) {
              if (!(await isLiveMember(roster, agent, targetReviewer))) {
                syncWarnings.push(W.reviewerAutoSpawns(effective)
                  ? W.lazyReviewerHint(targetReviewer)
                  : `reviewer "${targetReviewer}" is not in the roster; spawn it with the reviewer prompt from team_flow_plan, then the author can re-report or the Lead can re-notify.`)
              } else if (effective.autoNotify) {
                const failure = await sendPeer(roster, agent, targetReviewer, await reviewRequestMessageWithHead(state, item, diff, risk, { readHead: worktreeHeadReader(cwd) }), exec.signal)
                if (failure === null) {
                  notified.push(targetReviewer)
                  orchestrator?.markNotified?.(teamKey, 'wake-reviewer', targetReviewer, item.id, state.rev)
                } else syncWarnings.push(failure)
              }
            }
          }
        }
        const status = W.buildStatus(state, {
          me: { name: membership.name, role: membership.role },
          role: membership.role,
          settings: effective,
          members: [],
          artifacts: {},
        })
        triggerOrchestrator(agent)
        // Terminal turn (opt-in): failures above throw, so only success arrives.
        maybeConcludeTurn({ exec, settings: effective, state, name: membership.name, exceptItemId: item.id })
        const contractWarnings = contractValidation && !contractValidation.ok
          ? [contractValidation.error || `contract "${contractValidation.contractId}" missing methods: [${contractValidation.missing.join(', ')}]`]
          : []
        return {
          ...reportView(item),
          status: item.status,
          review_round: outcome.review?.round ?? null,
          reviewer: outcome.nextReviewer,
          handoff_packet: item.handoffPacket ?? null,
          contract_validation: contractValidation && contractValidation.skipped !== true ? contractValidation : null,
          contract_warnings: contractWarnings,
          scope_warnings: scopeWarnings,
          sequence_warnings: item.report?.sequenceWarnings ?? [],
          sync_warnings: syncWarnings,
          notified,
          host_verified: hostVerified,
          auto_commit: autoCommit?.committed === true ? { committed: true, sha: autoCommit.sha ?? null, files: autoCommit.files } : null,
          next_actions: item.status === W.ITEM_STATUS.IN_REVIEW ? ['Stop and let the reviewer work; the Lead will message you if changes are requested.'] : status.next_actions,
        }
      },
    },
  ]
}
