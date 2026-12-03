/**
 * The human-readable run report written at finalize.
 *
 * Split out of `lib/protocol.js` (docs/45 H2); import through that barrel.
 */

import { computeReliabilityMetrics } from '../telemetry.js'

/**
 * Render the human-readable run report written at finalize.
 * @param state - run state with the accepted gate result.
 * @param gate - gate result from `team_flow_gate`.
 * @returns markdown report.
 */
export function renderReportMarkdown(state, gate) {
  const lines = []
  lines.push(`# Agent Team Workflow Report — ${state.runId}`)
  lines.push('')
  lines.push(`- Phase: **${state.phase}**`)
  if (state.preset) lines.push(`- Preset: **${state.preset}**`)
  lines.push(`- Created: ${state.createdAt}`)
  lines.push(`- Finalized: ${state.finalizedAt ?? '(not finalized)'}`)
  lines.push(`- Team Lead: ${state.teamId ? 'recorded' : 'unrecorded'}`)
  lines.push('')
  lines.push('## Objective')
  lines.push('')
  lines.push(state.objective)
  lines.push('')
  lines.push('## Acceptance criteria')
  lines.push('')
  for (const criterion of state.acceptanceCriteria) lines.push(`- [ ] ${criterion}`)
  if (state.constraints.length > 0) {
    lines.push('')
    lines.push('## Constraints')
    lines.push('')
    for (const constraint of state.constraints) lines.push(`- ${constraint}`)
  }
  lines.push('')
  lines.push('## Execution waves and work items')
  lines.push('')
  for (const item of state.items) {
    const itemGate = gate.itemGates.find((candidate) => candidate.id === item.id)
    lines.push(`### ${item.id} — ${item.subject}`)
    lines.push('')
    lines.push(`- Owner: ${item.owner} (${item.role})`)
    lines.push(`- Status: ${item.status}${itemGate?.overridden ? ' (Lead override)' : ''}`)
    lines.push(`- Write scope: ${item.writeScopes.join(', ') || '(none declared)'}`)
    lines.push(`- Dependencies: ${item.blockedBy.join(', ') || '(none)'}`)
    lines.push(`- Backing shared task: ${item.taskId ?? '(none)'}`)
    lines.push(`- Definition of done: ${item.definitionOfDone.join('; ')}`)
    if (item.resolvedReview) {
      lines.push(`- Review standard: ${item.resolvedReview.depth} / ${item.resolvedReview.profile}`)
    }
    if (item.report !== null) {
      lines.push('')
      lines.push(`**Report:** ${item.report.summary}`)
      if (item.archived === true && item.report.archivePath) {
        lines.push(`- *(Details archived at \`${item.report.archivePath}\`)*`)
      }
      lines.push('')
      lines.push('Files:')
      for (const file of item.report.files) lines.push(`- \`${file}\``)
      if (item.report.commands.length > 0) {
        lines.push('')
        lines.push('Commands:')
        for (const command of item.report.commands) lines.push(`- \`${command.command}\` → exit ${command.exitCode}${command.note ? ` (${command.note})` : ''}`)
      }
      if (item.report.evidence.length > 0) {
        lines.push('')
        lines.push('Evidence:')
        for (const evidence of item.report.evidence) lines.push(`- ${evidence}`)
      }
      if (item.report.openQuestions.length > 0) {
        lines.push('')
        lines.push('Open questions:')
        for (const question of item.report.openQuestions) lines.push(`- ${question}`)
      }
      if (item.report.risks.length > 0) {
        lines.push('')
        lines.push('Risks:')
        for (const risk of item.report.risks) lines.push(`- ${risk}`)
      }
    }
    if (item.reviews.length > 0) {
      lines.push('')
      lines.push('Reviews:')
      for (const review of item.reviews) {
        lines.push(`- round ${review.round} by ${review.reviewer}: **${review.verdict ?? review.status}** — ${review.summary || '(no summary)'}`)
        for (const finding of (review.findings ?? [])) {
          const resolution = finding.resolution === null ? 'unresolved' : `${finding.resolution.state}${finding.resolution.evidence ? ` (${finding.resolution.evidence})` : ''}`
          lines.push(`  - ${finding.id} [${finding.severity}] ${finding.file ?? ''}${finding.line ? `:${finding.line}` : ''} — ${finding.claim} → ${resolution}`)
        }
      }
    }
    if (itemGate !== undefined && itemGate.warnings.length > 0) {
      lines.push('')
      lines.push('Gate warnings:')
      for (const warning of itemGate.warnings) lines.push(`- ${warning}`)
    }
    lines.push('')
  }
  if (state.escalations.length > 0) {
    lines.push('## Escalations')
    lines.push('')
    for (const escalation of state.escalations) {
      lines.push(`- ${escalation.id} [${escalation.kind}] ${escalation.subject} — ${escalation.resolved ? `resolved by ${escalation.resolvedBy}: ${escalation.resolution}` : 'OPEN'}`)
      lines.push(`  - ${escalation.detail}`)
    }
    lines.push('')
  }
  lines.push('## Gate result')
  lines.push('')
  const overriddenItems = gate.itemGates.filter((itemGate) => itemGate.overridden)
  lines.push(
    overriddenItems.length === 0
      ? (gate.pass ? 'All required gates passed.' : 'Gate did not pass.')
      : `All required gates passed, with ${overriddenItems.length} item(s) explicitly accepted by Lead override: ${overriddenItems.map((itemGate) => itemGate.id).join(', ')}.`,
  )
  if (gate.teamFailures.length > 0) {
    for (const failure of gate.teamFailures) lines.push(`- team failure: ${failure}`)
  }
  lines.push('')
  lines.push('| item | pass | failures | warnings |')
  lines.push('| --- | --- | --- | --- |')
  for (const itemGate of gate.itemGates) {
    lines.push(`| ${itemGate.id} | ${itemGate.pass ? 'yes' : 'no'} | ${itemGate.failures.join('; ') || '-'} | ${itemGate.warnings.join('; ') || '-'} |`)
  }
  lines.push('')
  const usage = state.usage ?? gate.usage
  if (usage?.byRole && typeof usage.byRole === 'object' && Object.keys(usage.byRole).length > 0) {
    lines.push('## Token attribution by role')
    lines.push('')
    lines.push('| role | uncached input | output | cache read | cache write | total | share |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- |')
    for (const [role, data] of Object.entries(usage.byRole)) {
      const share = usage.tokenShare?.[role] !== undefined
        ? `${(usage.tokenShare[role] * 100).toFixed(1)}%`
        : '-'
      lines.push(`| ${role} | ${data.uncachedInputTokens ?? 0} | ${data.outputTokens ?? 0} | ${data.cacheReadTokens ?? 0} | ${data.cacheWriteTokens ?? 0} | ${data.totalTokens ?? 0} | ${share} |`)
    }
    lines.push('')
  }
  if (usage?.routing && typeof usage.routing === 'object' && Object.keys(usage.routing).length > 0) {
    lines.push('## Model & thinking routing')
    lines.push('')
    lines.push('| member | role | model | last effort | stage | calls |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const [memberName, entry] of Object.entries(usage.routing)) {
      const modelLabel = entry.provider && entry.model ? `${entry.provider}/${entry.model}` : (entry.model ?? '-')
      lines.push(`| ${memberName} | ${entry.role ?? '-'} | ${modelLabel} | ${entry.resolvedEffort ?? 'default'} | ${entry.stage ?? '-'} | ${entry.calls ?? 0} |`)
    }
    lines.push('')
  }
  const cacheRatio = Number.isFinite(usage?.cacheHitRatio) ? `${(usage.cacheHitRatio * 100).toFixed(1)}%` : '-'
  if (Number.isFinite(usage?.cacheHitRatio) || (usage?.metrics !== undefined && usage.metrics !== null)) {
    lines.push('## Prefix cache health')
    lines.push('')
    lines.push(`- cache hit ratio (input side): ${cacheRatio}`)
    lines.push(`- tool-surface mutations: ${usage?.metrics?.toolSurfaceMutations ?? 0}`)
    lines.push(`- thinking/model switches: ${usage?.metrics?.thinkingModelSwitches ?? 0}`)
    lines.push('')
  }
  const runStartMs = Date.parse(state.createdAt ?? '')
  const runEndMs = Date.parse(state.finalizedAt ?? state.updatedAt ?? '')
  const implDurations = []
  const reviewDurations = []
  let totalRework = 0
  for (const item of state.items ?? []) {
    totalRework += Array.isArray(item.reviews)
      ? item.reviews.filter((r) => r.status === 'submitted' && r.verdict !== 'approve' && r.verdict !== 'approve_with_nits').length
      : 0
    const created = Date.parse(item.createdAt ?? state.createdAt ?? '')
    const reported = Date.parse(item.reportedAt ?? '')
    const approved = Date.parse(item.approvedAt ?? '')
    if (Number.isFinite(created) && Number.isFinite(reported) && reported >= created) implDurations.push(reported - created)
    if (Number.isFinite(reported) && Number.isFinite(approved) && approved >= reported) reviewDurations.push(approved - reported)
  }
  if (Number.isFinite(runStartMs) && Number.isFinite(runEndMs) && runEndMs >= runStartMs) {
    const fmtSec = (ms) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`)
    const avg = (list) => (list.length === 0 ? '-' : fmtSec(Math.round(list.reduce((a, b) => a + b, 0) / list.length)))
    lines.push('## Phase timings')
    lines.push('')
    lines.push(`- Total run duration: ${fmtSec(runEndMs - runStartMs)}`)
    lines.push(`- Avg implement time: ${avg(implDurations)}`)
    lines.push(`- Avg review time: ${avg(reviewDurations)}`)
    lines.push(`- Total rework rounds: ${totalRework}`)
    lines.push('')
  }
  const rel = computeReliabilityMetrics(state)
  const firstPassText = rel.firstPassApproveRate === null
    ? 'n/a'
    : `${Math.round(rel.firstPassApproveRate * 100)}% (${rel.firstPassApproved}/${rel.approvedItems})`
  const intText = rel.integrationGate === null
    ? 'skipped'
    : `${rel.integrationGate.pass ? 'pass' : 'fail'} (${rel.integrationGate.durationMs}ms)`
  lines.push('## Reliability & efficiency')
  lines.push('')
  lines.push(`- First-pass approve rate: ${firstPassText}`)
  lines.push(`- Stall nudges / escalations: ${rel.stallNudges} / ${rel.stallEscalations}`)
  lines.push(`- Auto-commits / merge conflicts: ${rel.autoCommits} / ${rel.mergeConflicts}`)
  lines.push(`- Auto-presyncs: ${rel.autoPresyncs}`)
  lines.push(`- Host-verified snapshots (pass / fail): ${rel.hostVerifiedPasses} / ${rel.hostVerifiedFailures}`)
  lines.push(`- Integration gate: ${intText}`)
  if (rel.verifyCacheHits > 0) lines.push(`- Verify cache hits: ${rel.verifyCacheHits}`)
  if (rel.integrationGateRuns > 0) lines.push(`- Integration gate runs: ${rel.integrationGateRuns}`)
  if (rel.reconcilePasses > 0) lines.push(`- Orchestrator passes: ${rel.reconcilePasses} (${rel.reconcileDurationMs}ms)`)
  if (rel.dispatchSuppressed > 0) lines.push(`- Dispatches suppressed by the concurrency governor: ${rel.dispatchSuppressed}`)
  lines.push('')
  lines.push('## Audit trail (tail)')
  lines.push('')
  for (const event of state.events.slice(-40)) lines.push(`- ${event.at} [${event.type}] ${event.actor}: ${event.detail}`)
  lines.push('')
  return lines.join('\n')
}
