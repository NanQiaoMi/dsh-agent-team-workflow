/**
 * Review tools: `team_flow_review_submit` and `team_flow_review_respond`
 * (extracted from `execution-and-review.js`, docs/46 S1).
 */

import { maybeConcludeTurn } from '../actionable.js'
import { reReviewRequestMessage, reviewRequestMessageWithHead } from '../protocol.js'
import { notifyOwnerAfterVerdict } from '../review-notify.js'
import { classifyDiffRisk, normalizeDodChecks } from '../review-policy.js'
import { runHostVerifyIfEnabled } from '../host-verify.js'
import * as W from '../workflow.js'
import { autoCommitWorktreeIfSafe, worktreeHeadReader } from '../worktree-manager.js'
import { mergeAndProvisionAfterApproval } from '../review-merge.js'
import {
  clip,
  formatToolValidationError,
  isLiveMember,
  jsonOutput,
  requireWritableRun,
  resolveCaller,
  resolveWorktreeHead,
  reviewDiffFor,
  runHook,
  sendPeer,
  syncTaskReopen,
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
      name: 'team_flow_review_submit',
      description:
        'Reviewer verdict',
      parameters: {
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          verdict: { type: 'string', enum: ['approve', 'approve_with_nits', 'request_changes', 'block'] },
          summary: { type: 'string' },
          findings: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                severity: { type: 'string', enum: ['blocker', 'major', 'minor', 'nit'] },
                file: { type: 'string' },
                line: { type: 'integer' },
                claim: { type: 'string' },
              },
              required: ['severity', 'claim'],
            },
          },
          evidence_checked: { type: 'array', items: { type: 'string' } },
          dod_checks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                item: { type: 'string' },
                status: { type: 'string', enum: ['pass', 'fail', 'na'] },
                note: { type: 'string' },
              },
              required: ['item', 'status'],
            },
          },
        },
        required: ['item_id', 'verdict', 'summary', 'findings', 'evidence_checked'],
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          verdict: { type: 'string' },
          item_status: { type: 'string' },
          next_reviewer: {},
          notified: { type: 'array', items: { type: 'string' } },
          wake_suppressed: { type: 'array', items: { type: 'string' } },
          sync_warnings: { type: 'array', items: { type: 'string' } },
          next_actions: { type: 'array', items: { type: 'string' } },
        },
      }),
      async execute(args, exec) {
        const { agent, membership } = resolveCaller(roster, exec, 'team_flow_review_submit')
        const now = new Date().toISOString()
        const findings = (Array.isArray(args.findings) ? args.findings : []).map((finding, index) => ({
          id: finding?.id === undefined ? `F${index + 1}` : String(finding.id),
          severity: String(finding?.severity ?? 'major'),
          file: finding?.file === undefined ? null : String(finding.file),
          line: Number.isInteger(finding?.line) ? finding.line : null,
          claim: clip(String(finding?.claim ?? '').trim(), 2000),
          suggestion: finding?.suggestion === undefined ? null : clip(finding.suggestion, 1000),
        }))
        for (const finding of findings) {
          if (!W.SEVERITIES.includes(finding.severity)) throw new Error(`finding "${finding.id}" has severity "${finding.severity}"; use one of ${W.SEVERITIES.join('/')}`)
          if (finding.claim.length === 0) throw new Error(`finding "${finding.id}" needs a non-empty claim`)
        }
        if (!W.VERDICTS.includes(args.verdict)) throw new Error(`verdict must be one of ${W.VERDICTS.join('/')}`)
        const dodChecks = normalizeDodChecks(args.dod_checks)

        let outcome = null
        let state = await store.mutateState(agent, async (current) => {
          if (current === null) throw new Error('no workflow run exists yet')
          requireWritableRun(current, 'team_flow_review_submit')
          const runCfg = effectiveRunSettings(current, settings)
          if (
            runCfg.nitTolerance !== false &&
            args.verdict === 'request_changes' &&
            findings.length > 0 &&
            findings.every((f) => f.severity === 'nit')
          ) {
            throw new Error(
              formatToolValidationError({
                tool: 'team_flow_review_submit',
                reason:
                  'all findings have "nit" severity. Non-blocking stylistic notes do not justify a blocking rework cycle. Use verdict: "approve_with_nits" to record observations without blocking the run, or elevate at least one finding to "minor", "major", or "blocker" if author rework is necessary.',
                missing: ['verdict: "approve_with_nits" or >=1 non-nit finding'],
                example: {
                  item_id: String(args.item_id ?? 'W1'),
                  verdict: 'approve_with_nits',
                  summary: 'Approved with minor style observations',
                  findings,
                  evidence_checked: ['diff and tests verified'],
                },
              }),
            )
          }
          const item = W.findItem(current, String(args.item_id ?? ''))
          const pending = W.pendingReviewFor(item, membership.name) ?? W.pendingReview(item)
          if (pending === null) throw new Error(`item "${item.id}" has no pending review for you`)
          if (pending.reviewer !== membership.name) {
            throw new Error(`the pending review of "${item.id}" is assigned to "${pending.reviewer}", not "${membership.name}". Do not review items assigned to a peer.`)
          }
          const evidenceChecked = (Array.isArray(args.evidence_checked) ? args.evidence_checked : []).map((entry) => String(entry))
          if (W.isApproving(args.verdict) && evidenceChecked.length === 0 && runCfg.requireReviewEvidence !== false) {
            throw new W.WorkflowError(
              'an approving verdict must declare what you actually inspected in evidence_checked (read the files, re-run a command, or quote the evidence you checked)',
              'WORKFLOW_REVIEW_EVIDENCE_REQUIRED',
            )
          }
          if (W.isApproving(args.verdict)) {
            await runHook('taskCompleted', {
              item: { id: item.id, subject: item.subject, owner: item.owner, writeScopes: item.writeScopes, status: item.status },
              verdict: args.verdict,
              reviewer: membership.name,
            }, { agent, settings: runCfg, store, signal: exec?.signal })
          }
          const reviewedSha = await resolveWorktreeHead(item)
          outcome = W.applyReviewSubmit(current, {
            itemId: item.id,
            reviewer: membership.name,
            verdict: args.verdict,
            summary: clip(String(args.summary ?? '').trim(), 4000),
            findings,
            evidenceChecked,
            dodChecks,
            settings: runCfg,
            reviewedSha,
            now,
          })
          if (runCfg.archiveApprovedItems && outcome.item.status === W.ITEM_STATUS.APPROVED) {
            const archivePath = await store.archiveItem(agent, outcome.item)
            outcome.item.archived = true
            if (outcome.item.report) {
              outcome.item.report.archived = true
              outcome.item.report.archivePath = archivePath
              outcome.item.report.evidence = []
              outcome.item.report.openQuestions = []
              outcome.item.report.risks = []
            }
            if (Array.isArray(outcome.item.reviews)) {
              outcome.item.reviews = outcome.item.reviews.map((r) => ({
                round: r.round,
                reviewer: r.reviewer,
                status: r.status ?? 'submitted',
                verdict: r.verdict ?? r.status,
                reportSeq: r.reportSeq ?? 0,
                // Timestamps stay on the board: the efficiency view measures review time from them.
                requestedAt: r.requestedAt ?? null,
                submittedAt: r.submittedAt ?? null,
                evidenceChecked: r.evidenceChecked ?? ['archived'],
                findingsCount: Array.isArray(r.findings) ? r.findings.length : 0,
                findings: [],
                archived: true,
              }))
            }
          }
          return current
        })
        const item = outcome.item
        const syncWarnings = []
        if (item.status === W.ITEM_STATUS.CHANGES_REQUESTED) {
          const reopened = await syncTaskReopen(roster, ctx, agent, item.taskId)
          if (reopened !== null) syncWarnings.push(reopened)
        }
        const notified = []
        const wakeSuppressed = []
        const teamKey = state.teamId ?? store.teamIdOf?.(agent) ?? agent.id
        const effective = effectiveRunSettings(state, settings)
        await notifyOwnerAfterVerdict({
          send: (target, text) => sendPeer(roster, agent, target, text, exec.signal),
          settings: effective, state, item, review: outcome.review, teamKey, notified, wakeSuppressed, syncWarnings, orchestrator,
        })
        if (item.status === W.ITEM_STATUS.APPROVED) {
          state = await mergeAndProvisionAfterApproval({ cwd: store.workingDir(agent), state: { ...state, settings: effective }, itemId: item.id, agent, store, orchestrator })
        }
        if (outcome.nextReviewOpened === true && outcome.nextReviewer !== null && outcome.nextReviewer !== undefined) {
          if (!(await isLiveMember(roster, agent, outcome.nextReviewer))) {
            syncWarnings.push(W.reviewerAutoSpawns(effective) ? W.lazyReviewerHint(outcome.nextReviewer) : `next reviewer "${outcome.nextReviewer}" is not in the roster`)
          } else if (effective.autoNotify) {
            const cwd = store.workingDir(agent)
            const diff = await reviewDiffFor({ ctx, cwd, state, item, settings: effective })
            const failure = await sendPeer(roster, agent, outcome.nextReviewer, await reviewRequestMessageWithHead(state, item, diff, item.resolvedReview, { readHead: worktreeHeadReader(cwd) }), exec.signal)
            if (failure === null) {
              notified.push(outcome.nextReviewer)
              orchestrator?.markNotified?.(teamKey, 'wake-reviewer', outcome.nextReviewer, item.id, state.rev)
            } else syncWarnings.push(failure)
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
        return {
          item_id: item.id,
          verdict: outcome.review.verdict,
          item_status: item.status,
          next_reviewer: outcome.nextReviewer ?? null,
          notified,
          wake_suppressed: wakeSuppressed,
          sync_warnings: syncWarnings,
          next_actions: status.next_actions,
        }
      },
    },
    {
      name: 'team_flow_review_respond',
      description:
        'Owner answers open findings with evidence.',
      parameters: {
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          responses: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                finding_id: { type: 'string' },
                state: { type: 'string', enum: ['fixed', 'rebut', 'accepted_risk'] },
                evidence: { type: 'string' },
                note: { type: 'string' },
              },
              required: ['finding_id', 'state'],
            },
          },
        },
        required: ['item_id', 'responses'],
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          item_status: { type: 'string' },
          next_round: {},
          next_reviewer: {},
          escalated: { type: 'boolean' },
          notified: { type: 'array', items: { type: 'string' } },
          sync_warnings: { type: 'array', items: { type: 'string' } },
          next_actions: { type: 'array', items: { type: 'string' } },
        },
      }),
      async execute(args, exec) {
        const { agent, membership } = resolveCaller(roster, exec, 'team_flow_review_respond')
        const now = new Date().toISOString()
        const responses = (Array.isArray(args.responses) ? args.responses : []).map((response) => ({
          findingId: String(response?.finding_id ?? ''),
          state: String(response?.state ?? ''),
          evidence: response?.evidence === undefined ? null : clip(response.evidence, 2000),
          note: response?.note === undefined ? null : clip(response.note, 2000),
        }))
        for (const response of responses) {
          if (!W.FINDING_RESOLUTIONS.includes(response.state)) {
            throw new Error(
              formatToolValidationError({
                tool: 'team_flow_review_respond',
                reason: `response for "${response.findingId}" has state "${response.state}"; use one of ${W.FINDING_RESOLUTIONS.join('/')}`,
                missing: ['responses[].state'],
                example: { item_id: String(args.item_id ?? 'W1'), responses: [{ finding_id: response.findingId || 'F1', state: 'fixed', evidence: 'test passed' }] },
              }),
            )
          }
          if ((response.state === 'rebut' || response.state === 'accepted_risk') && (response.note === null || response.note.length === 0)) {
            throw new Error(
              formatToolValidationError({
                tool: 'team_flow_review_respond',
                reason: `response for "${response.findingId}" is ${response.state} and needs a note explaining why`,
                missing: ['responses[].note'],
                example: { item_id: String(args.item_id ?? 'W1'), responses: [{ finding_id: response.findingId || 'F1', state: response.state, evidence: '...', note: 'rationale here' }] },
              }),
            )
          }
        }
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
            if (autoCommit.outOfScope) {
              throw new Error(`team_flow_review_respond rejected: worktree has uncommitted changes outside declared writeScopes (${autoCommit.outside.join(', ')}).`)
            }
            throw new Error(`team_flow_review_respond rejected: failed to auto-commit worktree changes: ${autoCommit.error}`)
          }
          hostVerified = await runHostVerifyIfEnabled({
            cwd,
            snapshot: effectiveSnapshot,
            item: targetItem,
            settings: snapshotSettings,
            now,
            toolName: 'team_flow_review_respond',
            allowDeviation: false,
            cacheFile: settings.writeArtifacts === false ? null : (store.verifyCachePath?.(agent) ?? null),
            signal: exec?.signal ?? null,
          })
        }
        let outcome = null
        let state = await store.mutateState(agent, async (current) => {
          if (current === null) throw new Error('no workflow run exists yet')
          requireWritableRun(current, 'team_flow_review_respond')
          const runCfg = effectiveRunSettings(current, settings)
          const item = W.findItem(current, String(args.item_id ?? ''))
          if (item.owner !== membership.name) throw new Error(`item "${item.id}" belongs to "${item.owner}"; only the author may answer its review`)
          outcome = W.applyReviewRespond(current, { itemId: item.id, author: membership.name, responses, now, settings: runCfg })
          if (autoCommit?.committed === true) {
            outcome.item.git = {
              ...(outcome.item.git ?? {}),
              lastAutoCommitSha: autoCommit.sha ?? null,
              autoCommitCount: (outcome.item.git?.autoCommitCount ?? 0) + 1,
            }
            if (outcome.item.report && Array.isArray(autoCommit.files)) {
              const mergedFiles = Array.isArray(outcome.item.report.files) ? [...outcome.item.report.files] : []
              for (const committedFile of autoCommit.files) {
                const normalized = W.normalizePath(committedFile)
                if (normalized.length > 0 && !mergedFiles.includes(normalized)) mergedFiles.push(normalized)
              }
              outcome.item.report.files = mergedFiles
              outcome.item.resolvedReview = classifyDiffRisk({ files: mergedFiles, item: outcome.item, settings: runCfg })
            }
            W.appendEvent(current, { at: now, type: 'git/auto-commit', actor: 'worktree-manager', detail: `${item.id} (${autoCommit.files.length} file(s), ${autoCommit.sha?.slice(0, 7) ?? ''})` })
          }
          if (hostVerified !== null) {
            if (outcome.item.report) outcome.item.report.hostVerified = hostVerified
            W.appendEvent(current, { at: now, type: 'git/host-verified', actor: 'host', detail: `${item.id} ${hostVerified.ok ? 'passed' : 'failed'} (${hostVerified.commands.length} command(s), ${hostVerified.sha?.slice(0, 7) ?? 'workspace'})` })
            if (hostVerified.cacheHits > 0) {
              W.appendEvent(current, { at: now, type: 'verify/cache-hit', actor: 'host', detail: `${item.id} ${hostVerified.cacheHits} command(s)` })
            }
          }
          return current
        })
        const effective = effectiveRunSettings(state, settings)
        const item = outcome.item
        const syncWarnings = []
        const notified = []
        const teamKey = state.teamId ?? store.teamIdOf?.(agent) ?? agent.id
        if (outcome.escalated) {
          const escalation = state.escalations.at(-1)
          const failure = await sendPeer(
            roster,
            agent,
            'lead',
            `[BLOCKER] ${item.id} "${item.subject}" needs arbitration (escalation ${escalation?.id ?? 'unknown'}).\n${escalation?.detail ?? ''}\nCall team_flow_status, then resolve it with team_flow_escalate or record a gate override.`,
            exec.signal,
          )
          if (failure === null) {
            notified.push('lead')
            orchestrator?.markNotified?.(teamKey, 'arbitrate-escalation', 'lead', item.id, state.rev)
          } else syncWarnings.push(failure)
        } else {
          const targets = Array.isArray(outcome.nextReviewers) && outcome.nextReviewers.length > 0
            ? outcome.nextReviewers
            : (outcome.nextReviewer !== null && outcome.nextReviewer !== undefined ? [outcome.nextReviewer] : [])
          for (const targetReviewer of targets) {
            if (!(await isLiveMember(roster, agent, targetReviewer))) {
              syncWarnings.push(W.reviewerAutoSpawns(effective) ? W.lazyReviewerHint(targetReviewer) : `reviewer "${targetReviewer}" is not in the roster`)
            } else if (effective.autoNotify) {
              const previousReview = item.reviews.filter((r) => r.status === 'submitted' && r.reviewer === targetReviewer).at(-1) ??
                item.reviews.filter((r) => r.status === 'submitted').at(-1) ?? null
              const diff = await reviewDiffFor({ ctx, cwd, state, item, settings: effective, sinceSha: previousReview?.reviewedSha ?? null })
              const msg = previousReview !== null
                ? reReviewRequestMessage(state, item, previousReview, diff)
                : await reviewRequestMessageWithHead(state, item, diff, item.resolvedReview, { readHead: worktreeHeadReader(cwd) })
              const failure = await sendPeer(roster, agent, targetReviewer, msg, exec.signal)
              if (failure === null) {
                notified.push(targetReviewer)
                orchestrator?.markNotified?.(teamKey, 'wake-reviewer', targetReviewer, item.id, state.rev)
              } else syncWarnings.push(failure)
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
        return {
          item_id: item.id,
          item_status: item.status,
          next_round: outcome.nextReview?.round ?? null,
          next_reviewer: outcome.nextReviewer ?? null,
          escalated: outcome.escalated === true,
          notified,
          sync_warnings: syncWarnings,
          next_actions: status.next_actions,
        }
      },
    },
  ]
}
