/**
 * Git / PR primitives for the Agent Team workflow (docs/16 §2.1).
 *
 * Thin barrel facade (ADR-002): the implementation lives in `lib/git/*.js` and
 * this file preserves the single import surface every consumer already uses.
 */

export {
  gitStatus,
  gitRepoContext,
  gitEnsureBranch,
  gitCommit,
  gitVerify,
  gitPush,
  gitMerge,
  gitRemoteInfo,
} from './git/repo.js'
export {
  ghAvailable,
  gitPrCreateOrUpdate,
  gitPrReview,
  gitPrMerge,
  gitPrInspect,
} from './git/pr.js'
export {
  gitWorktreeAdd,
  gitWorktreeRemove,
  gitWorktreeList,
  gitWorktreeSync,
} from './git/worktree.js'
