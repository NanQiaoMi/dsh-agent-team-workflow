/**
 * Zero-import Git repository inspection & DAG layout engine for DSH.
 *
 * Thin barrel facade aggregating `./engine/*.js` while preserving the exact
 * 16-symbol public API of `lib/git-engine.js`.
 */

export {
  isGitRepository,
  resolveCommonDir,
  resolveRepoContext,
  runGit,
} from './engine/git-runner.js'

export {
  agentTeamBadgeFor,
  formatRelativeTime,
  parseGitStatus,
  parseRefs,
  parseWorktreeList,
} from './engine/parsers.js'

export {
  LANE_PALETTE,
  layoutGitGraph,
} from './engine/graph-layout.js'

export {
  clearGitSnapshotCache,
  computeRepoFingerprint,
  getCommitDetails,
  getGitSnapshot,
  snapshotEtag,
} from './engine/snapshot.js'
