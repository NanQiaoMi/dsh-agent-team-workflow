# Architecture Decision Records (DECISIONS.md)

This file records key architectural choices and trade-offs across the repository so future sessions do not re-litigate settled constraints or reintroduce past pitfalls.

---

## ADR-001: Zero External Dependencies & Pure Node.js ESM

- **Decision**: Keep all three packages (`agent-team-workflow`, `dsh-git-graph`, `tool-guard-kit`) on pure Node.js ESM using only `node:*` built-in modules, with no `npm install` or transpilation step.
- **Rationale**: Plugins load directly as linked directories inside DeepSeek Harness (DSH). Avoiding external packages eliminates supply-chain drift, lockfile churn, and runtime install failures, and ensures tests run identically in local Node and GitHub Actions (`node 22` / `node 24`).
- **Trade-off**: Configuration validation lives in pure JS (`lib/config.js`) rather than Cordis `schemastery`, and `tools.integration.test.mjs` includes a zero-dependency JSON-Schema fallback when `@deepseek-ai/dsh-tools` is not present.

## ADR-002: Barrel Facade Pattern for Splitting Large `lib/*.js` Modules

- **Decision**: When breaking up oversized core modules (started with `lib/tools.js` → `lib/tools/*.js` in PR #15; planned for `lib/workflow.js` and `lib/dashboard.js`), keep `lib/<name>.js` as a thin barrel facade preserving every existing named export, and organize submodules as a strict DAG above a shared leaf module.
- **Rationale**: Over two dozen internal files and test suites import from `lib/workflow.js` and `lib/dashboard.js`. A thin facade prevents mass import churn and preserves external/test contracts while keeping each domain submodule focused and reviewable.
- **Trade-off**: Slightly more files under `lib/<name>/`, mitigated by strict acyclic imports and planned architecture guardrails.

## ADR-003: Worktree Safety Invariants (v2.1–v2.2)

- **Decision**: Enforce four layered git/worktree safety invariants in `worktree-manager.js` and `orchestrator.js`:
  1. **Wave 1+ Lazy Provisioning** (`lazyWorktreeProvision`): Only provision worktrees for unlocked items initially; provision downstream waves lazily from the latest `runBranch` after upstream merges.
  2. **In-Scope Auto-Commit on Report** (`autoCommitOnReport`): Safely commit uncommitted changes within `item.writeScopes` during `team_flow_report`, while rejecting out-of-scope edits instead of silently dropping work.
  3. **Conflict-Free Auto-Presync**: Before squash-merging an approved worktree, attempt `abortOnConflict: true` sync with latest `runBranch` so clean rebases never waste a model turn.
  4. **Post-Merge Integration Gate** (`integrationVerifyCommands`): Block `finalize` unless integration checks pass on `runBranch`.
- **Rationale**: Parallel agents previously suffered from stale Wave 1+ baselines, dropped uncommitted changes, unnecessary conflict wakeups, and "false green" finalizations when independent branches broke each other upon merge.

## ADR-004: Token & Latency Efficiency Invariants (v2.1–v2.3)

- **Decision**: Control prompt/schema bloat and reasoning cost through measurable gates:
  - `presetToolPruning` in `lib/tool-matrix.js` trims non-essential collaboration tools per preset (`fast-fix`, `feature`, `pr-review`) and re-adds them dynamically via `refreshMemberTools` if collaboration escalates.
  - `hostVerifyOnReport` records a tamper-resistant `hostVerified` SHA-bound snapshot so `light` reviews skip redundant slow test reruns.
  - Lead policy text is slimmed under 3.2 KB (`1,875 B` measured) with consecutive-failure circuit-breaker guidance.
  - `thinking-router.js` escalates reasoning on rework/stall recovery and downgrades non-blocking turns once `tokenBudgetPerRun` reaches 80%.
  - `bench/measure-payloads.mjs --check` enforces hard byte budgets in CI.
- **Rationale**: Tool schemas and policies are re-sent on every model turn; shrinking them yields multiplicative token and wall-clock savings across multi-agent runs.

## ADR-005: Keep `client.js` Single-File Under Webview Sandbox Contract

- **Decision**: Defer splitting `packages/agent-team-workflow/client.js` (5,595 lines) and `packages/dsh-git-graph/client.js` (2,000 lines) during the v2.4 backend modularization.
- **Rationale**: Both files execute inside the Host webview sandbox with a strict zero-external-require contract verified by `test/client.contract.test.mjs`. Splitting them cleanly would require introducing either a client bundler or a multi-file loader contract in DSH, which conflicts with ADR-001 unless specifically scoped as a separate UI milestone.

## ADR-006: Automated Architecture Guardrails in CI

- **Decision**: Add `packages/agent-team-workflow/bench/check-architecture.mjs --check` to CI to verify zero external `dependencies` across all packages, an acyclic ESM import graph across `packages/agent-team-workflow/lib/**/*.js`, and strict line-count budgets for barrel facades (`<= 120` lines) and domain modules.
- **Rationale**: After breaking `lib/tools.js`, `lib/workflow.js`, and `lib/dashboard.js` into layered submodules (ADR-002), automated checks prevent accidental circular imports, barrel bloat, or third-party runtime dependency creep in future PRs.
- **Trade-off**: The override table existed for legacy modules; ADR-019 (v2.6 PR-9A) decomposed them and emptied it, leaving one 750-line budget for every module.

## ADR-007: v2.5 Execution-Efficiency Invariants

- **Decision**: Keep the v2.5 (`docs/43`) efficiency mechanisms behind the following invariants:
  1. **Content-addressed verify cache** (`lib/verify-cache.js`, `lib/verify-command.js`): a command result is reusable only when tree SHA, normalized command string, and stable working directory all match; a dirty worktree is never cached; failed results use a short TTL; `verifyCache:false` disables it.
  2. **State read cache + compact persistence** (`lib/store.js`): reads are cached per state file metadata, writes are batched per pass, and serialized state omits derived/transient fields; archived approved items remain retrievable and gate-compatible.
  3. **Earliest-deadline watchdog scheduling** (`lib/watchdog-scheduler.js`): the next wake-up is `min(backoff, pending stall deadline)`, and only un-escalated stalls hold a deadline.
  4. **Tool schema compression + Lead stage-aware pruning** (`lib/tool-matrix.js`, `lib/tools/*`): schemas stay under `bench/measure-payloads.mjs` budgets; Lead starts with 16 tools, gains approval/report tools by stage, and `leadStageToolPruning:false` / `legacyAllTools:true` restore the legacy surface.
  5. **Worker dispatch governor** (`lib/dispatch-governor.js`): `maxActiveWorkers` caps distinct awake workers per pass; over-cap items stay READY and retry later, and denials increment `dispatchSuppressed`; `0` (default) disables the cap.
  6. **Opt-in standard-review host-snapshot reuse** (`reviewReuseHostVerify`, `lib/protocol.js`): only `standard` reviews, only when `hostVerified.sha` equals current HEAD, only when every configured verify command is covered by a successful host result; the reviewer must still sample-check and cite the snapshot.
- **Rationale**: Each mechanism targets a measured structural cost in `docs/43` §2.1 / `docs/evidence/live-v25/bench-runtime.txt`: duplicate verification runs, repeated state reads/writes, late stall nudges, per-turn schema re-sending, and worker fan-out.
- **Trade-off**: Cache hits depend on tree SHA rather than file content, so dirty/untracked-worktree verification is deliberately uncached; the dispatch cap can delay ready items (by design) and its default stays off for compatibility; host-snapshot reuse remains opt-in because it trades independent verification for latency.

## ADR-008: Evidence Discipline for Efficiency Claims

- **Decision**: Split efficiency evidence into two explicitly labeled classes and never mix them:
  1. **Structural bench**: deterministic local output from `bench/measure-payloads.mjs`, `bench/measure-runtime.mjs`, `bench/check-architecture.mjs`, and the three package test suites, archived verbatim under `docs/evidence/`.
  2. **Live run A/B**: real DSH/model runs comparing token usage and wall-clock under the same fixture, provider, model, task, and member configuration, with at least 3 runs per side, reporting median and min–max.
- **Rationale**: Structural counters are reproducible and gate-able but do not prove model-level token or wall-clock savings; live runs are noisy and environment-dependent but are the only valid evidence for end-to-end efficiency. Conflating them invites fabricated or misleading conclusions.
- **Rule**: A live-run conclusion may only be written after following `docs/evidence/live-v25/live-run-capture.md`; until then the item stays explicitly pending. If `state.usage` is unavailable for a run, its token metrics are "not available", never zero.
- **Rule (bench timing)**: A bench that shims or wraps an executable must warm the wrapper up before any timer starts. A freshly written script can pay a multi-second OS scan cost on first execution (2.8–3.1s observed on macOS); that cost is harness overhead, never product duration.
- **Rule (bench determinism)**: A gate that counts subprocesses must exercise a path whose count is deterministic for the same code. Where production legitimately retries a racy operation (concurrent `git worktree add`), the counted scenario uses the serial path; retry overhead is an environment property, not a code regression, and a count that moves with runner timing cannot gate anything. One observed example: the same commit reported 4 adds / 12 git calls on node 24 and 5 adds / 14 calls on node 22 after a handled race retry.

## ADR-009: Approval Merge Probe Reuse (v2.5 follow-up)

- **Decision**: Resolve the repository root, current branch, and run-branch HEAD once per approval-merge batch (`gitRepoContext` + `createApprovalMergeContext`) and pass that mutable context through `autoMergeApprovedWorktree`. `gitRepoContext` reads root and branch in one `git rev-parse` process, and the approval tool path reuses the same context instead of a full `gitStatus`. Per-item worktree dirty checks, presync, and the merge itself are unchanged; callers that do not pass a context keep the full `gitStatus` path.
- **Rationale**: The runtime bench measured 17 git subprocesses for two approvals; six were repeated `gitStatus` probes (root, porcelain summary, remote) and two were repeated run-head reads. Reusing batch context reaches the documented ≤12 target without weakening safety.
- **Trade-off**: The context is mutated after each successful merge (`branch`, `runHeadSha`); it must not be shared across runs, and a failed merge leaves it unadvanced so the next item pays one extra branch probe instead of risking a wrong-branch merge.

## ADR-010: Zero-Clone State Reads & Zero-Allocation Guard Policies (v2.6 PR-0)

- **Decision**: Add `store.peekCachedState(agent)` as the read-only, zero-clone sibling of `cachedState(agent)`, and compile every `tool-guard-kit` policy once into `{ role, readOnly, allow, deny, allowSet, denySet, allowText }` plus a prebuilt mutating-tool classifier.
  1. Synchronous hot paths (native tool guard, write-scope guard, thinking router, orchestrator watchdog, prompt-context hooks) read `peekCachedState` when available and must never mutate the returned reference; `cachedState` keeps returning a deep clone for all existing callers.
  2. `check()` on the static policy table performs Set lookups and reuses `allowText`; only `resolvePolicy` (dynamic) compiles a policy per call. The public normalized shape keeps `allow` / `deny` arrays for compatibility.
  3. `teamSubjectResolver` maps `team_flow_*` tools to `null` so role `allow` lists cannot block workflow coordination tools, and the write-scope guard installs lazily via `ensureScopeGuard()` when a run enables `enforceWriteScopes` while the plugin-level switch is off.
- **Rationale**: A 20-item run's state is ~315 KB; cloning it on every guarded tool call dominated the synchronous guard path (`docs/43` H1). Precompiled policies remove per-call array/Set rebuilds and linear `Array.includes` scans measured on every `read` / `edit` / `bash`.
- **Trade-off**: `peekCachedState` exposes a mutable in-memory reference; the contract is enforced by tests (`phase2-sandbox-and-store.test.mjs`) and by call-site discipline (read-only). Dynamic `resolvePolicy` callbacks still pay one lightweight compile per call.

## ADR-011: Git Graph Fingerprint Cache, Single-Flight and ETag/304 (v2.6 PR-1)

- **Decision**: Make the Git Graph snapshot path cheap when nothing changed, behind reversible switches:
  1. **One repo probe**: `git rev-parse --show-toplevel --git-dir` replaces the separate `--is-inside-work-tree` and `--show-toplevel` calls, and `status` / `log` / `branch` run in parallel (`Promise.all`), capping one snapshot at 4 subprocesses.
  2. **Zero-subprocess fingerprint** (`computeRepoFingerprint`): stats `.git/HEAD`, `index`, `packed-refs`, `refs/heads`, `refs/remotes` and the current branch ref. Same fingerprint inside `cacheTtlMs` (default 1500) returns the cached snapshot with no subprocess; after the TTL only `git status` is re-checked, and `log` / `branch` are reused unless the status digest changed.
  3. **Single-flight**: concurrent `getGitSnapshot(cwd, limit)` calls share one in-flight build.
  4. **Strong ETag / 304**: `snapshotEtag` hashes limit + HEAD + status digest + branches; the route returns `304 Not Modified` on `If-None-Match`, and the client skips `res.json()` and state updates (no re-render). The client backs off 2s → 4s → 8s when idle, refreshes immediately on `visibilitychange`, and stops polling while hidden.
  5. **Compact tool output**: `git_graph_*` renders `JSON.stringify(value)` and declares `isConcurrencySafe: () => true`.
- **Rationale**: A 2s poll used to spawn 5 serial git processes even on an idle repository (~150/min per window). The fingerprint + TTL + 304 path removes nearly all idle work while keeping untracked-file changes visible after at most one TTL window.
- **Trade-off**: untracked-only changes are invisible until the TTL expires and `status` runs; branch moves outside the stats (e.g. exotic refs) are caught by the next full fingerprint miss. `enableCache:false` / `adaptivePoll:false` restore the old behavior, and `cacheTtlMs:0` forces a status re-check on every request.

## ADR-012: Board/Member Route ETag Cache, Zero-Copy Snapshots and Read-Only Devkit (v2.6 PR-2)

- **Decision**: Make the live board and member-drawer polls cheap when nothing changed, behind the reversible `routeCaching` switch (default `true`):
  1. **Complete ETag signature**: the board ETag hashes the state revision plus everything else the response renders — sections mode, roster (name/role/status/context), shared tasks (id/revision/status/owner), per-member routing call counts and a devkit digest. The member ETag hashes revision, roster record and transcript `totalEvents` / `lastSeq`. A roster-only or routing-only change therefore always produces a new ETag and a `200`, never a false `304`.
  2. **Zero-copy precheck**: when `store.peekCachedState(agent)` holds the last state and no proposals are pending, the route computes the signature and answers `304`/cached-body/a `since_rev` delta without cloning ~300 KB of state. Pending proposals always fall through to `readState` + `settleExpiredProposals`, so lazy settlement is never skipped.
  3. **Serialized-body cache**: one `<session>:<sections>` entry (bounded at 32) holds the exact response bytes; a cache hit returns them without `JSON.parse`/`JSON.stringify`. `since_rev === rev` still yields the tiny `{ unchanged: true }` delta.
  4. **Read-only devkit**: `readDevkitSummaryReadOnly(cwd)` stats `manifest.json` and `contracts/` and caches the summary for 5s; it never `mkdir`s, writes templates or scans the repository on a `GET`.
  5. **Tail-scan transcript**: `summarizeTranscript` scans from the end and stops at `limit`, returning `lastSeq` so the member ETag notices new activity; a 10,000-event session costs O(limit).
  6. **Client**: the member drawer sends `If-None-Match`, skips `response.json()` and state updates on `304`, and pauses while the document is hidden.
- **Rationale**: the board polls every ~1.2s and the drawer every few seconds; before this change each poll re-read and deep-cloned state, re-parsed the devkit manifest and re-serialized a ~100–300 KB payload even when nothing changed (`docs/43`).
- **Trade-off**: the signature must stay in lockstep with the payload — any new field that can change without bumping `rev` must be added to `signatureFor` (tests pin roster and routing invalidation). `routeCaching:false` restores the previous always-`200` behavior while keeping the read-only devkit path.

## ADR-013: Expanded Runtime Bench as the Regression Gate for v2.6 Hot Paths (v2.6 PR-3)

- **Decision**: Extend `bench/measure-runtime.mjs --check` with four structural measurements (now 29 rows, 18 gated) so each v2.6 optimization has a durable gate:
  1. `store.peek-vs-clone.1000-peeks` / `guard.hotpath.1000-checks-alloc` — patch `JSON.parse` / `JSON.stringify` / `structuredClone` and count calls; 1,000 peeks and 1,000 static guard checks must perform **0** deep-clone operations, and every peek returns the same in-memory reference (budget 0).
  2. `dashboard.route.304-state-reads` / `dashboard.route.304-clone-work` / `dashboard.route.devkit-created` — warm one board GET, then send `If-None-Match`; the 304 path must make **0** `readState` calls and **0** clone/serialize calls, and a GET must never create `.agentteam/devkit` (all budgets 0).
  3. `transcript.tail-scan.5000-events` — count numeric index reads through a `Proxy`; a 5,000-event transcript with `limit: 40` must read ≤50 indices (target 40) instead of 5,000.
  4. `git-graph.snapshot.calls` / `git-graph.cached.calls` — count real git subprocesses through the PATH shim; one fresh snapshot ≤4, an immediate fingerprint/TTL hit ≤1.
- **Rationale**: PR-0–PR-2 optimizations were pinned by unit tests, but a unit test can pass while a future refactor silently reintroduces clones, full-scan reads or extra subprocesses. Counting the actual work (clone calls, index reads, subprocesses) is deterministic and CI-able, unlike wall-clock timing, which stays informational.
- **Trade-off**: the counters are proxies — `dashboard.route.304-clone-work` cannot observe `buildSnapshot` directly (the module binding is static), so it pins the observable cost (state read + serialization); the route's unit tests pin the 304/body behavior separately. `git-graph.cached.calls` legitimately stays at 1 for the repository-context probe, so its budget is 1 rather than 0.

## ADR-014: Native Tool Concurrency, Cooperative Abort and Host-Local Presentation (v2.6 PR-4)

- **Decision**: Adopt the DSH capabilities confirmed by the PR-4 probes (see `docs/evidence/dsh-capability-probes.md`):
  1. **`isConcurrencySafe`**: `team_flow_status`, `team_flow_read`, `team_dev_lookup` and both `git_graph_*` tools declare `() => true`; mixed tools classify by action (`team_flow_work`/`team_flow_decide` → `list`; `team_flow_git` → `status`/`diff`/`pr_inspect`; `team_dev_contract` → `list`/`read`/`validate`). Anything else, including malformed arguments, is exclusive — the Host fails closed.
  2. **Cooperative cancellation**: `exec.signal` flows into `runCommand`/`defaultExec` (`lib/exec.js`), `gitVerify`, `verifyWithCache`, `runIntegrationVerify`, `fireHooks`, `runHook` and `runHostVerifyIfEnabled`. A pre-aborted signal starts no child; an abort during a run sends `SIGTERM` and then `SIGKILL` after two seconds; the normalized result carries `aborted: true` and exit code 130. Cancelled verify runs are never stored in `verify-cache`, are never written back, and a cancelled tool call never increments the repeated-failure breaker (it is a torn-down turn, not a failed attempt).
  3. **Host-local presentation**: `presentCall`/`presentResult` for the six workflow tools and the two git-graph tools return the Host's documented `card: 'generic'` union, behind `richToolPresentation` (default **false**). Presenters are total: a malformed argument or a throwing presenter returns `undefined`, so the Host falls back to its generic card.
- **Rationale**: read-only tools run in parallel only when they say so, and the default is exclusive; long verify commands otherwise keep running after the user cancels a turn, wasting CPU and pinning the run lock. Tool cards improve Host-side readability without touching model-facing tokens.
- **Trade-off**: the presentation switch stays off until Probe-2 is confirmed in a live DSH Desktop session (host-side contract passed, Desktop rendering is 未实测). `fireHooks` and verify commands now depend on a two-second SIGKILL grace; a child that ignores SIGTERM delays the abort by at most that grace. No config or `state.json` shape changed.

## ADR-015: Prefix-Stable Tool Surface, Creation-Time History Compaction and Cache Observability (v2.6 PR-5)

- **Decision**: Keep the prompt prefix reusable across a run and make the reuse measurable:
  1. **Tool surface strategy** (`toolSurfaceStrategy`, default `stable`): `stable` registers each role's full matrix — base role plus every duty it can pick up (reviewer / implementer) — once per member at install (`resolveFullRoleToolNames`), and `syncAgentTools` becomes add-only. `defer` registers the same superset and marks tools the member cannot use yet with `deferLoading: true`, and never mutates the surface at run time. `dynamic` keeps the previous stage/preset-pruned surface with add/remove reconciliation. Every add or remove in `dynamic`/`stable` increments `metrics.toolSurfaceMutations`, surfaced in the run report.
  2. **Creation-time history compaction** (`compactToolHistory`, default `true`): `wrapToolDefinitions` attaches a `finalizeContent` transform to `team_flow_status`, `team_flow_read` and `team_dev_lookup`. It replaces a result with a compact stub when (a) the rendered result exceeds 8,000 characters, or (b) the same member calls the same tool on the same board `rev` again ("unchanged" stub). The Host applies `finalizeContent` exactly once when the result is created, so earlier history entries are never rewritten — the cached prefix stays valid.
  3. **Cache observability**: `computeUsage` now reports `cacheHitRatio = cacheReadTokens / (cacheReadTokens + uncachedInputTokens + cacheWriteTokens)` per member, per role and in totals, plus `metrics = { toolSurfaceMutations, thinkingModelSwitches }`. `thinking-router.record` counts provider/model/effort changes per member as `switches`; `countRoutingSwitches` sums them. The final report gains a `## Prefix cache health` section and the dashboard usage block carries the same fields.
- **Rationale**: DSH's Probe-3/Probe-4 evidence shows `deferLoading` survives schema projection and that definition-owned content transforms apply at result creation only. A tool block that never changes and a history that is never rewritten are the two levers a provider prompt cache actually rewards, and the ratio/switch counters turn that from a claim into a number a live A/B can check.
- **Trade-off**: `stable` sends the whole role matrix up front, so a reviewer or implementer carries a few schemas it only needs later (payload bench still inside budget: Lead 11,356 / 11,800 bytes). `defer` is opt-in until a live DSH run confirms deferred declarations become callable on demand — Probe-3 is host-side only; a live session was not exercised. History compaction relies on the Host's `finalizeContent(exec, result)` contract being synchronous and total; a shape it cannot read yields `undefined` and the full result. No `state.json` shape changed; `toolSurfaceStrategy: 'dynamic'` plus `compactToolHistory: false` restore the pre-PR-5 behavior exactly.


## ADR-016: No-Op Wakeup Suppression and Opt-In Terminal Turns (v2.6 PR-6)

- **Decision**: Stop paying for turns that cannot change anything:
  1. **`suppressNoOpWakeups`** (default `true`): when a review approves an item and `actionableWorkFor()` finds nothing else for its owner — no unlocked owned item in `pending`/`running`/`changes_requested`, no pending review — the approval is recorded on the board and in the event log only; no `sendMessage` wake is sent. The tool result reports the owner under `wake_suppressed`. When the owner *does* have follow-up work, the approval message is also skipped: the orchestrator's existing coalesced dispatch (`enqueueDispatch` digest, one message per member per pass) is the single wake. With `autoOrchestrate: false` there is no dispatch to defer to, so the approval line is still sent.
  2. **`autoConcludeTerminalTools`** (default `false`): after a successful `team_flow_report` or `team_flow_review_submit`, if `actionableWorkFor()` is empty, the tool calls `exec.concludeTurn?.()` so the Host can end the caller's turn instead of the model writing a "reported, waiting" summary. Failure paths throw before that point, and an older Host without the method keeps the previous behavior.
  3. **`actionable.js`**: one read-only query (`actionableWorkFor`) shared by both behaviors. A dependency counts as satisfied only when it is approved or carries an explicit `overrideReason`; a partial or missing state yields "nothing actionable", never a fabricated wake.
- **Rationale**: Probe-5 confirms `exec.concludeTurn()` host-side (contract + pipeline mark a successful result `concludesTurn: true`) while `agent.inject()` does not exist in `dsh-agent-team` 0.2.2-rc.5, so the planned `silentInfoNotices` switch was **not shipped** (it would toggle nothing). Suppressing the deterministic no-op wake needs no Host API and is zero-risk; terminal turns stay opt-in until a live DSH run shows the loop really skips the extra round.
- **Trade-off**: a worker that finishes its last item no longer receives an explicit "approved" message; it learns the outcome from the board/status on its next turn. `suppressNoOpWakeups: false` restores the previous behavior exactly. `autoConcludeTerminalTools: true` suppresses the model's post-tool summary, so anything it would have said must come from the tool result (the report/review result already carries the board phase and next actions). No `state.json` shape changed.

## ADR-017: Worker Context Digest, Structured Failure Diagnostics and Orphan Worktree GC (v2.6 PR-7)

- **Decision**: Cut the two remaining sources of wasted turns — discovery at spawn and noise in failure output — and keep the workspace clean:
  1. **`briefContextDigest`** (default `true`): the worker brief gains a `# Workspace quick map (read-only, generated at dispatch)` section rendered by `lib/workspace-map.js`. It lists at most 12 code files under the item's `writeScopes` (two levels deep, dot/vendor/build directories skipped), the discovered test command (devkit `runtime.testRunner`, else `package.json` `scripts.test`) and up to three devkit module names, all within 700 characters. Generation is read-only, cached for 5 seconds per cwd+scopes, and fails open to no section. Both spawn paths (plan-and-gate waves and the orchestrator's lazy spawn) compute it before `renderWorkerBrief`.
  2. **`structuredFailureDiagnostics`** (default `true`): `lib/verify-diagnostics.js` extracts failure signal lines (`not ok`, `FAIL`, `✕`/`×`, `●`, `--- FAIL:`, `FAILED`, pytest `E` lines, `panic:`, `AssertionError`/`TypeError`/..., stack frames, `file:line`, `error TS`, conflict markers, `CONFLICT`) with ±2 context lines and a short tail, under the same character budget as the old blind tail. It is used for failed `gitVerify` commands, host-verify failure messages, integration-verify summaries and `git merge` failures; merge conflicts also list the conflicted files in the orchestrator's wake message (`worktreeConflictMessage`).
  3. **`orphanWorktreeGc`** (default `true`): `lib/worktree-gc.js` runs `git worktree prune` (drops registrations whose directory is gone) and deletes `*.tmp` files under `.agentteam` older than one hour (an interrupted atomic write is never resumed). It runs on `team_flow_plan { replace: true }` and after auto-finalize cleanup. Worktree directories themselves are never removed here.
- **Rationale**: a fresh worker's first 2–4 turns are spent locating files and the test command even though the planner already knows the write scopes; and a 20 KB test log's last 2 KB is usually the runner's verdict, not the assertion that explains it. Both are replaced with bounded, already-generated information. The GC removes only artifacts that are provably stale (missing directory, age > 1 h), so an in-flight run cannot be disturbed.
- **Trade-off**: the map can be stale within 5 seconds of a file creation and omits files deeper than two levels — it is a hint, not an index. Diagnostics keep at most 14 signal groups; a failure whose only signal is a non-standard format falls back to the bounded tail. The GC requires the project to be a git repository (otherwise the prune step is skipped) and never touches user worktrees. `briefContextDigest: false`, `structuredFailureDiagnostics: false` and `orphanWorktreeGc: false` restore the previous behavior exactly; no `state.json` shape changed.

## ADR-018: Worktree-Aware Git Graph and Compact Switcher (v2.6 PR-8)

- **Decision**: Make the git-graph plugin aware of parallel Agent worktrees without paying for that awareness in ordinary repositories:
  1. **Zero-cost probe**: `getGitSnapshot` stats `<commonDir>/worktrees` (an `fs.stat`, no subprocess) and only runs `git worktree list --porcelain` when the registry exists. The registry directory is also added to the fingerprint and the worktree state to the snapshot ETag, so adding/removing a worktree invalidates the cached snapshot even when no ref moved. `worktrees: []` is present on every snapshot (including non-repositories), so existing consumers are unaffected.
  2. **Bounded enrichment**: up to six non-bare, non-prunable worktrees get a dirty probe (`git status --porcelain` in that worktree) and `↑ahead/↓behind` against the main checkout's current branch (`git rev-list --left-right --count`), in parallel. Entries beyond the cap stay list-only; a worktree whose probe fails keeps `dirty: null` rather than a guessed value.
  3. **Badges**: `agentteam-wt/<runId>/<itemId>` maps to `{ kind: 'worker', run, item }` and `agentteam/<runId>` to `{ kind: 'run', run }`; every other branch gets `agentTeam: null`.
  4. **Client**: when the snapshot has more than one worktree, the full view shows a compact switcher bar (label, item badge, dirty dot, ahead/behind, locked/prunable flags). Clicking a chip re-fetches with `?cwd=<worktreePath>` (the route already accepted `cwd`), resets the ETag/transition baseline and clears the selected commit. The dock capsule is unchanged.
  5. **`worktreeAwareness`** (default `true`): `false` skips the probe entirely and yields `worktrees: []`.
- **Rationale**: a parallel run's useful context ("which agent is in which tree, how far from main, is it dirty") otherwise requires leaving the graph and running git by hand, while a non-worktree repository must keep the PR-1 subprocess budget (≤4 cold calls). The stat precheck is what keeps both true.
- **Trade-off**: dirty/ahead-behind describe the snapshot build; an unstaged edit in another worktree does not move the `.git` fingerprint, so within a cached reuse window the switcher can lag until the next rebuild (the per-worktree view itself is always live). Enrichment is capped at six worktrees; larger runs stay list-only by design. `worktreeAwareness: false` restores the pre-PR-8 payload exactly, and no `state.json` shape is touched.

## ADR-019: Zero-Exemption Module Budget and Orchestrator Pass Decomposition (v2.6 PR-9A)

- **Decision**: Split the last oversized modules so that every `lib/**/*.js` file is at most **750 lines**, with **no per-file exemptions**, while every former public import surface stays intact:
  1. **`lib/git.js`** (1,220) became a 31-line barrel over `lib/git/{core,repo,pr,worktree}.js`; `core.js` holds the shared helpers (refs, porcelain parsing, remote URLs, failure tails) and the other three keep one domain each. The safety-invariant test now scans all four implementation files for `exec.js` usage, `/bin/sh`, and argv shape rather than only the barrel.
  2. **`lib/orchestrator.js`** (1,108 → 547) keeps the reconcile-pass policy loops and delegates to `lib/orchestrator/`: `notifications.js` (cooldowns, sent-for-revision, stall maps), `stall.js` (graduated nudges + Lead escalation + audit recorder), `dispatch.js` (auto-claim, lazy spawner, per-pass diff cache, coalesced digest flush), `convergence.js` (worktree merges, quality gate, integration gate, report, cleanup) and `scheduler.js` (single-flight reconcile, debounce, adaptive watchdog). Each submodule is constructed with explicit callbacks; no submodule imports the orchestrator, so the DAG stays acyclic.
  3. **`lib/tools/plan-and-gate.js`** (1,170) was split by responsibility into `plan-tools.js` (plan + plan approval), `gate-and-repair-tools.js` (status + gate + repair) and `staff-and-stop-tools.js` (staff + stop); `lib/tools.js` concatenates them in the original registration order. `team_flow_escalate` moved to `escalate-tool.js`.
  4. **Supporting extractions**: `integration-gate.js` + `worktree-git.js` (from `worktree-manager.js`, re-exported there), `contract-stubs.js` (from `devkit.js`, re-exported), `thinking-effort.js` (from `thinking-router.js`, re-exported), `review-merge.js` (post-approval merge shared by report and review-submit).
  5. **Gate**: `bench/check-architecture.mjs` now enforces `DEFAULT_MODULE_BUDGET = 750`, `BARREL_BUDGET = 120` (with `lib/git.js` added to the barrel set) and an **empty** `MODULE_BUDGET_OVERRIDES`.
- **Rationale**: the previous overrides (850 default plus 6 exceptions up to 1,230) let one file hold several unrelated concerns, so a change to stall handling reviewed alongside convergence and dispatch in a single 1,100-line file, and every future edit risked unrelated regressions. One budget with zero exceptions removes the negotiation and keeps the split honest; re-exporting from the old paths keeps all callers and tests unchanged.
- **Trade-off**: an orchestrator pass now reads through several files instead of one, and helper objects are threaded explicitly (`sendNotice`, `getStateRev`, `getRunSettings`) rather than captured from a single closure — slightly more wiring at construction, but each module is independently testable and the constructor makes the data flow visible. No config key, runtime behavior or `state.json` shape changed; the full agent-team-workflow suite (428 tests) passes unchanged, and `rg`-ing a public function still finds its barrel. `lib/orchestrator.js` remains the largest single file at 547 lines (the two wake loops stay with the pass policy); a future split must stay under the same 750-line gate.

## ADR-020: Provision Root Probe Reuse (v2.5 follow-up)

- **Decision**: `provisionWorktrees` resolves the repository root once with `gitRepoContext` instead of a full `gitStatus`, and passes that root to every `gitWorktreeAdd` (new optional `root` input) so each add no longer runs its own `rev-parse --show-toplevel`.
- **Rationale**: The runtime bench counted 12 git subprocesses for four worktrees: three status probes (`root`, porcelain summary, remote) plus a root probe inside each add, plus the run-head read. Provisioning never reads the porcelain counts or remote, so the extra probes were pure overhead; the count drops to 6 with identical worktree and state-write behavior.
- **Trade-off**: A caller-provided root is trusted (same contract as `gitMerge`); callers that do not pass `root` keep the internal probe. `gitRepoContext` still reports an unborn HEAD as an empty branch, so provisioning a fresh `git init` repository behaves as before.
