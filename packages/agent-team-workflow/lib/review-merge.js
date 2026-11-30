/**
 * Post-approval merge + provisioning step shared by the report and
 * review-submit tools (extracted from `tools/execution-and-review.js`,
 * v2.6 PR-9A).
 */

import {
  autoMergeApprovedWorktree,
  autoProvisionWorktrees,
  createApprovalMergeContext,
} from './worktree-manager.js'

/**
 * Merge an approved item's worktree into the run branch, then provision any
 * newly unblocked worktrees unless the orchestrator will do it on dispatch.
 * @returns the refreshed state.
 */
export async function mergeAndProvisionAfterApproval({ cwd, state, itemId, agent, store, orchestrator }) {
  const mergeEnabled = Boolean(state?.settings?.gitEnabled) && state?.settings?.worktreeIsolation !== 'off' && state?.settings?.autoMergeWorktree !== false
  const repo = mergeEnabled ? await createApprovalMergeContext({ cwd, state }) : null
  await autoMergeApprovedWorktree({ cwd, state, itemId, agent, store, repo }).catch(() => {})
  let nextState = (await store.readState(agent)) ?? state
  const runSettings = nextState?.settings ?? {}
  // Provision synchronously only when the orchestrator will not do it on dispatch.
  const orchestratorProvisions = Boolean(orchestrator) &&
    runSettings.autoOrchestrate !== false && runSettings.autoWakeUnblocked !== false &&
    runSettings.deferWorktreeProvision !== false
  if (!orchestratorProvisions && (runSettings.worktreeIsolation === 'serial' ||
      (runSettings.worktreeIsolation === 'parallel' && runSettings.lazyWorktreeProvision !== false))) {
    await autoProvisionWorktrees({ cwd, state: nextState, agent, store }).catch(() => {})
    nextState = (await store.readState(agent)) ?? nextState
  }
  return nextState
}
