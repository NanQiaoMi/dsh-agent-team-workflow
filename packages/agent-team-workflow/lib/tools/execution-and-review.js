/**
 * Work reporting and review tools, aggregated in their original order:
 * `team_flow_report` (`./report-tool.js`), then `team_flow_review_submit` and
 * `team_flow_review_respond` (`./review-tools.js`). Split in docs/46 S1; the
 * export surface is unchanged. Escalation lives in `./escalate-tool.js`.
 */

import { runHostVerifyIfEnabled } from '../host-verify.js'
import { buildDomainTools as buildReportTools } from './report-tool.js'
import { buildDomainTools as buildReviewTools } from './review-tools.js'

export { runHostVerifyIfEnabled }

export function buildDomainTools(options) {
  return [...buildReportTools(options), ...buildReviewTools(options)]
}
