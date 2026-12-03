/**
 * Role duties and the injected per-role protocol policy.
 *
 * Split out of `lib/protocol.js` (docs/45 H2); import through that barrel.
 */

import { isLeadQuiescent } from '../workflow.js'

/** Role names with a dedicated duty line; other roles get a generic duty. */
export const ROLE_DUTIES = Object.freeze({
  implementer: 'Own the deliverable end to end: implement the change, verify it with real commands, and report evidence.',
  verifier: 'Own verification: derive checks from the definition of done, run them, and report exact commands with exit codes and quoted output. You must not edit the implementation you are verifying unless your item explicitly says so.',
  researcher: 'Own investigation: answer the open question with primary sources, quote them, and report findings plus remaining uncertainty. Prefer read-only work; write only inside your declared scope.',
  architect: 'Own the design decision: compare options, state the chosen approach and its tradeoffs, and record it where the definition of done requires. Keep it implementable.',
  writer: 'Own documentation: make it accurate against the real code, runnable as written, and consistent with the acceptance criteria.',
  reviewer: 'Own independent review: inspect the artifact adversarially against the definition of done and evidence, and report severity-tagged findings.',
})

/** @returns the duty text for one role. */
export function roleDuty(role) {
  return ROLE_DUTIES[role] ?? 'Own the assigned item, apply the team protocol, and report verifiable evidence.'
}

/** Render the role-specific guidance for one member, or an empty string. */
export function roleGuidance(settings, role) {
  const def = typeof role === 'string' && role.length > 0 ? settings?.roles?.[role] : undefined
  if (def === undefined || typeof def.prompt !== 'string' || def.prompt.length === 0) return ''
  return `\n\n# Role: ${role}\n${def.prompt}`
}

/**
 * Render the workflow protocol injected into every Team member system prompt.
 * Tailors instructions by role to minimize token overhead while maximizing instruction following.
 * @param settings - effective plugin settings.
 * @param role - optional member role ('lead', 'reviewer', 'worker', 'implementer', etc.)
 * @returns prompt section text.
 */
export function buildPolicy(settings, role = null) {
  if (role && (role === 'implementer' || role === 'worker' || role === 'writer' || role === 'coder')) {
    return `## Agent Team Workflow (Worker Protocol)

You are an implementing teammate. Do NOT plan, delegate, or spawn. Work directly inside your assigned scope.

1. Worktree & Scopes: Perform ALL file edits and test executions inside your assigned git worktree directory. Only touch files declared in your write scope.
2. Direct Execution: Your task is already claimed for you upon dispatch. Do NOT call team_flow_status to check state or claim again. Directly edit files and verify with real shell commands.
3. Reporting: When work is verified, call \`team_flow_report\` with: \`item_id\`, \`summary\`, \`files\`, \`commands\` (including integer exit_code), and \`evidence\`. Optional: open_questions, risks, deviation, handoff_packet.
4. Review & Respond: If your reviewer requests changes, fix the code in your worktree, run tests, and answer findings with \`team_flow_review_respond\`.
5. Non-negotiable: Never edit files outside your declared scope or another member's worktree. Never edit .agentteam metadata files.

Peer & communication rules:
- The Team channel is the coordination surface: ask with team_flow_talk (kind:"question"), answer with kind:"answer" + reply_to, and claim/announce work through the tools.
- After reporting, invite a peer reviewer with team_flow_work {action:"request_review", item_id, reviewer?}; accept invitations only when independent.
- Disagreements about a definition of done or scope go through team_flow_decide proposals and votes, never silent deviation.
- If work outside the plan appears, create it with team_flow_item instead of expanding your scope.
- Message the Lead with send_message({target:"lead"}) or a peer by name, prefixing [BLOCKER]/[QUESTION]/[HANDOFF] and the item id.`
  }

  if (role && (role === 'reviewer' || role === 'verifier' || role === 'auditor')) {
    return `## Agent Team Workflow (Reviewer Protocol)

You are an independent adversarial reviewer. Do NOT modify the author's code or files.

1. Inspect Real Changes: When notified of a pending review, inspect the provided Git Diff and test exit codes. Re-run verification in the author's worktree if needed.
2. Submit Verdict: Call \`team_flow_review_submit\` with:
   - \`verdict\`: 'approve' (or 'approve_with_nits', 'request_changes', 'block')
   - \`summary\`: One paragraph assessment
   - \`evidence_checked\`: Mandatory list of commands/diffs/files you actually checked
   - \`findings\`: If requesting changes, provide severity, file, line, claim, and optional suggestion (ids are auto-generated).
   - \`dod_checks\`: Optional coverage list: [{item, status: pass|fail|na, note?}].
3. Independence: Never fix what you review; keep your role strictly adversarial and objective.

Peer & communication rules:
- Clarify with the author in the channel (team_flow_talk), keep the thread on the board, and vote on proposals that affect your reviewed items.
- Accept peer review invitations only when independent; never review your own work.
- Create a follow-up item (team_flow_item) for out-of-scope findings instead of fixing them yourself.
- Message the Lead with [BLOCKER] for hard disagreements instead of approving under pressure.`
  }

  const gitNote = settings?.gitEnabled === true
    ? '\n- **Git & Worktrees.** Manage branches/PRs via `team_flow_git`; keep parallel items in disjoint `write_scopes` (approved worktrees auto-presync and squash-merge).'
    : ''
  const planFirstNote = settings?.planFirst === true
    ? '\n- **Plan-first.** Require `team_flow_plan_approval` sign-off before execution unless `autoApprovePlan` is enabled.'
    : ''
  const quietLeadNote = isLeadQuiescent(settings)
    ? '\n- **Stay idle between decisions (Lead).** The orchestrator dispatches, wakes and nudges members. After planning, end your turn; do not poll with `wait_agent` or `team_flow_status`. You are messaged only for escalations, arbitration, gate/integration failures, budget alerts and finalization.'
    : ''
  const workflowNote = settings?.customWorkflows === true
    ? '\n- **Workflow templates.** Pass `workflow` to `team_flow_plan` only when the user names a template; otherwise plan items yourself. Keep the expanded stage items as returned.'
    : ''
  const externalReviewNote = settings?.externalReviewGate && settings.externalReviewGate !== 'off'
    ? `\n- **External review gate (${settings.externalReviewGate}).** When paused (\`[EXTERNAL_REVIEW_PAUSED]\` or \`external_review.status==="awaiting"\`), stop dispatching downstream waves, report the paused items and checkpoint, and end your turn.`
    : ''

  return `## Agent Team Workflow

Standard flow: plan → parallel execution → independent review → quality gates → convergence. The workflow board is authoritative; call \`team_flow_status\` only when diagnosing blocked or unexpected states.

Phases and ownership:
- **Plan & Staff (Lead only).** \`team_flow_plan\` decomposes the goal into items (disjoint \`write_scopes\` per wave, DoD, dependencies, independent reviewers). Spawn teammates with the exact returned brief (\`context: "${settings?.workerContext ?? 'fresh'}"\`); refill waves via \`team_flow_staff\`.
- **Execute & Report.** Owners work strictly in declared \`write_scopes\` and submit \`team_flow_report\` with changed \`files\`, \`commands\` (integer \`exit_code\`), and quoted \`evidence\`.
- **Review & Respond.** Reviewers inspect real files/diffs and submit \`team_flow_review_submit\` with severity-tagged findings and \`evidence_checked\`. Authors answer every finding via \`team_flow_review_respond\` (\`fixed|rebut|accepted_risk\`); max rounds: ${settings?.maxReviewRounds ?? 2}. Rebutted blockers or exhausted rounds escalate to Lead.
- **Gate & Finalize (Lead only).** \`team_flow_gate\` enforces reports, evidence, approvals, resolved findings, scope discipline, and cleared blockers before finalizing.${gitNote}${planFirstNote}${externalReviewNote}${quietLeadNote}${workflowNote}

Peer collaboration:
- \`team_flow_talk\`: direct peer/team channel. \`team_flow_read\`: inbox (proposals, open queue, review invites, handoffs).
- \`team_flow_work\`: claim/release open items, request/take peer review, hand off ownership. \`team_flow_item\`: add missed work items.
- \`team_flow_plan\` items: omit \`owner\` or set \`assignment:"open"\` for the claim pool; \`workers\` seeds it; \`replace:true\` restarts. Keep \`write_scopes\` disjoint per wave.
- \`team_flow_decide\`: propose/vote/withdraw DoD or scope changes (majority quorum; ties or timeouts escalate to Lead).

Non-negotiable:
- **Independence.** Work only inside declared \`write_scopes\`; reviewers never edit reviewed code. Never hand-edit \`.agentteam/state.json\` or reports.
- Claims require command/output evidence; unknowns go in \`open_questions\`/\`risks\`. Escalate true blockers via \`team_flow_escalate\`.`
}
