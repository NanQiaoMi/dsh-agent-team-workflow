/**
 * Spawn briefs: open-queue, worker and reviewer.
 *
 * Split out of `lib/protocol.js` (docs/45 H2); import through that barrel.
 */

import { roleDuty } from './policy.js'
import { bullets } from './shared.js'

/**
 * Render the spawn brief for one member of the open-queue claim pool.
 * @param state - run state.
 * @param name - teammate name to spawn.
 * @param items - items published with `assignment:"open"`.
 * @param contextMode - `fresh` (default) or `fork`, from plugin settings.
 * @returns `{ description, prompt, context }` to pass to `spawn_teammate`.
 */
export function renderQueueBrief(state, name, items, contextMode = 'fresh') {
  const queue = items
    .map((item) => `- ${item.id} — "${item.subject}" (role: ${item.role}; scope: ${item.writeScopes.join(', ') || 'n/a'})`)
    .join('\n')
  const prompt = `You are teammate "${name}" in an Agent Team. Your Team Lead is "lead". You are a worker in the open-queue pool: work items are published unowned and you claim what you can do.

# Team mission
Objective: ${state.objective}

Acceptance criteria (team-level):
${bullets(state.acceptanceCriteria)}

Team constraints:
${bullets(state.constraints)}

# Open queue
${queue}

# How you get work
1. Call team_flow_read to inspect the open queue and claimable items.
2. Claim one item that matches your ability and its dependencies are approved: \`team_flow_work {action:"claim", item_id:"<id>"}\`. Claiming also claims the shared task. Do not claim two items in the same wave.
3. Do the work inside the item's declared write scope, verify with real commands, then call team_flow_report exactly like an assigned item (summary, files, commands with integer exit_code, evidence, risks).
4. If you cannot finish, release it (\`{action:"release", item_id}\`) so a peer can take it, or offer a handoff.
5. If the queue is empty or nothing is claimable, read the channel, then stop and wait for a peer message.

# Peer collaboration
- The Team channel is the coordination surface: ask peers with \`team_flow_talk\` (kind:"question"), answer with kind:"answer" + reply_to, and claim/announce work through the tools so the board shows who is doing what.
- After reporting, invite a peer reviewer: \`team_flow_work {action:"request_review", item_id, reviewer?}\`.
- Disagreements about a definition of done or scope go through \`team_flow_decide\` proposals and votes, not silent deviation.
- Never edit another member's write scope, the .agentteam artifacts, or the review of your own work.

# Independence rules
- You share the filesystem and boards with the Team, not the Lead's conversation; state assumptions and quote your evidence.
- Never spawn teammates or delegate; you are a leaf worker.
- Report honestly: the gate cross-checks files, commands, exit codes, and write scope.`
  return {
    name,
    description: `Open-queue worker for ${items.map((item) => item.id).join(', ') || 'the team'}`.slice(0, 200),
    context: contextMode === 'fork' ? 'fork' : 'fresh',
    prompt,
  }
}

/**
 * Render the self-contained spawn brief for one work item.
 * @param state - run state.
 * @param item - work item.
 * @param reviewing - item ids this same member also reviews (it owns another
 *   item, so it must not be spawned twice); empty when it only produces work.
 * @param contextMode - `fresh` (default) or `fork`, from plugin settings.
 * @returns `{ description, prompt, context }` to pass to `spawn_teammate`.
 */
/** @returns a worktree-isolation paragraph for the brief, or ''. */
function worktreeLine(item) {
  const worktree = item?.git?.worktreePath
  if (typeof worktree !== 'string' || worktree.length === 0) return ''
  const branch = item?.git?.worktreeBranch ?? '(unknown branch)'
  return `Worktree isolation: do ALL of your work inside this git worktree — ${worktree}
Its branch is "${branch}" (already checked out there). Paths in your write scope and in the report are relative to that worktree directory, not the Lead's checkout. Never edit the Lead's checkout; commit with team_flow_git {action:"commit", item_id:"${item.id}"} and let the Lead merge the branch.`
}

/** One brief line naming the workflow stage an item belongs to (ADR-033), or ''. */
function workflowStageLine(item) {
  const stage = item?.workflowStage
  if (stage === null || typeof stage !== 'object') return ''
  const gate = { 'peer-review': 'peer review approves it', 'host-verify': 'a passing host verify approves it', human: 'the Lead approves it', none: 'your report approves it' }[stage.gate] ?? ''
  const instructions = typeof stage.instructions === 'string' && stage.instructions.length > 0 ? `\nStage instructions: ${stage.instructions}` : ''
  return `\nWorkflow stage: "${stage.title}" of workflow "${stage.workflow}" for item ${stage.parent}${gate ? ` — ${gate}` : ''}.${instructions}\n`
}

export function renderWorkerBrief(state, item, reviewing = [], contextMode = 'fresh', options = {}) {
  const workspaceMap = typeof options?.workspaceMap === 'string' ? options.workspaceMap.trim() : ''
  const lead = 'lead'
  const blockers = item.blockedBy.length === 0 ? '(none)' : item.blockedBy.join(', ')
  const failureMode = item.evidenceOptional === true ? 'This item is marked evidence-optional: state what you verified and what you could not verify.' : 'At least one real command with an integer exit code is mandatory for this item.'
  const prompt = `You are teammate "${item.owner}" in an Agent Team. Your Team Lead is "${lead}". You are the owner of workflow item ${item.id}.

# Team mission
Objective: ${state.objective}

Acceptance criteria (team-level):
${bullets(state.acceptanceCriteria)}

Team constraints:
${bullets(state.constraints)}

# Your work item: ${item.id} — ${item.subject}
Role: ${item.role}. ${roleDuty(item.role)}

Definition of done:
${bullets(item.definitionOfDone)}
${workflowStageLine(item)}
Write scope — you may create or modify ONLY these workspace-relative paths:
${bullets(item.writeScopes, 'no explicit scope (stay minimal and say what you touched)')}
Do not modify anything outside this scope. Other members are editing their own scopes concurrently; overlapping edits corrupt the run.
${worktreeLine(item)}${workspaceMap.length === 0 ? '' : `

# Workspace quick map (read-only, generated at dispatch)
${workspaceMap}`}

Dependencies: ${blockers}. Do not start until dependencies are approved (Orchestrator dispatches when unblocked).
Backing shared task: ${item.taskId ?? '(none)'} — automatically claimed upon dispatch (inspect details via team_task_get if needed). You may begin implementation immediately.

# Independence rules
- You start with a fresh context: you share the filesystem, the shared task board, and the workflow board, not the Lead's conversation. State assumptions you rely on.
- Never spawn teammates or delegate; you are a leaf worker.
- Never edit .agentteam artifacts or another member's files.
- ${failureMode}
- Report honestly. The Lead's gate cross-checks your declared files, commands, and scope.

${reviewing.length === 0 ? '' : `
# Additional duty: independent reviewer
You also review these items, because one member cannot be spawned twice: ${reviewing.join(', ')}.
- Never edit a reviewed author's files and never fix what you review; keep your author and reviewer roles separate in your own reasoning.
- When notified of a pending review assigned to you, follow the review protocol: inspect the real files and the author's evidence, then call team_flow_review_submit with a verdict, severity-tagged findings (file + line + claim), and evidence_checked.
`}
Peer, proposal, review-invite and item-creation rules are in TEAM_POLICY; team_flow_status is available for diagnosis if needed.

# Required workflow
1. The backing task is already claimed for you. Work directly inside your assigned write scope and worktree.
2. Verify by running the actual test/lint commands.
3. Call team_flow_report with: summary, files (workspace-relative), commands [{command, exit_code, note}], evidence (quoted output or paths), open_questions, risks, deviation (what you did differently, or omit).
4. A reviewer will inspect your work. If changes are requested, fix them and call team_flow_review_respond with one response per finding id (fixed | rebut | accepted_risk) plus evidence.
5. When no action is assigned to you, stop. The Lead or Orchestrator will message you.

Do not send a "done" message instead of reporting: the report tool is the deliverable.`
  return {
    name: item.owner,
    description: `${item.role} for ${item.id}: ${item.subject}`.slice(0, 200),
    context: contextMode === 'fork' ? 'fork' : 'fresh',
    prompt,
  }
}

/**
 * Render the self-contained spawn brief for one reviewer.
 * @param state - run state.
 * @param reviewer - reviewer member name.
 * @param items - items this reviewer reviews.
 * @returns `{ name, description, context, prompt }`.
 */
export function renderReviewerBrief(state, reviewer, items) {
  const scope = items
    .map((item) => {
      const wt = item.git?.worktreePath ? `; worktree: ${item.git.worktreePath}` : ''
      return `- ${item.id} — "${item.subject}" (owner: ${item.owner}; scope: ${item.writeScopes.join(', ') || 'n/a'}${wt})`
    })
    .join('\n')
  const dod = items.map((item) => `### ${item.id}\nDefinition of done:\n${bullets(item.definitionOfDone)}`).join('\n\n')
  const prompt = `You are teammate "${reviewer}" in an Agent Team. Your Team Lead is "lead". You are an independent reviewer, not an implementer.

# Team mission
Objective: ${state.objective}

Acceptance criteria (team-level):
${bullets(state.acceptanceCriteria)}

# Items you review
${scope || '- none yet'}

${dod}

# Review protocol
1. Inspect the author's report (files, commands with exit codes, evidence, risks) and the actual files in the worktree. Call team_flow_status only if diagnosing issues.
2. For each assigned item: read the author's report (files, commands with exit codes, evidence, risks) and then read the actual files (in the item's worktree if worktree isolation is active). Re-run cheap verification yourself when practical; treat unverified claims as unverified.
3. Check at minimum: definition-of-done coverage; correctness and edge cases; scope discipline (did the author touch files outside its scope); quality of evidence; missing tests; interface and contract consistency; silent placeholders or TODO stubs; unstated risk.
4. Submit with team_flow_review_submit: verdict (approve | approve_with_nits | request_changes | block), a summary, findings [{id, severity: blocker|major|minor|nit, file, line, claim, suggestion}], and evidence_checked (what you actually inspected).
5. A non-approving verdict must carry at least one finding, and every finding must name a file (and line when possible) plus a concrete claim. Blockers need a reproduction or a precise reasoning chain, never taste.
6. Independence: never modify the author's files, never fix the code you review, never let the author's summary stand in for your own inspection. You have a fresh context on purpose.
7. After submitting you go idle; the Lead or author will notify you for the next round. Do not poll.

Peer, proposal and communication rules are in TEAM_POLICY; round budget per item is ${state.settings.maxReviewRounds}.`
  return {
    name: reviewer,
    description: `Independent reviewer for ${items.map((item) => item.id).join(', ') || 'assigned items'}`.slice(0, 200),
    context: 'fresh',
    prompt,
  }
}
