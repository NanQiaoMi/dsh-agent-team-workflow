/**
 * Peer collaboration tools, aggregated in their original order:
 * `team_flow_item` and `team_flow_talk` (`./collab-item-talk-tools.js`), then
 * `team_flow_work`, `team_flow_decide`, and `team_flow_read`
 * (`./collab-work-decide-tools.js`). Split in ADR-056; the export surface is unchanged.
 */

import { buildDomainTools as buildItemTalkTools } from './collab-item-talk-tools.js'
import { buildDomainTools as buildWorkDecideTools } from './collab-work-decide-tools.js'

export function buildDomainTools(options) {
  return [...buildItemTalkTools(options), ...buildWorkDecideTools(options)]
}
