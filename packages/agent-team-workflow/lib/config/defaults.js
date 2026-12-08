/**
 * Default plugin settings; every field is overridable from `cordis.patch.yml`.
 *
 * Split out of `lib/config.js` (docs/45 H1); import through that barrel.
 */

/** Default plugin settings; every field is overridable from `cordis.patch.yml`. */
export const DEFAULT_SETTINGS = Object.freeze({
  /** Artifact directory, absolute or relative to the Team working directory. */
  artifactsDir: '.agentteam',
  /** Submitted reviews allowed per work item before Lead arbitration is required. */
  maxReviewRounds: 2,
  /** Maximum work items allowed in one execution wave. */
  maxParallelItems: 4,
  /** Maximum work items in one run. */
  maxItems: 12,
  /** Context mode used for spawned workers (`fresh` keeps execution independent). */
  workerContext: 'fresh',
  /** Inject the workflow protocol into every Team member system prompt. */
  injectPolicy: true,
  /** Persist run state and reports under the artifact directory. */
  writeArtifacts: true,
  /** Reuse the in-memory state when the state file's mtime and size are unchanged. */
  stateReadCache: true,
  /** ETag/304, zero-copy body reuse and read-only devkit reads for the board/member routes. */
  routeCaching: true,
  /** Efficiency view data on the board: critical path, phase split, member busy time, optimization counters (docs/44 B1). */
  boardEfficiency: true,
  /** Record real phase transitions, member busy spans, Lead wakes and a bounded token sample ring into the board (docs/45 B4). */
  boardEfficiencyTimeline: true,
  /** Fold live/ledger token usage into state.json on commit and flush on Lead disposal/teardown so interrupted runs preserve usage & coverage (ADR-054). */
  persistLiveUsage: true,
  /** Host-local tool cards via presentCall/presentResult; opt-in until Probe-2 passes live. */
  richToolPresentation: false,
  /**
   * Tool surface: `stable` registers each role's full matrix once (zero
   * run-time mutations, prompt prefix stays valid); `dynamic` keeps the
   * stage-pruned surface; `defer` marks currently-unneeded tools with
   * `deferLoading` — experimental until a live DSH run confirms the Host
   * loads them on demand (Probe-3 is host-side only).
   */
  toolSurfaceStrategy: 'stable',
  /** Replace over-threshold read-only tool results with a compact stub at creation time. */
  compactToolHistory: true,
  /** Append a read-only workspace quick map (test command, devkit modules, scope files) to worker briefs. */
  briefContextDigest: true,
  /** Keep failure signal lines (not just the tail) of verify/merge output, within the same budget. */
  structuredFailureDiagnostics: true,
  /** Prune orphaned worktree registrations and stale `.agentteam` temp files before planning. */
  orphanWorktreeGc: true,
  /** Treat reported files outside declared write scopes as a hard gate failure. */
  strictScopes: false,
  /** Treat contract mismatches in handoff packets as a hard gate failure. */
  strictContracts: false,
  /** Deny native write/edit calls outside the caller's declared write scopes at runtime. */
  enforceWriteScopes: false,
  /** Allow overlapping write scopes inside one wave (recorded as a warning). */
  allowScopeOverlap: false,
  /** Notify the assigned reviewer automatically when a report is submitted. */
  autoNotify: true,
  /**
   * Do not wake an idle member just to tell them an item was approved when
   * they own no further actionable work: the board and event log already say
   * so, and every wake costs a full reply turn.
   */
  suppressNoOpWakeups: true,
  /**
   * Let terminal tools (`team_flow_report`, `team_flow_review_submit`) end the
   * caller's turn when nothing else needs them. Host-side `concludeTurn()` is
   * confirmed; live round savings are unmeasured, so this stays opt-in.
   */
  autoConcludeTerminalTools: false,
  /**
   * Lead quiescence (P2): while the orchestrator drives dispatch, steer the
   * Lead to end its turn instead of polling `wait_agent`/`team_flow_status`,
   * end its turn after a fully auto-staffed plan and after finalization, and
   * tell it that the [TEAM_FINALIZED] notice needs no reply. Off restores the
   * polling guidance. Only effective when `autoOrchestrate` is on.
   */
  leadQuiescence: true,
  /** Reject an approving review that declares no inspection evidence at all. */
  requireReviewEvidence: true,
  /** Minutes an open proposal waits for votes before lazy settlement; 0 disables it. */
  proposalTimeoutMinutes: 15,
  /** Spawn/wake the members a plan needs instead of only returning spawn prompts. */
  autoStaff: true,
  /** Enable the git/PR workflow tools (branch, commit, verify, push, PR, merge). */
  gitEnabled: false,
  /** Base branch the PR workflow branches from and merges into. */
  gitBaseBranch: 'main',
  /** Remote pushed to by the git workflow. */
  gitRemote: 'origin',
  /** Prefix for per-item branches. */
  gitBranchPrefix: 'agentteam/',
  /** Verification commands the `verify` action runs. */
  gitVerifyCommands: [],
  /** Discover whitelisted standard test commands at plan time when gitVerifyCommands is empty (fail-closed, ADR-055). */
  autoDiscoverVerifyCommands: false,
  /** Verification commands executed on runBranch after all item worktrees merge and before finalization. */
  integrationVerifyCommands: [],
  /** Discover whitelisted standard test commands for post-merge integration verification when integrationVerifyCommands is empty (fail-closed). */
  autoDiscoverIntegrationVerify: false,
  /** Require item git verification to pass before the gate accepts it. */
  gitRequireVerify: false,
  /** Execute configured gitVerifyCommands on the host during team_flow_report to attach a tamper-proof snapshot. */
  hostVerifyOnReport: true,
  /** Reuse verification results for the same (tree SHA, command, cwd). */
  verifyCache: true,
  /** How long a successful verification result stays reusable. */
  verifyCacheTtlSeconds: 1800,
  /** How long a failed verification result stays reusable. */
  verifyFailureTtlSeconds: 60,
  /** Maximum number of cached verification results per run. */
  verifyCacheMaxEntries: 200,
  /** Timeout for one host verification command during report/review. */
  hostVerifyTimeoutSeconds: 600,
  /** Timeout for one post-merge integration verification command. */
  integrationVerifyTimeoutSeconds: 900,
  /** How many verification commands may run at once (1 keeps the old behavior). */
  verifyCommandConcurrency: 1,
  /** DSH provider name used when spawning a fresh teammate. */
  freshProvider: 'spawn',
  /** DSH provider name used when spawning a teammate that inherits the Lead. */
  forkProvider: 'fork',
  /**
   * Reusable role definitions: `{ name: { provider?, prompt? } }`.
   * A role selects the DSH provider used to spawn that member (DSH picks the
   * model from the provider configuration) and appends a domain prompt to the
   * member's brief.
   */
  roles: {},
  /**
   * Lifecycle hooks: `{ taskCreated: [], taskCompleted: [], teammateIdle: [] }`
   * where every handler is `{ command, timeoutMs?, cwd? }`. Exit code 2 vetoes
   * the action; the event JSON arrives on stdin.
   */
  hooks: {},
  /**
   * Custom workflow templates (docs/44 W1–W2): `team_flow_plan { workflow }` expands each
   * item through a named template. Off by default; when off the parameter is refused.
   */
  customWorkflows: false,
  /** Config-level templates `{ name: { description?, settings?, stages: [...] } }`; project files in `<artifactsDir>/workflows/` win. */
  workflows: {},
  /**
   * Board workflow editor (docs/44 W4, ADR-036): lets the Lead session save and delete
   * project templates from the board. Off by default; when off the catalogue is read-only.
   */
  workflowEditor: false,
  /**
   * Cross-run history (docs/44 B3, ADR-037): append one summary line per ended run to
   * `<artifactsDir>/history.jsonl` (capped and rotated) and show it on the board.
   */
  runHistory: true,
  /** Require a short implementation plan (and its approval) before work starts. */
  planFirst: false,
  /** Auto-approve a submitted plan when nobody reviews it (official default). */
  autoApprovePlan: true,
  /** Who approves plans: the Lead or the item's first peer reviewer. */
  planApprover: 'lead',
  /** Token budget per member for the whole run; 0 disables the check. */
  tokenBudgetPerMember: 0,
  /** Token budget for the whole run; 0 disables the check. */
  tokenBudgetPerRun: 0,
  /** Per-item git worktree isolation: 'off' | 'serial' | 'parallel'. */
  worktreeIsolation: 'off',
  /** Automatically provision worktrees for planned/created items when worktreeIsolation is active. */
  autoWorktree: true,
  /** Provision worktrees only for unblocked items upfront; defer downstream waves until upstream merges. */
  lazyWorktreeProvision: true,
  /** Let the orchestrator provision newly unblocked worktrees on dispatch instead of during approval. */
  deferWorktreeProvision: true,
  /** How many worktrees may be created at once during a batch provision. */
  worktreeProvisionConcurrency: 2,
  /** Automatically commit dirty changes inside writeScopes when team_flow_report is called. */
  autoCommitOnReport: true,
  /** Automatically pre-sync an approved worktree against the latest runBranch before squash-merging. */
  autoPresyncWorktree: true,
  /** Automatically merge an approved item's worktree branch into the run branch. */
  autoMergeWorktree: true,
  /** Automatically clean up temporary worktrees when the run is finalized. */
  autoCleanupWorktrees: true,
  /** Automatically reconcile team workflow events and wake inactive workers/reviewers. */
  autoOrchestrate: true,
  /** Wake assigned workers when their task dependencies are satisfied. */
  autoWakeUnblocked: true,
  /** Wake assigned reviewers when an item has been reported. */
  autoWakeReviewers: true,
  /** Notify the Lead when all items in the plan are approved. */
  autoNotifyConverged: true,
  /** Automatically evaluate quality gates and finalize run when all items are approved without manual Lead command. */
  autoFinalize: false,
  /**
   * External review checkpoint mode:
   * - `off` (default): autonomous progression without external pause points.
   * - `wave`: pause after each completed dependency wave (and before finalize) for an external reviewer.
   * - `pre_finalize`: run all waves autonomously, then pause once before finalization for an external reviewer.
   */
  externalReviewGate: 'off',
  /** Maximum workers awake on unfinished items at once; 0 disables the governor. */
  maxActiveWorkers: 0,
  /** Interval in seconds for the liveness watchdog timer (0 disables the timer). */
  watchdogIntervalSeconds: 30,
  /** Maximum interval in seconds for adaptive watchdog backoff when run rev is idle. */
  watchdogMaxIntervalSeconds: 180,
  /** Max automatic nudges for an inactive member with no item progress before escalating to Lead (0 disables). */
  maxStallNudges: 2,
  /** Minimum seconds elapsed since last wake/nudge before treating an inactive member as stalled. */
  stallNudgeDelaySeconds: 45,
  /** Seconds a continuously running member may stay on an item with zero board progress before warning the Lead (0 disables, ADR-054). */
  activeStallTimeoutSeconds: 420,
  /** Subscribe to agent/status idle events for near-instant orchestration. */
  eventDrivenOrchestrator: true,
  /** Spawn Wave 1 workers upfront and defer Wave 2+/pure reviewers until ready/reported. */
  lazyStaffing: false,
  /** Default model-facing status projection: `full` (compatible) or `brief` (token-efficient). */
  statusView: 'full',
  /** Maximum diff lines attached to a review/wake notification. */
  reviewDiffLines: 120,
  /** Maximum diff bytes attached to a review/wake notification. */
  reviewDiffBytes: 12288,
  /** Maximum characters kept in one audit event detail (capped by MAX_TEXT). */
  eventDetailMaxChars: 800,
  /** Base board poll interval in milliseconds; clients back off when nothing changes. */
  boardPollMs: 1200,
  /** Legacy mode: register all 17 tools to every member regardless of role. */
  legacyAllTools: false,
  /** Filter registered tools by role to reduce model prompt schema overhead. */
  roleToolScoping: true,
  /** Prune redundant collaboration/devkit tools in fast-fix, feature, and pr-review presets when inactive. */
  presetToolPruning: true,
  /** Prune Lead tools it cannot use in the current run state (owner-only and pending plan approval tools). */
  leadStageToolPruning: true,
  /** Pre-flight check in team_flow_report: fail fast on non-zero exit codes. */
  preReportCheck: true,
  /** Require at least one minor/major finding for request_changes (disallows pure nit rework). */
  nitTolerance: true,
  /** Archive full reports and reviews of approved items to disk to reduce state payload. */
  archiveApprovedItems: false,
  /** Thinking / reasoning-effort routing mode: 'auto' | 'role' | 'off'. */
  thinkingRouting: 'auto',
  /** Default semantic bias for normal implementation items on models without 'medium' effort: 'low' | 'high'. */
  thinkingDefaultBias: 'low',
  /** Route the Lead at the high planning tier only until a run exists; once team_flow_plan commits, it coordinates at low (escalations still raise it). */
  leadDowngradeAfterPlan: true,
  /** Single-worker fast path: team_flow_plan gives every item to one worker and a passing host verify replaces peer review (also set by preset "fast-path"). */
  fastPath: false,
  /** Notify and accept multiple independent reviewers in parallel on the same report. */
  parallelReviews: true,
  /** Default review depth when not specified or auto-escalated: 'auto' | 'light' | 'standard' | 'deep'. */
  defaultReviewDepth: 'auto',
  /** Require explicit dod_checks on deep-depth approvals. */
  strictReviewRubric: false,
  /** Let standard-depth reviewers reuse a matching host-verified snapshot after sampling one check. */
  reviewReuseHostVerify: true,
  /** Let a downstream item start once every unapproved dependency is in review with a passing host verify (it still reports only after approval). */
  earlyDownstreamStart: true,
  /** Approve a first report without peer review when it is auto-classified light, touches no high-risk file, and host verify passed. */
  autoApproveLowRisk: true,
  /** Split one reviewer's same-wave items across up to N reviewers at plan time (1 = no split). */
  reviewerFanout: 2,
})
