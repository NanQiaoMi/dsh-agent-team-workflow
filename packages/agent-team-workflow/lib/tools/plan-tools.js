/**
 * Planning tools, aggregated in their original order:
 * `team_flow_plan` (`./plan-run-tool.js`), then `team_flow_plan_approval`
 * (`./plan-approval-tool.js`). Split in ADR-056; the export surface is unchanged.
 */

import { buildDomainTools as buildPlanApprovalTools } from './plan-approval-tool.js'
import { buildDomainTools as buildPlanRunTools } from './plan-run-tool.js'

export function buildDomainTools(options) {
  return [...buildPlanRunTools(options), ...buildPlanApprovalTools(options)]
}
