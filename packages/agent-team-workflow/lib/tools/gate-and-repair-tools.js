/**
 * Status, quality-gate and repair tools, aggregated in their original order:
 * `team_flow_status` (`./status-and-repair-tools.js`), `team_flow_gate`
 * (`./gate-tool.js`), then `team_flow_repair` (`./status-and-repair-tools.js`).
 * Split in ADR-056; the export surface and tool order are unchanged.
 */

import { buildGateTools } from './gate-tool.js'
import { buildRepairTools, buildStatusTools } from './status-and-repair-tools.js'

export function buildDomainTools(options) {
  return [...buildStatusTools(options), ...buildGateTools(options), ...buildRepairTools(options)]
}
