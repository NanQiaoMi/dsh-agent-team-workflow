/**
 * Text rendering: the injected protocol, the per-role spawn briefs, the
 * structured peer notifications, and the final run report.
 *
 * Keeping every model-facing string here makes the protocol reviewable as
 * prose, separate from the state machine that enforces it.
 *
 * Thin barrel facade over `./protocol/` (docs/45 H2); the public API is unchanged.
 */

export { ROLE_DUTIES, roleDuty, roleGuidance, buildPolicy } from './protocol/policy.js'
export { renderQueueBrief, renderWorkerBrief, renderReviewerBrief } from './protocol/briefs.js'
export {
  findingDigest,
  hostVerifyReuseHint,
  reviewRequestMessageWithHead,
  reviewRequestMessage,
  reReviewRequestMessage,
  changesRequestedMessage,
  approvedMessage,
  reviewStatusLine,
  stallNudgeMessage,
} from './protocol/messages.js'
export { renderReportMarkdown } from './protocol/report.js'
