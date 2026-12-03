/**
 * Structured peer notifications: review requests, outcomes, status lines and stall nudges.
 *
 * Split out of `lib/protocol.js` (docs/45 H2); import through that barrel.
 */

import { outstandingReviewers, pendingReview, submittedRounds } from '../workflow.js'
import { classifyDiffRisk, renderReviewRubric } from '../review-policy.js'
import { normalizeVerifyCommands } from '../verify-command.js'
import { bullets, clipText } from './shared.js'

/** @returns a compact findings digest for a peer notification. */
export function findingDigest(review, maxFindings = 8) {
  if (review.findings.length === 0) return '- (no findings)'
  const findings = review.findings.slice(0, maxFindings)
  const lines = findings.map((finding) => {
    const claim = String(finding.claim ?? '')
    const clipped = claim.length > 400 ? `${claim.slice(0, 400)}…` : claim
    return `- ${finding.id} [${finding.severity}] ${finding.file ?? '(no file)'}${finding.line ? `:${finding.line}` : ''} — ${clipped}`
  })
  if (review.findings.length > maxFindings) lines.push(`- … ${review.findings.length - maxFindings} more finding(s); read the review record for the rest.`)
  return lines.join('\n')
}

/**
 * Build the optional standard-review reuse hint. It requires the opt-in flag,
 * a standard-depth review, a snapshot SHA that still matches the current HEAD,
 * and full coverage of the run's configured verification commands.
 * @param options - `{ state, item, depth, headSha }`
 * @returns hint text with a leading newline, or ''.
 */
export function hostVerifyReuseHint({ state, item, depth = null, headSha = null } = {}) {
  if (state?.settings?.reviewReuseHostVerify !== true) return ''
  const effectiveDepth = depth ?? item?.resolvedReview?.depth
  if (effectiveDepth !== 'standard') return ''
  const hv = item?.report?.hostVerified
  if (!hv || hv.ok !== true || !Array.isArray(hv.commands) || hv.commands.length === 0) return ''
  if (typeof hv.sha !== 'string' || hv.sha.length === 0) return ''
  if (typeof headSha !== 'string' || headSha.length === 0 || hv.sha !== headSha) return ''
  const expected = normalizeVerifyCommands(state?.settings?.gitVerifyCommands)
  if (expected.length === 0) return ''
  const verified = new Map(hv.commands.map((entry) => [String(entry?.command ?? '').trim(), entry]))
  const uncovered = expected.filter((entry) => {
    const result = verified.get(entry.command)
    return result === undefined || (result.exitCode !== 0 && result.allowedFailure !== true)
  })
  if (uncovered.length > 0) return ''
  const shaTag = hv.sha.slice(0, 7)
  return `\nStandard-review reuse: host snapshot ${shaTag} matches the current HEAD and covers every configured verification command. You may reuse it instead of re-running the full suite, but you must sample-check at least one command or one key file yourself, and cite "hostVerified:${shaTag}" plus that sample in evidence_checked.`
}

/**
 * Async review request that resolves the current HEAD only when the reuse flag
 * and depth make the extra git probe worthwhile.
 * @param state - run state.
 * @param item - item under review.
 * @param diff - optional diff text.
 * @param risk - optional resolved review risk.
 * @param options - `{ readHead }` where readHead is `(item) => Promise<string|null>`.
 * @returns self-contained message text.
 */
export async function reviewRequestMessageWithHead(state, item, diff = null, risk = null, options = {}) {
  const readHead = typeof options.readHead === 'function' ? options.readHead : null
  const depth = (risk ?? item?.resolvedReview)?.depth
  const headSha = state?.settings?.reviewReuseHostVerify === true &&
    depth === 'standard' &&
    item?.report?.hostVerified?.ok === true &&
    readHead !== null
    ? await readHead(item).catch(() => null)
    : null
  return reviewRequestMessage(state, item, diff, risk, { headSha })
}

/**
 * Render the message the engine sends when a review becomes pending.
 * @param state - run state.
 * @param item - item under review.
 * @param diff - optional diff text.
 * @param risk - optional resolved review risk.
 * @param options - `{ headSha }` current HEAD used by the standard-review hint.
 * @returns self-contained message text.
 */
export function reviewRequestMessage(state, item, diff = null, risk = null, options = {}) {
  const review = pendingReview(item)
  const report = item.report
  const effectiveRisk = risk ?? item.resolvedReview ?? classifyDiffRisk({ files: report?.files ?? [], diff, item, settings: state?.settings })
  const rubricBlock = renderReviewRubric({
    depth: effectiveRisk.depth,
    profile: effectiveRisk.profile,
    definitionOfDone: item.definitionOfDone,
    reasons: effectiveRisk.reasons,
  })
  const wt = item.git?.worktreePath ? `\nWorktree path: ${item.git.worktreePath}` : ''
  const hv = report?.hostVerified
  let hostVerifiedSection = ''
  if (hv && hv.ok === true && Array.isArray(hv.commands) && hv.commands.length > 0) {
    const shaTag = hv.sha ? hv.sha.slice(0, 7) : 'ok'
    const fastPathHint = effectiveRisk.depth === 'light'
      ? `\nLight-review fast-path: the host already executed and verified the commands above on this snapshot. Do NOT re-run identical test commands; focus on diff correctness, scope, and DoD coverage, and cite "hostVerified:${shaTag}" in evidence_checked.`
      : ''
    const cacheHint = Number.isFinite(hv.cacheHits) && hv.cacheHits > 0
      ? `\nCache: ${hv.cacheHits} command(s) reused for this exact repository content.`
      : ''
    const reuseHint = hostVerifyReuseHint({ state, item, depth: effectiveRisk.depth, headSha: options?.headSha ?? null })
    hostVerifiedSection = `\n\n# Host-Verified Evidence (Tamper-Proof)\nSnapshot SHA: ${hv.sha ? hv.sha.slice(0, 7) : 'workspace'}\n${bullets(hv.commands.map((c) => `\`${c.command}\` → exit ${c.exitCode}${c.allowedFailure === true ? ' (allowed)' : ''}${c.cached === true ? ' (cached)' : ''}`))}${cacheHint}${fastPathHint}${reuseHint}`
  }
  const diffSection = diff ? `\n\n# Code Changes (Diff)\n${diff}` : ''
  return `[REVIEW] ${item.id} "${item.subject}" is ready for your review (round ${review?.round ?? '?'}).${wt}

Author: ${item.owner}
Files reported:
${bullets(report?.files ?? [])}
Commands reported:
${bullets((report?.commands ?? []).map((command) => `\`${command.command}\` → exit ${command.exitCode}`))}
Author summary: ${clipText(report?.summary ?? '(missing)', 900)}
Author-declared risks: ${bullets((report?.risks ?? []).slice(0, 3).map((riskEntry) => clipText(riskEntry, 200)), 'none')}${hostVerifiedSection}${diffSection}

Definition of done:
${bullets(item.definitionOfDone)}

${rubricBlock}

Action: inspect the changes and evidence above, then call team_flow_review_submit with a verdict, findings, evidence_checked, and dod_checks. Run id ${state.runId}.`
}

/**
 * Render an incremental re-review request carrying the author's per-finding
 * responses and the delta diff since the previous review round.
 * @param state - run state.
 * @param item - item under re-review.
 * @param previousReview - previous submitted review record.
 * @param diff - optional incremental or scoped diff string.
 * @returns self-contained re-review message text.
 */
export function reReviewRequestMessage(state, item, previousReview, diff = null) {
  const review = pendingReview(item)
  const report = item.report
  const wt = item.git?.worktreePath ? `\nWorktree path: ${item.git.worktreePath}` : ''
  const findings = Array.isArray(previousReview?.findings) ? previousReview.findings : []
  const responseLines = findings.length === 0
    ? ['- (no prior findings recorded)']
    : findings.map((f) => {
        const res = f.resolution
        const statusText = res?.state ?? 'unresolved'
        const details = []
        if (res?.evidence) details.push(`evidence: ${clipText(res.evidence, 160)}`)
        if (res?.note) details.push(`note: ${clipText(res.note, 160)}`)
        const suffix = details.length > 0 ? ` | ${details.join(' | ')}` : ''
        const loc = `${f.file ?? '(no file)'}${f.line ? `:${f.line}` : ''}`
        const line = `- ${f.id} [${f.severity}] ${loc} -> ${statusText}${suffix}`
        return line.length > 300 ? `${line.slice(0, 299)}…` : line
      })
  const diffSection = diff ? `\n\n# Code Changes Since Previous Review\n${diff}` : ''
  const commands = bullets((report?.commands ?? []).map((command) => `\`${command.command}\` → exit ${command.exitCode}`))
  const prevInfo = previousReview ? ` (round ${review?.round ?? '?'}, addressing round ${previousReview.round} by ${previousReview.reviewer})` : ` (round ${review?.round ?? '?'})`
  const stdTag = item.resolvedReview ? ` [${item.resolvedReview.depth}/${item.resolvedReview.profile}]` : ''
  return `[REVIEW] ${item.id} "${item.subject}" — re-review ready${prevInfo}${stdTag}.${wt}

Author: ${item.owner}
Commands reported:
${commands}

Author responses to prior findings:
${responseLines.join('\n')}${diffSection}

Definition of done:
${bullets(item.definitionOfDone)}

Action: Focus on verifying each finding response above and checking for regressions. Do NOT call team_flow_status. If all findings are satisfactorily resolved and no new major/blocker defect is introduced, approve immediately via team_flow_review_submit. Run id ${state.runId}.`
}

/**
 * Render the message the engine sends to the author after a non-approving review.
 * @param state - run state.
 * @param item - item reviewed.
 * @param review - submitted review.
 * @returns self-contained message text.
 */
export function changesRequestedMessage(state, item, review) {
  return `[REVIEW] ${item.id} "${item.subject}" — verdict: ${review.verdict} (round ${review.round}) by ${review.reviewer}.

Reviewer summary: ${clipText(review.summary || '(none)', 700)}

Findings:
${findingDigest(review)}

Evidence the reviewer checked: ${bullets((review.evidenceChecked ?? []).slice(0, 5).map((entry) => clipText(entry, 240)), 'not declared')}

Action: fix what is valid, then call team_flow_review_respond with one response per finding id (fixed | rebut | accepted_risk) and the evidence for each. A rebutted blocker is escalated to the Lead. Run id ${state.runId}.`
}

/**
 * Render the message the engine sends to the author after approval.
 * @param state - run state.
 * @param item - approved item.
 * @param review - approving review.
 * @returns self-contained message text.
 */
export function approvedMessage(state, item, review) {
  const remaining = outstandingReviewers(item)
  return `[REVIEW] ${item.id} "${item.subject}" — approved (round ${review.round}) by ${review.reviewer}${remaining.length > 0 ? `; still awaiting: ${remaining.join(', ')}` : '; all required reviewers have approved'}.

Reviewer summary: ${review.summary || '(none)'}

Action: ${item.status === 'approved' ? 'nothing further for this item; stop unless the Lead assigns more work.' : 'no action is assigned to you for this item right now.'} Run id ${state.runId}.`
}

/** @returns a compact human summary of one item's review state. */
export function reviewStatusLine(item) {
  if (item.needsReview === false) return 'no review required'
  const pending = pendingReview(item)
  if (pending !== null) return `round ${pending.round} pending with ${pending.reviewer}`
  const latest = item.reviews.filter((review) => review.status !== 'pending').at(-1)
  if (latest === undefined) return `${submittedRounds(item)} round(s) submitted`
  return `latest round ${latest.round}: ${latest.verdict} by ${latest.reviewer}`
}

/**
 * Compact, action-forcing nudge sent when an inactive member has not advanced
 * item progress after being woken.
 * @param {object} options
 * @returns {string}
 */
export function stallNudgeMessage({ item, role, expectedTool, requiredFields = [], attempt = 1, maxAttempts = 2 }) {
  const fieldsText = Array.isArray(requiredFields) && requiredFields.length > 0 ? requiredFields.join(', ') : 'item_id'
  const subject = String(item?.subject ?? '').slice(0, 80)
  const wt = item?.git?.worktreePath ? ` Worktree: ${item.git.worktreePath}.` : ''
  return `[STALL_NUDGE ${attempt}/${maxAttempts}] ${item?.id ?? ''} "${subject}" (${role}) has no workflow state update yet.${wt} Do NOT reply with plain text only, and do NOT call team_flow_status unless context was lost. Complete your action and call \`${expectedTool}\` with required fields (${fieldsText}), or call \`team_flow_escalate\` if blocked.`
}
