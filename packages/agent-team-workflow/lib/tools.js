/**
 * Model-facing tools of the Agent Team Workflow plugin.
 *
 * Thin entrypoint aggregating domain tool modules under `./tools/` while
 * keeping the public exports (`buildTools`, `REPEATED_FAILURE_THRESHOLD`) unchanged.
 */

import { buildDomainTools as buildCollabTools } from './tools/collab-tools.js'
import { buildDomainTools as buildDevkitTools } from './tools/devkit-tools.js'
import { buildDomainTools as buildEscalateTools } from './tools/escalate-tool.js'
import { buildDomainTools as buildExecutionAndReviewTools } from './tools/execution-and-review.js'
import { buildDomainTools as buildGitTools } from './tools/git-tools.js'
import { buildDomainTools as buildGateAndRepairTools } from './tools/gate-and-repair-tools.js'
import { buildDomainTools as buildPlanTools } from './tools/plan-tools.js'
import { buildDomainTools as buildStaffAndStopTools } from './tools/staff-and-stop-tools.js'
import { REPEATED_FAILURE_THRESHOLD, wrapToolDefinitions } from './tools/shared.js'

export { REPEATED_FAILURE_THRESHOLD }

/**
 * Build every tool definition for one plugin instance.
 * @param options - `{ ctx, settings, store, version, tokenUsage?, orchestrator?, thinkingRouter?, refreshMemberTools?, surfaceMetrics? }`.
 * @returns array of ToolDefinition-compatible objects.
 */
export function buildTools({
  ctx,
  settings,
  store,
  version,
  tokenUsage = () => null,
  orchestrator = null,
  thinkingRouter = null,
  refreshMemberTools = null,
  surfaceMetrics = null,
}) {
  function triggerOrchestrator(agent) {
    if (orchestrator && typeof orchestrator.reconcile === 'function') {
      void orchestrator.reconcile(agent).catch(() => {})
    }
  }

  const domainOptions = {
    ctx,
    settings,
    store,
    version,
    tokenUsage,
    orchestrator,
    thinkingRouter,
    refreshMemberTools,
    surfaceMetrics,
    triggerOrchestrator,
  }

  const definitions = [
    ...buildPlanTools(domainOptions),
    ...buildGateAndRepairTools(domainOptions),
    ...buildStaffAndStopTools(domainOptions),
    ...buildExecutionAndReviewTools({ ctx, settings, store, orchestrator, triggerOrchestrator }),
    ...buildEscalateTools({ ctx, settings, store }),
    ...buildGitTools({ ctx, settings, store }),
    ...buildCollabTools({ ctx, settings, store, refreshMemberTools, triggerOrchestrator }),
    ...buildDevkitTools({ ctx, store, version }),
  ]

  return wrapToolDefinitions(definitions, {
    richToolPresentation: settings.richToolPresentation === true,
    compactToolHistory: settings.compactToolHistory === true,
  })
}
