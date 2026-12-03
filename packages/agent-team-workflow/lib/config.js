/**
 * Configuration resolution for the Agent Team Workflow plugin.
 *
 * The plugin deliberately exports no Cordis `Config` (schemastery) so that it
 * has zero package dependencies and installs as a plain linked directory. All
 * defaults and range checks therefore live here, and the effective settings are
 * reported by `team_flow_status` so a deployment can verify what it got.
 */

/** Re-exported so callers can read the workflow version from either module. */
export { WORKFLOW_VERSION } from './workflow.js'

/** Named workflow presets selectable via `team_flow_plan { preset }`. */
export const WORKFLOW_PRESET_NAMES = Object.freeze(['fast-fix', 'feature', 'pr-review', 'deep-audit', 'fast-path'])

/** Preset overrides for run settings and per-item defaults. */
export const WORKFLOW_PRESETS = Object.freeze({
  'fast-fix': Object.freeze({
    settings: Object.freeze({
      maxReviewRounds: 1,
      defaultReviewDepth: 'light',
      thinkingDefaultBias: 'low',
      strictReviewRubric: false,
      parallelReviews: true,
    }),
    itemDefaults: Object.freeze({
      complexity: 'trivial',
      reviewDepth: 'light',
    }),
  }),
  feature: Object.freeze({
    settings: Object.freeze({
      maxReviewRounds: 2,
      defaultReviewDepth: 'auto',
      thinkingDefaultBias: 'low',
      strictReviewRubric: false,
      parallelReviews: true,
    }),
    itemDefaults: Object.freeze({
      complexity: 'normal',
      reviewDepth: 'auto',
    }),
  }),
  'pr-review': Object.freeze({
    settings: Object.freeze({
      maxReviewRounds: 2,
      defaultReviewDepth: 'standard',
      thinkingDefaultBias: 'high',
      strictReviewRubric: true,
      parallelReviews: true,
    }),
    itemDefaults: Object.freeze({
      complexity: 'normal',
      reviewDepth: 'auto',
    }),
  }),
  // Single-worker fast path (P5, ADR-031): one worker owns every item and the
  // host verify replaces peer review. `team_flow_plan` applies the rewrite.
  'fast-path': Object.freeze({
    settings: Object.freeze({
      fastPath: true,
      maxReviewRounds: 1,
      defaultReviewDepth: 'light',
      thinkingDefaultBias: 'low',
      strictReviewRubric: false,
      parallelReviews: true,
    }),
    itemDefaults: Object.freeze({
      complexity: 'normal',
      reviewDepth: 'light',
    }),
  }),
  'deep-audit': Object.freeze({
    settings: Object.freeze({
      maxReviewRounds: 3,
      defaultReviewDepth: 'deep',
      thinkingDefaultBias: 'high',
      strictReviewRubric: true,
      parallelReviews: true,
    }),
    itemDefaults: Object.freeze({
      complexity: 'complex',
      reviewDepth: 'deep',
    }),
  }),
})

/**
 * Apply an optional named workflow preset to run settings and normalized items
 * without overriding explicit per-item complexity or review_depth values.
 *
 * @param {object} effectiveSettings
 * @param {Array<object>} items
 * @param {Array<object>} rawItems
 * @param {string|null|undefined} presetName
 * @returns {{ preset: string|null, settings: object, items: Array<object> }}
 */
export function applyWorkflowPreset(effectiveSettings, items, rawItems = [], presetName = null) {
  const normalized = typeof presetName === 'string' ? presetName.trim().toLowerCase() : ''
  if (normalized.length === 0) {
    return { preset: null, settings: effectiveSettings, items }
  }
  const spec = WORKFLOW_PRESETS[normalized]
  if (spec === undefined) {
    throw new Error(`unknown workflow preset "${presetName}"; expected one of ${WORKFLOW_PRESET_NAMES.join(' | ')}`)
  }
  const patchedItems = items.map((item, idx) => {
    const raw = rawItems[idx] ?? {}
    return {
      ...item,
      complexity: raw.complexity === undefined ? spec.itemDefaults.complexity : item.complexity,
      reviewDepth: raw.review_depth === undefined ? spec.itemDefaults.reviewDepth : item.reviewDepth,
    }
  })
  return {
    preset: normalized,
    settings: { ...effectiveSettings, ...spec.settings },
    items: patchedItems,
  }
}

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
  /** Verification commands executed on runBranch after all item worktrees merge and before finalization. */
  integrationVerifyCommands: [],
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
  earlyDownstreamStart: false,
  /** Approve a first report without peer review when it is auto-classified light, touches no high-risk file, and host verify passed. */
  autoApproveLowRisk: false,
  /** Split one reviewer's same-wave items across up to N reviewers at plan time (1 = no split). */
  reviewerFanout: 1,
})

function clampInt(value, fallback, min, max) {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed)) return fallback
  const rounded = Math.trunc(parsed)
  if (rounded < min) return min
  if (rounded > max) return max
  return rounded
}

/**
 * Keep config-level workflow templates as plain JSON (validated when used, by
 * `normalizeWorkflowTemplate`): kebab-case names, at most 32, each at most 32 KB.
 */
function readWorkflows(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const out = {}
  for (const [rawName, raw] of Object.entries(value)) {
    const name = String(rawName).trim()
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 40) continue
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    let copy
    try {
      const body = JSON.stringify(raw)
      if (body.length > 32 * 1024) continue
      copy = JSON.parse(body)
    } catch {
      continue
    }
    out[name] = copy
    if (Object.keys(out).length >= 32) break
  }
  return out
}

function readHooks(value) {
  const safe = { taskCreated: [], taskCompleted: [], teammateIdle: [] }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return safe
  for (const event of Object.keys(safe)) {
    const handlers = Array.isArray(value[event]) ? value[event] : []
    for (const handler of handlers) {
      const command = readString(handler?.command, '', 4000)
      if (command.length === 0) continue
      const entry = { command }
      if (Number.isInteger(handler?.timeoutMs)) entry.timeoutMs = handler.timeoutMs
      const cwd = readString(handler?.cwd, '', 1024)
      if (cwd.length > 0) entry.cwd = cwd
      safe[event].push(entry)
      if (safe[event].length >= 8) break
    }
  }
  return safe
}

function readRoles(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const roles = {}
  for (const [rawName, rawRole] of Object.entries(value)) {
    const name = String(rawName).trim().toLowerCase()
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) continue
    if (rawRole === null || typeof rawRole !== 'object') continue
    const role = {}
    const provider = readString(rawRole.provider, '', 200)
    if (provider.length > 0) role.provider = provider
    const llmProvider = readString(rawRole.llmProvider, '', 200)
    if (llmProvider.length > 0) role.llmProvider = llmProvider
    const model = readString(rawRole.model, '', 200)
    if (model.length > 0) role.model = model
    const thinking = readString(rawRole.thinking, '', 16).toLowerCase()
    if (['off', 'low', 'medium', 'high', 'max', 'inherit'].includes(thinking)) role.thinking = thinking
    if (rawRole.maxTokens !== undefined && rawRole.maxTokens !== null) {
      const parsedTokens = Number.isInteger(rawRole.maxTokens) ? rawRole.maxTokens : Number.parseInt(String(rawRole.maxTokens), 10)
      if (Number.isFinite(parsedTokens) && parsedTokens > 0) role.maxTokens = Math.min(1_000_000, Math.max(256, Math.trunc(parsedTokens)))
    }
    const prompt = readString(rawRole.prompt, '', 4000)
    if (prompt.length > 0) role.prompt = prompt
    if (Array.isArray(rawRole.deny)) {
      const deny = normalizeToolPolicyList(rawRole.deny)
      if (deny.length > 0) role.deny = deny
    }
    if (Array.isArray(rawRole.allow)) {
      const allow = normalizeToolPolicyList(rawRole.allow)
      if (allow.length > 0) role.allow = allow
    }
    if (rawRole.readOnly === true) role.readOnly = true
    if (Object.keys(role).length > 0) roles[name] = role
    if (Object.keys(roles).length >= 32) break
  }
  return roles
}

/**
 * Normalize one role's tool-policy list to `tool` or `tool:action` entries.
 * @param value - raw array from the role config.
 * @returns deduplicated, bounded entries.
 */
function normalizeToolPolicyList(value) {
  if (!Array.isArray(value)) return []
  const entries = value
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => /^[a-z_]+(:[a-z_]+)?$/.test(entry))
  return [...new Set(entries)].slice(0, 64)
}

/** Normalize one command setting; strings keep their legacy shape. */
function readCommandEntry(entry) {
  if (typeof entry === 'string') {
    const command = entry.trim()
    return command.length > 0 ? command : null
  }
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null
  const command = typeof entry.command === 'string' ? entry.command.trim() : ''
  if (command.length === 0) return null
  const normalized = { command }
  if (Number.isFinite(entry.timeoutSeconds) && entry.timeoutSeconds > 0) {
    normalized.timeoutSeconds = Math.min(3600, Math.max(1, Math.trunc(entry.timeoutSeconds)))
  }
  if (entry.allowedFailure === true) normalized.allowedFailure = true
  return normalized
}

function readCommands(value) {
  if (!Array.isArray(value)) return []
  return value.map(readCommandEntry).filter((entry) => entry !== null).slice(0, 16)
}

/** @returns one of 'off' | 'serial' | 'parallel' (booleans kept for compat). */
export function readWorktreeMode(value) {
  if (value === true) return 'parallel'
  if (value === false || value === undefined) return 'off'
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (text === 'parallel' || text === 'serial' || text === 'off') return text
  return 'off'
}

function readBool(value, fallback) {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return fallback
}

function readString(value, fallback, maxLength = 4096) {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (trimmed.length === 0) return fallback
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed
}

/**
 * Resolve raw Loader config into effective settings.
 * @param raw - raw `config` object from the plugin row.
 * @returns frozen effective settings.
 */
export function resolveSettings(raw = {}) {
  const config = raw !== null && typeof raw === 'object' ? raw : {}
  const context = readString(config.workerContext, DEFAULT_SETTINGS.workerContext, 16)
  return Object.freeze({
    artifactsDir: readString(config.artifactsDir, DEFAULT_SETTINGS.artifactsDir, 1024),
    maxReviewRounds: clampInt(config.maxReviewRounds, DEFAULT_SETTINGS.maxReviewRounds, 1, 5),
    maxParallelItems: clampInt(config.maxParallelItems, DEFAULT_SETTINGS.maxParallelItems, 1, 8),
    maxItems: clampInt(config.maxItems, DEFAULT_SETTINGS.maxItems, 1, 32),
    workerContext: context === 'fork' ? 'fork' : 'fresh',
    injectPolicy: readBool(config.injectPolicy, DEFAULT_SETTINGS.injectPolicy),
    writeArtifacts: readBool(config.writeArtifacts, DEFAULT_SETTINGS.writeArtifacts),
    stateReadCache: readBool(config.stateReadCache, DEFAULT_SETTINGS.stateReadCache),
    routeCaching: readBool(config.routeCaching, DEFAULT_SETTINGS.routeCaching),
    boardEfficiency: readBool(config.boardEfficiency, DEFAULT_SETTINGS.boardEfficiency),
    richToolPresentation: readBool(config.richToolPresentation, DEFAULT_SETTINGS.richToolPresentation),
    toolSurfaceStrategy: ['defer', 'stable', 'dynamic'].includes(readString(config.toolSurfaceStrategy, '', 16))
      ? readString(config.toolSurfaceStrategy, '', 16)
      : DEFAULT_SETTINGS.toolSurfaceStrategy,
    compactToolHistory: readBool(config.compactToolHistory, DEFAULT_SETTINGS.compactToolHistory),
    briefContextDigest: readBool(config.briefContextDigest, DEFAULT_SETTINGS.briefContextDigest),
    structuredFailureDiagnostics: readBool(config.structuredFailureDiagnostics, DEFAULT_SETTINGS.structuredFailureDiagnostics),
    orphanWorktreeGc: readBool(config.orphanWorktreeGc, DEFAULT_SETTINGS.orphanWorktreeGc),
    strictScopes: readBool(config.strictScopes, DEFAULT_SETTINGS.strictScopes),
    strictContracts: readBool(config.strictContracts, DEFAULT_SETTINGS.strictContracts),
    enforceWriteScopes: readBool(config.enforceWriteScopes, DEFAULT_SETTINGS.enforceWriteScopes),
    allowScopeOverlap: readBool(config.allowScopeOverlap, DEFAULT_SETTINGS.allowScopeOverlap),
    autoNotify: readBool(config.autoNotify, DEFAULT_SETTINGS.autoNotify),
    suppressNoOpWakeups: readBool(config.suppressNoOpWakeups, DEFAULT_SETTINGS.suppressNoOpWakeups),
    autoConcludeTerminalTools: readBool(config.autoConcludeTerminalTools, DEFAULT_SETTINGS.autoConcludeTerminalTools),
    leadQuiescence: readBool(config.leadQuiescence, DEFAULT_SETTINGS.leadQuiescence),
    requireReviewEvidence: readBool(config.requireReviewEvidence, DEFAULT_SETTINGS.requireReviewEvidence),
    proposalTimeoutMinutes: clampInt(config.proposalTimeoutMinutes, DEFAULT_SETTINGS.proposalTimeoutMinutes, 0, 1440),
    autoStaff: readBool(config.autoStaff, DEFAULT_SETTINGS.autoStaff),
    gitEnabled: readBool(config.gitEnabled, DEFAULT_SETTINGS.gitEnabled),
    gitBaseBranch: readString(config.gitBaseBranch, DEFAULT_SETTINGS.gitBaseBranch, 200),
    gitRemote: readString(config.gitRemote, DEFAULT_SETTINGS.gitRemote, 200),
    gitBranchPrefix: readString(config.gitBranchPrefix, DEFAULT_SETTINGS.gitBranchPrefix, 200),
    gitVerifyCommands: readCommands(config.gitVerifyCommands),
    integrationVerifyCommands: readCommands(config.integrationVerifyCommands),
    gitRequireVerify: readBool(config.gitRequireVerify, DEFAULT_SETTINGS.gitRequireVerify),
    hostVerifyOnReport: readBool(config.hostVerifyOnReport, DEFAULT_SETTINGS.hostVerifyOnReport),
    verifyCache: readBool(config.verifyCache, DEFAULT_SETTINGS.verifyCache),
    verifyCacheTtlSeconds: clampInt(config.verifyCacheTtlSeconds, DEFAULT_SETTINGS.verifyCacheTtlSeconds, 0, 86_400),
    verifyFailureTtlSeconds: clampInt(config.verifyFailureTtlSeconds, DEFAULT_SETTINGS.verifyFailureTtlSeconds, 0, 86_400),
    verifyCacheMaxEntries: clampInt(config.verifyCacheMaxEntries, DEFAULT_SETTINGS.verifyCacheMaxEntries, 1, 2_000),
    hostVerifyTimeoutSeconds: clampInt(config.hostVerifyTimeoutSeconds, DEFAULT_SETTINGS.hostVerifyTimeoutSeconds, 1, 3_600),
    integrationVerifyTimeoutSeconds: clampInt(config.integrationVerifyTimeoutSeconds, DEFAULT_SETTINGS.integrationVerifyTimeoutSeconds, 1, 7_200),
    verifyCommandConcurrency: clampInt(config.verifyCommandConcurrency, DEFAULT_SETTINGS.verifyCommandConcurrency, 1, 8),
    freshProvider: readString(config.freshProvider, DEFAULT_SETTINGS.freshProvider, 200),
    forkProvider: readString(config.forkProvider, DEFAULT_SETTINGS.forkProvider, 200),
    roles: readRoles(config.roles),
    hooks: readHooks(config.hooks),
    customWorkflows: readBool(config.customWorkflows, DEFAULT_SETTINGS.customWorkflows),
    workflows: readWorkflows(config.workflows),
    workflowEditor: readBool(config.workflowEditor, DEFAULT_SETTINGS.workflowEditor),
    runHistory: readBool(config.runHistory, DEFAULT_SETTINGS.runHistory),
    planFirst: readBool(config.planFirst, DEFAULT_SETTINGS.planFirst),
    autoApprovePlan: readBool(config.autoApprovePlan, DEFAULT_SETTINGS.autoApprovePlan),
    planApprover: readString(config.planApprover, DEFAULT_SETTINGS.planApprover, 16) === 'peer' ? 'peer' : 'lead',
    tokenBudgetPerMember: clampInt(config.tokenBudgetPerMember, DEFAULT_SETTINGS.tokenBudgetPerMember, 0, 1_000_000_000),
    tokenBudgetPerRun: clampInt(config.tokenBudgetPerRun, DEFAULT_SETTINGS.tokenBudgetPerRun, 0, 1_000_000_000),
    worktreeIsolation: readWorktreeMode(config.worktreeIsolation),
    autoWorktree: readBool(config.autoWorktree, DEFAULT_SETTINGS.autoWorktree),
    lazyWorktreeProvision: readBool(config.lazyWorktreeProvision, DEFAULT_SETTINGS.lazyWorktreeProvision),
    deferWorktreeProvision: readBool(config.deferWorktreeProvision, DEFAULT_SETTINGS.deferWorktreeProvision),
    worktreeProvisionConcurrency: clampInt(config.worktreeProvisionConcurrency, DEFAULT_SETTINGS.worktreeProvisionConcurrency, 1, 8),
    autoCommitOnReport: readBool(config.autoCommitOnReport, DEFAULT_SETTINGS.autoCommitOnReport),
    autoPresyncWorktree: readBool(config.autoPresyncWorktree, DEFAULT_SETTINGS.autoPresyncWorktree),
    autoMergeWorktree: readBool(config.autoMergeWorktree, DEFAULT_SETTINGS.autoMergeWorktree),
    autoCleanupWorktrees: readBool(config.autoCleanupWorktrees, DEFAULT_SETTINGS.autoCleanupWorktrees),
    autoOrchestrate: readBool(config.autoOrchestrate, DEFAULT_SETTINGS.autoOrchestrate),
    autoWakeUnblocked: readBool(config.autoWakeUnblocked, DEFAULT_SETTINGS.autoWakeUnblocked),
    autoWakeReviewers: readBool(config.autoWakeReviewers, DEFAULT_SETTINGS.autoWakeReviewers),
    autoNotifyConverged: readBool(config.autoNotifyConverged, DEFAULT_SETTINGS.autoNotifyConverged),
    autoFinalize: readBool(config.autoFinalize, DEFAULT_SETTINGS.autoFinalize),
    externalReviewGate: (() => {
      const mode = readString(config.externalReviewGate, DEFAULT_SETTINGS.externalReviewGate, 24).toLowerCase()
      return mode === 'wave' || mode === 'pre_finalize' ? mode : 'off'
    })(),
    maxActiveWorkers: clampInt(config.maxActiveWorkers, DEFAULT_SETTINGS.maxActiveWorkers, 0, 8),
    watchdogIntervalSeconds: clampInt(config.watchdogIntervalSeconds, DEFAULT_SETTINGS.watchdogIntervalSeconds, 0, 3600),
    watchdogMaxIntervalSeconds: clampInt(config.watchdogMaxIntervalSeconds, DEFAULT_SETTINGS.watchdogMaxIntervalSeconds, 30, 3600),
    maxStallNudges: clampInt(config.maxStallNudges, DEFAULT_SETTINGS.maxStallNudges, 0, 5),
    stallNudgeDelaySeconds: clampInt(config.stallNudgeDelaySeconds, DEFAULT_SETTINGS.stallNudgeDelaySeconds, 0, 3600),
    eventDrivenOrchestrator: readBool(config.eventDrivenOrchestrator, DEFAULT_SETTINGS.eventDrivenOrchestrator),
    lazyStaffing: readBool(config.lazyStaffing, DEFAULT_SETTINGS.lazyStaffing),
    statusView: readString(config.statusView, DEFAULT_SETTINGS.statusView, 16) === 'brief' ? 'brief' : 'full',
    reviewDiffLines: clampInt(config.reviewDiffLines, DEFAULT_SETTINGS.reviewDiffLines, 0, 500),
    reviewDiffBytes: clampInt(config.reviewDiffBytes, DEFAULT_SETTINGS.reviewDiffBytes, 0, 65536),
    eventDetailMaxChars: clampInt(config.eventDetailMaxChars, DEFAULT_SETTINGS.eventDetailMaxChars, 40, 4000),
    boardPollMs: clampInt(config.boardPollMs, DEFAULT_SETTINGS.boardPollMs, 500, 60000),
    legacyAllTools: readBool(config.legacyAllTools, DEFAULT_SETTINGS.legacyAllTools),
    roleToolScoping: readBool(config.roleToolScoping, DEFAULT_SETTINGS.roleToolScoping),
    presetToolPruning: readBool(config.presetToolPruning, DEFAULT_SETTINGS.presetToolPruning),
    leadStageToolPruning: readBool(config.leadStageToolPruning, DEFAULT_SETTINGS.leadStageToolPruning),
    preReportCheck: readBool(config.preReportCheck, DEFAULT_SETTINGS.preReportCheck),
    nitTolerance: readBool(config.nitTolerance, DEFAULT_SETTINGS.nitTolerance),
    archiveApprovedItems: readBool(config.archiveApprovedItems, DEFAULT_SETTINGS.archiveApprovedItems),
    thinkingRouting: (() => {
      const mode = readString(config.thinkingRouting, DEFAULT_SETTINGS.thinkingRouting, 16).toLowerCase()
      return mode === 'role' || mode === 'off' ? mode : 'auto'
    })(),
    thinkingDefaultBias: readString(config.thinkingDefaultBias, DEFAULT_SETTINGS.thinkingDefaultBias, 16).toLowerCase() === 'high' ? 'high' : 'low',
    leadDowngradeAfterPlan: readBool(config.leadDowngradeAfterPlan, DEFAULT_SETTINGS.leadDowngradeAfterPlan),
    fastPath: readBool(config.fastPath, DEFAULT_SETTINGS.fastPath),
    parallelReviews: readBool(config.parallelReviews, DEFAULT_SETTINGS.parallelReviews),
    defaultReviewDepth: (() => {
      const d = readString(config.defaultReviewDepth, DEFAULT_SETTINGS.defaultReviewDepth, 16).toLowerCase()
      return d === 'light' || d === 'standard' || d === 'deep' ? d : 'auto'
    })(),
    strictReviewRubric: readBool(config.strictReviewRubric, DEFAULT_SETTINGS.strictReviewRubric),
    reviewReuseHostVerify: readBool(config.reviewReuseHostVerify, DEFAULT_SETTINGS.reviewReuseHostVerify),
    earlyDownstreamStart: readBool(config.earlyDownstreamStart, DEFAULT_SETTINGS.earlyDownstreamStart),
    autoApproveLowRisk: readBool(config.autoApproveLowRisk, DEFAULT_SETTINGS.autoApproveLowRisk),
    reviewerFanout: clampInt(config.reviewerFanout, DEFAULT_SETTINGS.reviewerFanout, 1, 4),
  })
}

/**
 * The subset of settings frozen into one run, so a later config change cannot
 * silently rewrite the rules a run was planned under.
 * @param settings - effective settings.
 * @returns run-scoped settings record.
 */
export function runSettings(settings) {
  return {
    maxReviewRounds: settings.maxReviewRounds,
    maxParallelItems: settings.maxParallelItems,
    workerContext: settings.workerContext,
    briefContextDigest: settings.briefContextDigest,
    structuredFailureDiagnostics: settings.structuredFailureDiagnostics,
    orphanWorktreeGc: settings.orphanWorktreeGc,
    strictScopes: settings.strictScopes,
    strictContracts: settings.strictContracts,
    enforceWriteScopes: settings.enforceWriteScopes,
    allowScopeOverlap: settings.allowScopeOverlap,
    requireReviewEvidence: settings.requireReviewEvidence,
    proposalTimeoutMinutes: settings.proposalTimeoutMinutes,
    autoStaff: settings.autoStaff,
    gitEnabled: settings.gitEnabled,
    gitBaseBranch: settings.gitBaseBranch,
    gitRemote: settings.gitRemote,
    gitBranchPrefix: settings.gitBranchPrefix,
    gitVerifyCommands: settings.gitVerifyCommands.map((entry) => (typeof entry === 'string' ? entry : { ...entry })),
    integrationVerifyCommands: settings.integrationVerifyCommands.map((entry) => (typeof entry === 'string' ? entry : { ...entry })),
    gitRequireVerify: settings.gitRequireVerify,
    hostVerifyOnReport: settings.hostVerifyOnReport,
    verifyCache: settings.verifyCache,
    verifyCacheTtlSeconds: settings.verifyCacheTtlSeconds,
    verifyFailureTtlSeconds: settings.verifyFailureTtlSeconds,
    verifyCacheMaxEntries: settings.verifyCacheMaxEntries,
    hostVerifyTimeoutSeconds: settings.hostVerifyTimeoutSeconds,
    integrationVerifyTimeoutSeconds: settings.integrationVerifyTimeoutSeconds,
    verifyCommandConcurrency: settings.verifyCommandConcurrency,
    freshProvider: settings.freshProvider,
    forkProvider: settings.forkProvider,
    roles: { ...settings.roles },
    hooks: { taskCreated: [...settings.hooks.taskCreated], taskCompleted: [...settings.hooks.taskCompleted], teammateIdle: [...settings.hooks.teammateIdle] },
    planFirst: settings.planFirst,
    autoApprovePlan: settings.autoApprovePlan,
    planApprover: settings.planApprover,
    tokenBudgetPerMember: settings.tokenBudgetPerMember,
    tokenBudgetPerRun: settings.tokenBudgetPerRun,
    worktreeIsolation: settings.worktreeIsolation,
    autoWorktree: settings.autoWorktree,
    lazyWorktreeProvision: settings.lazyWorktreeProvision,
    deferWorktreeProvision: settings.deferWorktreeProvision,
    worktreeProvisionConcurrency: settings.worktreeProvisionConcurrency,
    autoCommitOnReport: settings.autoCommitOnReport,
    autoPresyncWorktree: settings.autoPresyncWorktree,
    autoMergeWorktree: settings.autoMergeWorktree,
    autoCleanupWorktrees: settings.autoCleanupWorktrees,
    autoOrchestrate: settings.autoOrchestrate,
    autoWakeUnblocked: settings.autoWakeUnblocked,
    autoWakeReviewers: settings.autoWakeReviewers,
    autoNotifyConverged: settings.autoNotifyConverged,
    autoFinalize: settings.autoFinalize,
    leadQuiescence: settings.leadQuiescence,
    externalReviewGate: settings.externalReviewGate,
    maxActiveWorkers: settings.maxActiveWorkers,
    watchdogIntervalSeconds: settings.watchdogIntervalSeconds,
    watchdogMaxIntervalSeconds: settings.watchdogMaxIntervalSeconds,
    maxStallNudges: settings.maxStallNudges,
    stallNudgeDelaySeconds: settings.stallNudgeDelaySeconds,
    eventDrivenOrchestrator: settings.eventDrivenOrchestrator,
    lazyStaffing: settings.lazyStaffing,
    eventDetailMaxChars: settings.eventDetailMaxChars,
    boardPollMs: settings.boardPollMs,
    legacyAllTools: settings.legacyAllTools,
    roleToolScoping: settings.roleToolScoping,
    presetToolPruning: settings.presetToolPruning,
    leadStageToolPruning: settings.leadStageToolPruning,
    preReportCheck: settings.preReportCheck,
    nitTolerance: settings.nitTolerance,
    archiveApprovedItems: settings.archiveApprovedItems,
    thinkingRouting: settings.thinkingRouting,
    thinkingDefaultBias: settings.thinkingDefaultBias,
    leadDowngradeAfterPlan: settings.leadDowngradeAfterPlan,
    fastPath: settings.fastPath,
    parallelReviews: settings.parallelReviews,
    defaultReviewDepth: settings.defaultReviewDepth,
    strictReviewRubric: settings.strictReviewRubric,
    reviewReuseHostVerify: settings.reviewReuseHostVerify,
    earlyDownstreamStart: settings.earlyDownstreamStart,
    autoApproveLowRisk: settings.autoApproveLowRisk,
    reviewerFanout: settings.reviewerFanout,
  }
}
