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

## ADR-021: Config Sync and the v2.6 Live A/B Harness (v2.6 PR-9B)

- **Decision**: Close the v2.5–v2.6 loop with documentation that matches the shipped switches and a zero-dependency A/B summarizer for real DSH runs:
  1. **Config sync**: `packages/agent-team-workflow/cordis.patch.yml` now documents every recommended v2.5–v2.6 switch that was missing (`stateReadCache`, `strictContracts`, the verify-cache family, worktree provisioning/merge/cleanup knobs, `maxActiveWorkers`, `eventDetailMaxChars`, `boardPollMs`, tool-scoping switches, `preReportCheck`, `nitTolerance`, `reviewReuseHostVerify`). `packages/dsh-git-graph/cordis.patch.yml` gains `cacheTtlMs`, `richToolPresentation` and `worktreeAwareness`. The package README table lists the same fields with their defaults.
  2. **`bench/summarize-ab-runs.mjs`**: reads every `.agentteam/teams/*/state.json` under a `--before` and an `--after` directory (workspace roots, `.agentteam/teams`, or one team directory), ignores `.git`, `node_modules` and `worktrees`, and reports median plus min–max per side for total tokens, KV-cache hit ratio, wall-clock duration, first-pass approve rate, stall nudges, rework rounds and verify-cache hit rate. It prints the median delta and whether it moved in the desired direction (✓/✗), supports `--json` and `--out <file>`, and reports `n/a` for any metric a run does not record (never `0`). Unreadable state files are warned and skipped.
  3. **Evidence folder**: `docs/evidence/live-v26/README.md` defines what to collect (3v3 same task/model/members/verify commands), where to put the untouched `.agentteam` snapshots, and how to regenerate `ab-summary.md`. `AGENTS.md` gains the module-map entry and one line distinguishing the live A/B evidence class from the six CI gates.
- **Rationale**: the config files are the deployment contract; a missing switch there means an operator cannot turn an optimization off without reading source. The A/B script exists so ADR-008's "real live run, median/min–max" requirement is executed by a deterministic tool instead of a hand-built table — structural bench numbers (`runtime-baseline.md`) and live-run numbers stay separate evidence classes.
- **Trade-off**: the summarizer trusts `state.json` as written; runs that predate `usage`/`finalizedAt` show `n/a` for those columns, which is deliberate rather than a zero-filled guess. This PR adds no runtime code path, no config key and no `state.json` shape; it is documentation plus a bench tool. The plan text called this record "ADR-010", but ADR numbers had advanced to 019 by this point, so it is recorded after the ADR that landed first, as ADR-021.

## ADR-022: Batched Stall Audit Writes (v2.5 follow-up)

- **Decision**: `createStallEventRecorder` buffers the `member/stall-nudge` and `member/stall-escalated` events of one reconcile pass and writes them in a single `mutateState` via `flush()`. `runReconcilePass` calls `flush()` after the worker/reviewer wake loops and before coalesced dispatch, so every nudge recorded in the pass lands before any later return path.
- **Rationale**: the runtime bench counted eight state mutations for eight stalled items in one pass. Each event is small and the writes were sequential, so the pass paid eight serialize/rename cycles for one logical audit event set. Event content, order and timestamps are unchanged; only the write boundary moved.
- **Trade-off**: the sent-for-revision map and `stallTracker` revision sync now happen once per pass instead of after every event. If the process dies between sending a nudge and the pass-end flush, that audit event is lost — the recorder was already best-effort and never threw. No config key or `state.json` shape changed; a pass with no stalls still performs zero audit writes.

## ADR-023: Agent Team Identity Moves to the Subagent Runtime (v3.0)

- **Decision**: Port every Team identity, roster, messaging and staffing call onto the standard subagent runtime through one adapter module, `lib/roster.js`:
  1. **Why**: DSH ≥ 0.2.1-rc.2 (`@deepseek-ai/dsh-agent-team` 0.2.2-rc.5) removed `TeamMembership`, `spawn_teammate`, the Team-scoped `send_message`/`list_agents`/`interrupt_agent`, and the matching `ctx.agentTeams` methods (`tryMembership`, `membership`, `listMembers`, `sendMessage`, `spawnTeammate`, `interrupt`). On the installed DSH 2.0.24-next the plugin failed to activate with `ctx.agentTeams.tryMembership is not a function`, so no live run — including the pending 3v3 A/B — could start.
  2. **The port**: `createRoster({ ctx })` keeps the old member shapes (`{ id, name, role, root }`, roster rows `{ id, name, role, status, context }`) but resolves them from `ctx.subagents.rootOf` (root), `namesOf` (leaf name; `lead` for the root), `listDescendants(root.session.id)` (roster rows, `activity` → `running`/`inactive`), `sendMessage(sender, targetSessionId, content, { signal })` (name → Session id first), `startActivation({ provider, label, name, prompt, parent, signal, delivery: 'parent' })` (spawn) and `interrupt(targetSessionId, { kind: 'ancestor', agent })`. A member name must match the runtime catalog rule (`^[a-z][a-z0-9-]{0,31}$`, never `lead`), which also tightens `assertMemberName`.
  3. **Single-stack, not dual-stack**: the plugin injects `subagents` and has no fallback to the removed API, because no runtime that offers the old methods can be tested any more; `package.json`/`VERSION` go to **2.0.0** and the README states the minimum DSH version. Team-task calls (`createTask`, `getTask`, `listTasks`, `updateTask`) stay on `ctx.agentTeams`, which still owns Team mode and the shared board.
  4. **Late Team mode**: installation is retried on every `agent/status` transition, not only `agent/created`, because Team mode can be switched on after the Lead's Session exists.
  5. **Roles**: the subagent runtime has no role field, so a member is `lead` (the tree root) or `teammate`. The run board's `roleAssignments[member]` (written by `team_flow_plan` from `entries[].role`) now wins when choosing protocol text and the role tool matrix; `lib/roster.js` also forwards a `role` when a Host wires one into `namesOf`, which is what the desktop doubles use.
  6. **Reusable guard**: `@local/dsh-tool-guard-kit`'s `createTeamSubjectResolver` accepts an `identify(agent)` callback, so the kit no longer reads `ctx.agentTeams.tryMembership` on this runtime (the legacy probe remains the default when no callback is passed).
  7. **Thinking routing**: the same runtime now fixes a step's provider/model/`reasoningEffort` before the `agent/request` waterfall and throws on any proposal that differs (`agent/request proposed reasoning effort "high" after step preparation fixed "adapter default"; use agent.model.select() before step preparation`). `lib/thinking-router.js` therefore records choices with `agent.model.select({ provider, model, reasoningEffort? })`: at `agent/pre-step` (applies from the following step), after every committed board write via the new `store.subscribe`, and once at install. `agent/request` is kept as a read-only telemetry observer, and the pure plan selection moved to `lib/thinking-plan.js` to stay inside the 750-line module budget. An omitted effort means the adapter default, so "inherit" leaves the selection untouched and "no reasoning metadata" records the route without an effort. `roles.<role>.maxTokens` remains parsed for state compatibility but has no live effect on this runtime: the Host has no replacement for per-request output caps (the deprecated waterfall is the only path, and the runtime documents no replacement).
- **Rationale**: the workflow state machine, protocol text, gates, board and `state.json` shape are unchanged; only the door to the Host moved. One adapter keeps every later upstream change (naming, delivery, capacity) in one file instead of 39 call sites, and the contract is pinned by `test/roster.test.mjs` against a faithful fake of the new API rather than the legacy doubles the rest of the suite still uses.
- **Trade-off**: the plugin no longer loads on DSH builds that predate 0.2.1-rc.2 — an explicit breaking change recorded as 2.0.0. `listMembers` became asynchronous because the roster comes from the Session catalog, so the few synchronous roster checks (`isLiveMember`, lazy spawn) were hoisted or awaited. Waking an inactive member is now a cold resume of its Session and can be refused with `subagent/delivery-unavailable` at capacity; that surfaces as the same fail-soft warning as before. No config key and no `state.json` field changed.

## ADR-024: External Review Checkpoint (`externalReviewGate`)

- **Decision**: Add an opt-in, reversible external review checkpoint mechanism gated by `externalReviewGate: 'off' | 'wave' | 'pre_finalize'` (default `'off'`) for cross-model or headless orchestration:
  1. **State machine (`lib/workflow/external-review.js`)**: Computes topological wave boundaries from `blockedBy` and deterministic checkpoint keys (`scope:wave|item:status:approvedAt:reportSeq:mergeSha`). `wave` pauses after each completed wave before downstream provisioning/dispatch and again before finalization; `pre_finalize` pauses once after all items approve and merge, right before `autoFinalize`.
  2. **Orchestrator & gate integration**: `runReconcilePass` pauses wave-boundary progression and notifies Lead with `[EXTERNAL_REVIEW_PAUSED]`; `runConvergencePhase` pauses pre-finalize after approved worktree merges; `evaluateGates` blocks finalization while a checkpoint is awaiting approval.
  3. **Dual-channel decision write-back**: Lead can record decisions via `team_flow_gate { external_review: { action: 'approve' | 'reject', ... } }` (kept compact to preserve `tools.lead` payload budgets), and an external orchestrator can also invoke the zero-dependency CLI `bin/external-review.mjs <status|approve|reject>` for atomic `state.json` updates without spending an LLM turn. Rejections reopen target items to `changes_requested` with structured external review records.
- **Rationale**: Enables heterogeneous multi-model collaboration (e.g. an external architect/reviewer inspecting real diffs and tests between waves or before finalization) while preserving zero impact when `externalReviewGate: 'off'` and staying within all architecture and payload budgets.
- **Trade-off**: Adds one optional additive field `state.externalReview` (default `null`, omitted from `status.brief` when inactive for 0-byte overhead in `'off'` mode). Direct CLI writes increment `state.rev` atomically via temp-file rename and are designed to run while the headless session is paused at the checkpoint. In `wave` mode, `team_flow_plan` automatically enables lazy staffing for Wave 1+ workers, `team_flow_report` blocks downstream wave items while an earlier wave is awaiting approval, and external review records (`external: true`) do not consume the internal `maxReviewRounds` rework budget.

## ADR-026: Member Token Ledger and A/B Coverage Check (P0 measurement fix)

- **Decision**: Token usage is no longer read only at gate/finalize from members that are still live.
  1. `lib/telemetry.js` adds `createUsageLedger()`: an in-memory, per-team, per-run record of each member's latest cumulative token-meter sample (field-wise maximum, since Host counters are cumulative per session). `index.js` samples a Team member on every `agent/status` transition and on `agent/disposed`, which fires before the session detaches.
  2. `computeUsage` merges three sources by field-wise maximum: live projection reads, ledger entries, and the previously persisted `state.usage.members` (covers a plugin reload mid-run). The gate tool, the autonomous finalize path, the live budget breaker and the thinking router's budget sample all pass the ledger.
  3. When the run has items, `state.usage.coverage = { expected, recorded, missing, fromLedger, complete }` records whether the Lead and every item owner/reviewer were captured.
  4. `bench/summarize-ab-runs.mjs` refuses to compare token totals and cache ratio of a run whose coverage is incomplete (shows `n/a`, warns on stderr). States without any per-member record keep the old behavior (coverage unknown). It also reports Lead tokens, Lead/all model calls (from `usage.routing`), Σ implement and Σ review time rebuilt per item from the event log, and Lead actions after `run/finalized`.
- **Rationale**: the v2.6 live A/B reported −33% total tokens, but re-checking the archived states showed no run captured every member and the after arm dropped more members than the before arm. The only fully captured row, the Lead's, rose +84.9%. A summarizer that silently sums partial captures produces confident wrong conclusions; it now fails loudly instead.
- **Trade-off**: the ledger is in memory; members that finished before a plugin reload are recovered only if an earlier capture persisted them. A member resumed in a new session restarts its counters, so the field-wise maximum can under-count that member; coverage still reports it as present. `state.usage` gains one optional additive field (`coverage`); older states remain readable and no config key changed. ADR-025 is reserved by the unmerged dual-system review branch, so this record is ADR-026.

## ADR-027: One Member-Role Resolver for Policy, Tools and Thinking (P1)

- **Decision**: Add the leaf module `lib/member-role.js` with `resolveMemberRole(membership, state, { fallback })`: Lead → `roleAssignments[name]` → the role of the member's owned items (one distinct role, else `implementer`) → `reviewer` when the member is listed as a reviewer, pending reviewer or open review-request target → a specific runtime role → `fallback` (`teammate`). `index.js` uses it for the prompt policy and the tool matrix; `lib/thinking-plan.js` uses it (fallback `implementer`) after the active-item and pending-review checks. The role chosen at install is stored with the installed entry and reused by tool refreshes, so a duty picked up later (e.g. `take_review`) only adds tools and never switches the base matrix.
- **Rationale**: since ADR-023 the subagent runtime reports every non-root member as `teammate`. With no `workers[].role` in the plan (the common case, and the v2.6 A/B fixture), the policy fell back to `buildPolicy('teammate')` — the generic Lead-oriented protocol — so workers never received the Worker protocol ("do not call team_flow_status, edit directly") and reviewers never received the Reviewer protocol. Thinking routing used a different fallback chain, so the same reviewer was routed as `teammate` whenever it had no pending review (visible as `role: "teammate"` for the reviewer in `after-1`/`after-3` routing snapshots).
- **Trade-off**: the policy text is still fixed at install. A member spawned before `team_flow_plan` (state not yet on the board) keeps the generic protocol; the documented flow spawns members after planning. No config key and no `state.json` field changed; roles configured under `roles` are looked up by the resolved name exactly as before.

## ADR-028: Lead Quiescence (`leadQuiescence`, P2)

- **Decision**: Add the reversible switch `leadQuiescence` (default `true`, effective only while `autoOrchestrate` is on; helper `isLeadQuiescent` in `lib/workflow/constants.js`). When it is on:
  1. **Steering text**: the Lead's `next_actions` no longer say "wait_agent, then re-read team_flow_status" or "ensure these owners are spawned"; they say to end the turn because the orchestrator messages the Lead only for escalations, arbitration, gate/integration failures, budget alerts and finalization. With `autoFinalize` on, "all approved" no longer asks the Lead to call `team_flow_gate {finalize:true}`. `team_flow_plan` and the Lead policy carry the same instruction.
  2. **No duplicate staffing orders**: when `autoStaff` spawned, woke or deferred every member the plan needs (no `needs_spawn`, no failures, no pool-less open queue), `team_flow_plan` stops telling the Lead to "spawn wave 1 owners now with spawn_teammate" and to "spawn reviewers upfront" (the spawn briefs are still returned in `spawn`/`reviewer_spawn`), and it ends the Lead's turn via `exec.concludeTurn()`.
  3. **Finalization**: a successful `team_flow_gate {finalize:true}` ends the Lead's turn; the autonomous `[TEAM_FINALIZED]` notice says no reply or gate call is needed.
  4. **Immutable finalized run (always on)**: `team_flow_gate` on a finalized run returns the recorded gate and report path without re-evaluating, writing state or appending events.
- **Rationale**: in the v2.6 live A/B the Lead made 20–35 model calls to coordinate three items that the orchestrator already dispatched, woke and finalized, at roughly 28k context tokens per call; it was the only member whose tokens both arms fully captured, and its usage rose +84.9% (ADR-026). Every steering surface told it to poll, and the auto-staffed plan still told it to spawn members that were already running through a tool the subagent runtime removed (ADR-023). `after-3` also shows the Lead calling the gate 40s after `run/finalized`, which re-checked reports against cleaned-up worktrees and appended `gate/failed`.
- **Trade-off**: ending the Lead's turn relies on the Host's `exec.concludeTurn()`; an older Host without it keeps the previous behavior. A quiet Lead depends on the orchestrator's notices for anything unexpected, so `autoOrchestrate: false` disables quiescence automatically and `leadQuiescence: false` restores the polling guidance verbatim. The live call/token saving is not yet measured: it must come from a new capture under ADR-026, not from this record. Adds one config key and one run-settings snapshot key; older `state.json` files without it are treated as on.

## ADR-029: Review Critical Path (P3)

> ADR-025 to ADR-028 are reserved by the dual-system branch and the P0–P2 branches that are not merged yet; this record keeps its number when they land.

- **Decision**: Shorten the report → approval critical path with four reversible switches, all frozen into `runSettings`:
  1. **`reviewReuseHostVerify` now defaults to `true`.** A `standard` reviewer whose item's host snapshot SHA matches the current HEAD and covers every `gitVerifyCommands` entry may reuse it instead of re-running the suite. It must still sample one command or file and cite `hostVerified:<sha>`. The guard conditions in `hostVerifyReuseHint` are unchanged.
  2. **`earlyDownstreamStart` (default `false`).** A dependency also lets a downstream item *start* while it is `in_review` with a passing `report.hostVerified`. This is `dependencyAllowsStart` / `dependenciesAllowStart` / `earlyStartDependencies` in `lib/workflow/constants.js`, used by `actionable.js`, the orchestrator wake loop, and worktree provisioning.
     - A new downstream worktree merges each in-review upstream's branch. It records `git.earlyStartFrom` and leaves `worktreeBaseSha` null, so the approval path always presyncs before the squash merge.
     - A failed upstream merge removes that worktree, and the item falls back to waiting for approval for the rest of the process.
     - `applyReport` still requires approved dependencies (its error tells the worker to end its turn). The orchestrator wakes the worker once with an `Early start:` note, does not re-wake it on unrelated revisions, and sends one `[DEPENDENCY_APPROVED]` notice when every dependency is approved.
  3. **`autoApproveLowRisk` (default `false`).** `lowRiskAutoApproval` in `applyReport` approves a *first* report (never after a submitted review) when all of these hold: `classifyDiffRisk` auto-detects `light` depth, there are no high-risk files, at least one file is reported, and every host-verify command passed. Explicit `light` depth from presets or items does not qualify.
     - The approval is recorded as `approvedBy: 'host:low-risk'`, `report.autoApproved`, and an `item/auto-approved` event.
     - `evaluateGates` drops the outstanding-reviewer failure for that report and adds a warning instead.
  4. **`reviewerFanout` (default `1`, range 1–4).** `team_flow_plan` calls `fanOutReviewers`, which spreads one reviewer's same-wave items across `<reviewer>-2…N`. It copies the role assignment, never takes over an existing member name, and keeps later-wave items with the original reviewer. Lazy staffing spawns the extra reviewer only when its review opens.
- **Rationale**: in the v2.6 live A/B (`docs/evidence/live-v26/after/*`), reports landed at about 35 s. Approvals followed at about 95 s, because one reviewer re-ran the full suite on two `standard` items in sequence. `docs-api` could not start until both upstream items were approved. Each switch removes one of those waits. Only (1) is on by default, because it keeps an independent reviewer and the evidence bar. (2)–(4) trade rework risk, review independence or extra member tokens for wall-clock time, so the operator opts in.
- **Trade-off**:
  - Early start can waste downstream work when an upstream is sent back. Presync then merges the reworked upstream, and conflicts surface through the existing worktree-conflict path.
  - Auto-approval removes the second pair of eyes on trivial/docs items; in one A/B run a reviewer bounced such an item once.
  - Fan-out adds one reviewer Session.
  - The only new `state.json` fields are optional and additive: `git.earlyStartFrom` and `report.autoApproved`. Old records read unchanged.
  - Live wall-clock and token effects are **not measured yet**. They need the ADR-026 capture protocol (complete usage coverage, n=5 per arm) and must not be inferred from these structural tests.

## ADR-030: Lead Leaves the Planning Tier Once the Plan Is Committed (P4)

> ADR-025 to ADR-029 are reserved by unmerged branches (dual-system, P0–P3); this record keeps its number when they land.

- **Decision**: `selectThinkingPlan` routes the Lead at the `high` planning tier only while no run with items exists. Once `team_flow_plan` commits items, the Lead moves to `low`, recorded as stage `coordinate` with reason `lead-coordinate-after-plan`, even though the run phase is still `planned`. The switch is `leadDowngradeAfterPlan` (default `true`, frozen into `runSettings`); setting it to `false` restores the old behavior.
  - Arbitration still raises the Lead to `high`: blocking escalations, escalated items and worktree merge conflicts.
  - An explicit `roles.lead.thinking` still wins.
  - Budget pressure is unchanged.
- **Rationale**: `createRun` leaves the phase at `planned` until the first `team_flow_report`, and the Lead branch treated that whole phase as planning. In the v2.6 live A/B (`docs/evidence/live-v26/*/state.json`, `usage.routing`), the model offers only `low`/`high`. The Lead spent 31/65 (before) and 33/83 (after) routed calls at `high`, much of it staffing and waiting after the plan was already written.
  - The router re-selects after every board commit (`store.subscribe`), so the plan commit itself triggers the downgrade before the next step.
- **Trade-off**: plan-approval decisions taken in the `planned` phase (`team_flow_plan_approval`) now run at `low`, the same tier the Lead already used for every decision once the run is executing. A `replace: true` re-plan that starts while an earlier run exists also runs at the coordination tier. No `state.json` shape changed. The live token effect is **not measured**: it needs the ADR-026 capture protocol and must not be inferred from the routing counts above.

## ADR-031: Single-Worker Fast Path (`preset: "fast-path"`, P5)

> ADR-025 to ADR-030 are reserved by unmerged branches (dual-system, P0–P4); this record keeps its number when they land.

- **Decision**: Add an opt-in fast path for small objectives, turned on by the run setting `fastPath` (default `false`, frozen into `runSettings`) or the new preset `fast-path`.
  - **Preset settings**: `fastPath: true`, `maxReviewRounds: 1`, `defaultReviewDepth: 'light'`, low thinking bias, no strict rubric. Item defaults are `normal` complexity and `light` review. Workers get the preset tool pruning that `fast-fix` already uses.
  - **Plan rewrite**: on a fast-path run, `team_flow_plan` gives every item to one worker and sets `reviewers: []` and `needsReview: false`. The worker is the first `workers[]` entry, otherwise the first item owner, otherwise `worker`. Dependencies and write scopes are kept. A `fast path: …` warning records the rewrite.
  - **Host verify is required**: the plan is refused unless `gitVerifyCommands` is non-empty and `hostVerifyOnReport` is on.
  - **Approval**: `applyReport` approves a fast-path report as `approvedBy: 'host:fast-path'` only when `report.hostVerified.ok` is true. Otherwise it throws `WORKFLOW_FAST_PATH_UNVERIFIED` before any mutation, and a `deviation` cannot stand in for verification. The Lead can still accept the risk with a gate override.
  - **Unchanged**: outside the fast path, an item with `needs_review: false` keeps self-approval.
- **Rationale**: in the v2.6 live A/B before arm (complete usage coverage), each extra member cost about as much as the Lead itself: worker about 0.39–0.52 M tokens, reviewer about 0.22–0.33 M, Lead about 0.37–0.58 M. On a three-item fixture, that fixed team cost dominates. A single worker keeps one warm context across the items. The host verify, which already runs on every report, becomes the approval gate, so the run keeps its report, worktree, merge and finalize gates.
- **Trade-off**:
  - The fast path gives up independent peer review. Correctness rests on the configured verification commands, so it suits small, well-tested tasks and is never on by default.
  - Items run sequentially for one worker, so wall-clock parallelism is lost in exchange for fewer Sessions.
  - No `state.json` shape changed: `approvedBy` gains the value `host:fast-path`, and `state.preset` may be `fast-path`.
  - The live token and time effects are **not measured**. They need the ADR-026 capture protocol, with a fast-path arm next to the team and solo arms.

## ADR-032: Board Efficiency View Data (`boardEfficiency`, docs/44 B1)

- **Context**: the board showed totals and averages (tokens at gate time, average implement/review time) but could not answer "where did the wall-clock go?", "is the Lead still busy?" or "did the P2–P5 optimizations fire?". Archived approved items also dropped their review timestamps, so finished work could not be measured at all.
- **Decision**: add `lib/dashboard/efficiency.js`, a pure and total `buildEfficiency(state, { now, routing, ledger, enabled })`, and attach its result to `snapshot.run.efficiency`.
  - **Phases**: per item, *wait* (creation → dependencies allow start), *implement* (ready → first report), *review* (each report round, first request → last verdict; the approving round runs to `approvedAt`), *rework* (change request → next report). An `earlyStartFrom` dependency releases at its first report instead of its approval.
  - **Critical path**: from the item that ended last, walk back through the dependency that gated each start. The run split is `plan` (run start → first critical item created) + the critical items' phases + `finalize` (last approval → finalized/now). The six phases add up to the wall-clock; the largest is the `bottleneck`.
  - **Members**: busy time per member (implement + rework for owners, review spans for reviewers), idle = wall − busy, model calls from the live routing snapshot, tokens = max(gate capture, live ledger).
  - **Optimization counters**: low-risk auto-approvals, fast-path approvals, early-started items, verify cache hits and host verify runs (event counts are lower bounds once the 200-event cap is hit, flagged by `eventsTruncated`).
  - **Live tokens**: the dashboard route now receives the P0 usage ledger; ledger samples are part of the ETag signature, so a new sample is not hidden by a revision-only 304.
  - **Archive**: the archived review stub keeps `requestedAt` / `submittedAt` (two strings per review).
  - **Switch**: plugin-level `boardEfficiency` (default `true`, like `routeCaching`; not frozen into run settings). `false` returns `efficiency: null` and skips the ledger read.
- **Rationale**: every number derives from timestamps the engine already writes, so no new state writes or events are needed on the hot path. The block is read-only and cannot change workflow behaviour, which is why it ships enabled.
- **Trade-off / limits**:
  - Busy time is an upper bound: a review span includes the reviewer's queue time, and implement time includes dispatch latency before the worker's first turn. The board has no "worker started" timestamp.
  - Lead wake counts are not recorded on the board; Lead model calls (routing) are the proxy.
  - `state.json` shape is unchanged except the two archived review timestamps; old states simply measure archived reviews as 0.
- **Evidence (structural, ADR-008)**: `measure-runtime.mjs` adds a 50-item / 10-wave / 5,000-event board: snapshot 100,500 B (budget 125,000), efficiency block 10,931 B (budget 14,000), critical path 10 items; snapshot build ≈ 2.5–4 ms and efficiency ≈ 0.7–1.1 ms (informational). These are not live-run numbers.

## ADR-033: Custom Workflow Templates Compiled into Plan Items (`customWorkflows`, docs/44 W1–W2)

- **Context**: the plan (docs/44, confirmed 2026-12-03) asks for user-defined collaboration flows (for example design → implement → test → review) while the Lead keeps planning on its own by default. Every item used to follow one fixed implement → review path, and the five presets were hard-coded.
- **Decision**: a template is a named list of stages; `team_flow_plan { workflow: "<name>" }` expands every planned item into one engine item per stage. Nothing downstream changes: the orchestrator, worktrees, reviews, gate and board see ordinary items.
  - **Schema** (`lib/workflow/template.js`, pure): `stages[]` with `id`, `title`, `role`, `owner`, `gate`, `reviewers`, `depends_on` (default: previous stage), `read_only`, `review_depth`, `complexity`, `instructions`, `definition_of_done`; optional `settings` limited to `maxReviewRounds`, `defaultReviewDepth`, `thinkingDefaultBias`, `strictReviewRubric`, `parallelReviews`. At most 8 stages; cycles, unknown dependencies, repeated ids, bad gates and non-overridable settings are rejected with every reason listed.
  - **Expansion**: ids `<item>.<stage>`; stages chain by `depends_on`; an item's entry stages wait for the terminal stages of each item it was blocked by. Implementer stages keep the item's owner (and open assignment); other roles are owned by a member of the same name unless `owner` is set. Read-only stages get no write scope (their "no write scope" warning is suppressed). Each stage item carries `workflowStage` (workflow, stage, title, gate, parent, instructions), which the worker brief renders.
  - **Gates**: `peer-review` → reviewers from the stage or the item; `human` → reviewer `lead` (the user confirms through the Lead); `host-verify` → `needsReview: false` + `requireHostVerify: true`, and `applyReport` refuses a report without a passing host verify (`WORKFLOW_STAGE_UNVERIFIED`, before any mutation) and approves as `host:verify`; `none` → self-approval.
  - **Sources** (`lib/workflow-library.js`): the project file `<artifactsDir>/workflows/<name>.json` wins over the config entry `workflows.<name>`. The name is validated as lower-kebab-case before a path is built; files over 32 KB or invalid JSON are refused.
  - **Freezing**: the normalized template is stored on `state.workflow` (`name`, `source`, `path`, `template`); later edits do not affect a running run.
  - **Switch**: plugin-level `customWorkflows` (default `false`); while off, `workflow` is refused. It cannot be combined with `preset` or the fast path. The Lead policy gains one line ("only when the user names a template") only when the switch is on, so the default prompt is unchanged.
- **Rationale**: compiling to existing primitives keeps `state.json` compatible (new optional fields only: `state.workflow`, `item.workflowStage`, `item.requireHostVerify`) and confines the risk to one pure, unit-tested function.
- **Trade-off / limits**:
  - No conditional branches; a failed stage goes back through change requests / rework.
  - Templates cannot carry hooks or verify commands: those execute shell commands and stay in the plugin config only (also the rule for the W4 editor).
  - The five presets were **not** converted into templates in this step (deviation from docs/44 §3 W1): presets keep working through `preset`, and W3 will list them next to templates. Converting them would change preset behaviour for no user-visible gain yet.
  - Expansion multiplies items (3 items × 3 stages = 9); `maxItems` and the 8-member cap still apply and are reported by plan validation.
  - The `team_flow_plan` schema grew by one `workflow` string (1,587 B, budget 1,600).

## ADR-034: Board Efficiency View (docs/44 B2)

- **Context**: ADR-032 (B1) puts `snapshot.run.efficiency` on every board snapshot, but nothing rendered it. The v2.6 live A/B showed the Lead dominating token spend and each review costing about 50–60 s; the board needs to show at a glance where a run's wall-clock goes and whether the P2–P5 optimizations fired.
- **Decision**: add an always-present "Efficiency" panel to `client.js`, placed right after the collaboration row. Front end only; `lib/` is untouched.
  - **Bottleneck line + phase split**: one sentence for `bottleneck` ("Implement takes 57%, the biggest bottleneck") and one proportional bar for the six `phases`, with a legend showing each phase's duration and share of `wallMs`.
  - **Member timeline (Gantt)**: one row per owner; items whose bars overlap stack into lanes. A bar spans `readyOffsetMs → endOffsetMs` (`null` = running, drawn to `wallMs` with a dashed right edge). Inside a bar, implement / review / rework are laid out by duration, not in their real order (B1 gives durations, not intervals; the legend says so). Wait is a striped band before the bar, behind other bars. `critical: true` items get an outline; `gatedBy` goes in the tooltip. Items are capped at `MAX_ITEMS` (64).
  - **Member table**: busy, idle, busy share, model calls, tokens, and the Lead's share of model calls. The Lead owns no items, so B1 cannot measure its busy time; its busy/idle/share cells show `-` instead of a misleading "idle 100%".
  - **Optimization chips**: only non-zero counters are shown. `eventsTruncated` adds a "counts are lower bounds" note.
  - **Token spend**: `tokens.total` and `tokensPerMinute`. The sparkline is built from samples this page polled (x = `wallMs`, y = `tokens.total`; at most 120; one sample per new efficiency object, so unchanged polls and re-renders add nothing). It is never persisted or back-filled, and the panel says that a reload clears it.
  - **Empty state**: `efficiency: null` (switch off or no run) and pre-B1 snapshots render a short empty message.
- **Rationale**: plain React elements plus one inline SVG keep the zero-dependency, zero-build, single-`require('react')` webview contract. The derived timeline model is cached in a `WeakMap` keyed by the efficiency object, so a 304 or delta poll that keeps the same object reuses the layout. This needs no hook, so the hook-free mount runtime in the contract tests keeps working.
- **Switch**: no new switch. The panel follows ADR-032's `boardEfficiency`: with it off the snapshot carries `efficiency: null` and the panel shows the empty state.
- **Trade-off / limits**:
  - The bar's internal order is a duration composition, not a real sequence.
  - The token curve only covers time the page was open. Between board changes the route answers 304, so no new sample arrives even though tokens may grow.
  - Data B1 does not provide and this PR does not add: per-phase intervals, Lead busy time, Lead wake counts, a server-side token history.
- **Evidence**: `test/client.contract.test.mjs` adds four mount tests that use the real `buildEfficiency` output (empty state, bottleneck / split / critical path / member table / chips, running item + truncated events + no optimizations, page-local token curve). The panel was also checked visually by rendering the real `client.js` to static HTML with mock theme tokens. No performance claim is made.

## ADR-035: Read-only Workflow View (docs/44 W3)

- **Context**: ADR-033 (W1+W2) lets a run be planned through a named template, but the board only showed the expanded `<item>.<stage>` cards. There was no way to see the run's template as a pipeline, which stage each item has reached, or which templates and presets exist. The W4 editor needs this read path before any write path.
- **Decision**:
  - **Run progress in the snapshot** (`lib/dashboard/workflow.js`, `buildRunWorkflow`): when `state.workflow` is present, `run.workflow` carries the frozen template's stages (id, title, role, gate, dependsOn), per-stage status counts, and one row per parent item with its status at every stage (`done`, `current`). Rows are capped at 32 (`truncated`). Without a template it is `null`. The block is derived from the board alone, so the snapshot ETag (`state.rev`) already covers it.
  - **Catalogue** (`lib/workflow-library.js`): `listWorkflowTemplates({ settings, artifactRoot })` validates every project file (`<artifactsDir>/workflows/*.json`, valid names only, 32 per source) and config entry with the same `normalizeWorkflowTemplate` used at plan time. It never throws: invalid entries come back with their errors, and a config entry shadowed by a project file of the same name is reported in `shadowed`. `summarizePresets()` returns copies of the five built-in presets.
  - **Route** (`lib/workflow-route.js`): `GET /api/agent-team-workflow.workflows?session=` inside Connection's Fetch fence, with the snapshot route's session-id pattern, live-session (404) and Team-membership (400) checks. It answers `{ ok, enabled, templates, shadowed, presets }` with `cache-control: no-store` and a content ETag (304 when unchanged). GET only; nothing is written.
  - **Board** (`client.js`): an always-present "Workflow" panel after the efficiency panel. It draws the pipeline with stages placed in dependency columns (parallel stages share a column), gate badges, a done/active outline per stage, and a progress strip per item. "Open workflow library" fetches the catalogue once; Reload refetches. The 1.2 s poll never touches it. Invalid templates list their errors; presets show their knobs as chips.
- **Switch**: none added. `run.workflow` only appears for template runs, which already require `customWorkflows`. The library stays readable with the switch off and says templates cannot be planned with until it is on.
- **Rationale**: one pure fold over existing fields keeps `state.json` unchanged. A separate on-demand route keeps directory reads out of the hot snapshot path. Reusing the plan-time validator means the board shows exactly what `team_flow_plan` would accept.
- **Trade-off / limits**:
  - The catalogue exposes absolute template paths to the board, which already receives the artifacts root in the snapshot.
  - Presets are listed next to templates, not converted into templates (still the ADR-033 deviation).
  - No editing; W4 adds a guarded POST on this route and must still never write hooks or verify commands.
- **Evidence**: `test/workflow-view.test.mjs` (run progress fold, malformed input, row cap, catalogue ordering/invalid/shadowed, preset copies, route method/session/live/membership/304) and four mount tests in `test/client.contract.test.mjs` (empty note without fetching, dependency columns and progress colors, library fetched once and on reload, fetch failure). No performance claim is made.

## ADR-036: Board Workflow Template Editor (`workflowEditor`, docs/44 W4)

- **Context**: ADR-035 (W3) shows templates read-only. docs/44 W4 asks for editing on the board, and D4 sets the boundary: an authenticated route, writes only under `.agentteam/workflows/`, a file-name whitelist, server-side schema validation, a size cap, atomic writes, and no editing of hook or verify commands. This is the first place the board writes files, so it is treated as a security change.
- **Decision**:
  - **Switch**: plugin-level `workflowEditor` (default `false`). While off, POST answers 403 and the catalogue reports `editable: false`.
  - **Who**: only the Team's root session (the Lead's own conversation, `membership.root === agent`). Member boards stay read-only, so a worker cannot rewrite the rules of the run it is in.
  - **Route**: `POST /api/agent-team-workflow.workflows?session=` with `{ action: 'save' | 'delete', name, template?, expectedHash }`. The body is capped at 64 KB. Errors map to 422 (invalid, with every reason), 409 (conflict), 404, and 403 (switch, caller, unsafe path).
  - **Write path** (`lib/workflow-editor.js`, the only board write):
    - The name is checked against the lower-kebab-case whitelist before any path is built, and the target is always `<artifactRoot>/workflows/<name>.json`.
    - The workflows directory must be a real directory and the target a regular file. Symlinks are refused, so a write cannot be redirected.
    - `canonicalTemplateDocument` (pure, `lib/workflow/template.js`) keeps only template keys (`description`, `settings`, `stages`) and stage keys, and clips text to the plan-time limits. Unknown keys are reported and refused, so hooks, verify commands and any other field cannot enter. `settings` stays limited to the five overridable knobs by `normalizeWorkflowTemplate`, which validates the document exactly as `team_flow_plan` will.
    - The serialized body is capped at 32 KB and written to a random temporary file in the same directory, then moved into place. Create uses `link` (never overwrites); on file systems without hard links it falls back to an exclusive `wx` create. Update uses `rename`.
    - **Optimistic concurrency**: the catalogue returns each project file's content hash. Create requires the file to be absent; update and delete require the current hash. An edit made in an editor or by git is never overwritten, and an unparseable file can still be replaced or deleted by its hash.
  - **Board** (`client.js`): "New template", "Copy" (any template, including config ones, which become project templates), "Edit" and "Delete" (project only). Delete needs a second click that shows the file path. The editor covers name (new / copy only), description, and per stage id, title, role, gate, review depth, read-only, custom or default dependency, and instructions. Stages move with Up / Down; drag was replaced with the user's approval. Other stage fields in the file (owner, reviewers, definition_of_done, complexity) and `settings` are preserved untouched. Validation is live and mirrors the Host rules, the preview pipeline uses the W3 drawing, and Host errors are listed on failure.
- **Security review** (done in this PR):
  - Path traversal is blocked by the name whitelist; symlink redirection by `lstat` checks; command injection by the field whitelist (template files have no command fields at all).
  - Clobbering is prevented by exclusive create plus hash checks; partial files by temporary file plus rename; oversized input by the 64 KB body and 32 KB file caps.
  - **Residual risks**:
    - (1) The check-then-rename window on update is not locked. A concurrent writer between the hash check and the rename can be overwritten. Only local processes can do that, and they already have file access.
    - (2) "Lead-only" restricts which board can write. It is not a boundary against the user: Connection's Fetch fence authenticates the app's browser principal, and agents have no access to it.
    - (3) Error messages carry absolute paths to the user's own board.
    - (4) Stage `instructions` reach worker prompts. They are written by the user through the Lead's board, the same trust level as typing them to the Lead.
- **Rationale**: one small write module with every rule in one place is easier to review than spreading checks over the route. Reusing the plan-time validator means the board can only save what a run would accept.
- **Trade-off / limits**: renaming a template is "copy + delete". Settings are not editable on the board (preserved as-is). Conditional branches remain out of scope (ADR-033).
- **Evidence**: `test/workflow-editor.test.mjs` (canonical document, atomic create with no leftovers, no-clobber and hash-checked update/delete, unparseable file replacement, name/field/validation refusal without touching disk, symlinked directory and file refused, switch / Lead-only / status mapping / body cap) and five mount tests in `test/client.contract.test.mjs` (read-only note, per-source controls, live validation + reorder + saved body, hash + conflict, two-step delete). No performance claim is made.

## ADR-037: Cross-Run History (`runHistory`, docs/44 B3)

- **Context**: The board only shows the current run. docs/44 B3 asks for a cross-run view: one summary line per ended run in `.agentteam/history.jsonl`, with a cap and automatic rotation, plus a "History" view with a trend, a comparison of any two runs, and a way to bring in P6 measured runs. The risk-table mitigation is "cap it, rotate it, store summaries only".
- **Decision**:
  - **Switch**: plugin-level `runHistory`, default `true` (user decision). It only writes one small file inside the existing artifact directory and never changes how a run behaves. `writeArtifacts: false` also stops recording. When `runHistory` is off, nothing new is written, but existing lines stay readable.
  - **When**: a run "ends" when it finalizes, or when `team_flow_plan { replace: true }` archives it as `aborted`.
    - Finalize: the recorder listens on `store.subscribe` and acts once per run when the committed phase becomes `finalized`.
    - Replace: the replaced state is never committed, so the store gained a second observer channel, `onRunEnded` / `notifyRunEnded`. `plan-tools` calls it right after archiving the old run.
    - Listener and write errors are logged and swallowed, so history can never fail a run.
  - **What** (`lib/run-history.js`, `summarizeRun`, pure):
    - One versioned line (`v: 1`). It holds run id, team, source (`live` / `import` + label), outcome, start / end time, the objective clipped to 120 characters, the workflow and preset names, and wall time.
    - Metrics: the six-phase split and the critical path (reusing B1's `buildEfficiency`), item counts, rework rounds, first-pass approval and stall nudges (reusing `computeReliabilityMetrics`), and the verify-cache hit rate.
    - Tokens: total, cache hit ratio, and the ADR-026 coverage flag. Model calls: Lead and total.
    - Items, events, prompts, settings and transcripts are never copied. A line is refused above 4 KB.
  - **Cap and rotation**: at 200 lines the file is renamed to `history.1.jsonl`, replacing the previous rotation, so the two files never exceed 400 lines (well under 1 MB). Appends are serialized per file within the process, and a line with an already-recorded `(source, label, runId)` is skipped. A restarted process that sees a finalized run again therefore does not duplicate it.
  - **Route**: `GET /api/agent-team-workflow.history?session=` (`lib/history-route.js`). It uses the same session and member fence as the other routes, is readable by any Team member, and has an ETag from both files' size and mtime. It is read-only: there is no POST, and the board never writes history.
  - **Board** (`client.js`):
    - The "History" panel is collapsed by default. It fetches on open and on Refresh only, never on the 1.2 s poll.
    - Trend: bars for the last 30 runs. The metric switches between wall time, tokens, rework rounds and first-pass approval. Imported runs get their own colour, and a missing value is drawn as a hatched stub.
    - Run list: newest first.
    - Comparison: pick any two runs; the older one is always on the left. Fourteen metrics are compared, each with a delta and a better / worse tone. A side with an incomplete token capture is shown but its token delta is not scored.
  - **P6 import** (user decision: CLI, keeping the board read-only): `bin/import-history.mjs --label <arm> <dir>… [--into <artifactsDir>] [--dry-run]`.
    - It walks state files with `collectStateFiles`, which moved from `bench/summarize-ab-runs.mjs` into `lib/run-history.js` and is re-exported there, so both tools share one walker and the published `bin/` no longer depends on `bench/`.
    - It writes the same summary lines with `source: 'import'`.
    - Re-running is idempotent per label.
- **Rationale**: summary lines are cheap to write and read, and stay well inside the snapshot-free path. Reusing the B1 and reliability calculations means history and the live board can never disagree on what a number means. A CLI import avoids a second board write path and its security review.
- **Trade-off / limits**:
  - Runs that end without either signal are not recorded: the process dies mid-run, or the run is abandoned without replacement.
  - Two processes appending at the same moment are not locked against each other. Each line is a single small `O_APPEND` write, so lines do not interleave; at worst a duplicate can slip through.
  - Imported lines are measured runs. This is not a CI evidence class, and no performance claim is made (ADR-008).
- **Evidence**:
  - `test/run-history.test.mjs` covers the bounded summary with nothing copied, dedup, rotation at the cap with a single rotation kept, malformed-line skipping, the recorder's once-per-run rule and both switches, the read-only route (fence, 304, 405, readable when off), and import dry-run / labels / idempotency / argument errors.
  - `test/tools.integration.test.mjs` checks that `replace:true` hands the aborted run to `onRunEnded`.
  - Three mount tests in `test/client.contract.test.mjs` cover fetch-on-open, trend heights, metric switch, list order, compare direction / tone / incomplete tokens, and the empty / off / failed states.

## ADR-038: Config and Protocol Barrels, Client Bundle Tracking (docs/45 H)

- **Context**: `lib/protocol.js` (745 lines) and `lib/config.js` (729 lines) were within 5 and 21 lines of the 750-line module budget, so the next switch or brief change would fail `check-architecture`. `client.js` (7,328 lines) was outside every gate. The three Lead tool payloads had 131–159 B of headroom.
- **Decision**:
  - **H1** `lib/config.js` becomes a thin barrel over `lib/config/`: `defaults.js` (`DEFAULT_SETTINGS`), `presets.js` (preset names, presets, `applyWorkflowPreset`), `readers.js` (clamps and shape readers), `resolve.js` (`resolveSettings`, `runSettings`). The barrel re-exports exactly the eight previous names; the readers stay internal to the package.
  - **H2** `lib/protocol.js` becomes a thin barrel over `lib/protocol/`: `policy.js`, `briefs.js`, `messages.js` (review notices, status line, stall nudge), `report.js`, `shared.js` (`clipText`, `bullets`). Same public names; the unused `unresolvedFindings` import is dropped.
  - Both barrels join `BARREL_FACADES` (≤ 120 lines). The code moved verbatim; only `export` keywords and import paths changed.
  - **H4** `check-architecture` prints both webview bundles' line and byte counts as `info`. No budget yet: docs/45 P-b sets one after measuring rendering.
  - **H3 (not done, by finding)**: the Lead schemas carry no descriptions already (slimmed in #27); what is left is field names and enums. Gaining ~800 B would mean removing fields or tools, which changes model behaviour. The payload budgets stay as they are and act as a ratchet: a PR that adds a Lead tool parameter raises the matching `tools.lead*` budget in the same change and states why.
- **Rationale**: restoring the module headroom by moving code is behaviour-neutral and keeps every caller and test unchanged; inventing schema cuts to satisfy a number is not.
- **Evidence**: all 560 tests pass unchanged; `check-architecture --check` reports 85 modules, 0 cycles, `lib/config/*` ≤ 252 lines and `lib/protocol/*` ≤ 229 lines; `measure-payloads --check` and `measure-runtime --check` are unchanged.

## ADR-039: P6 Live Run Capture CLI (`bin/p6-capture.mjs`)

- **Context**: The live-p6 protocol requires every real run to be archived into a fixed two-location layout with a hand-written `meta.json`. Manual copying is error-prone, and a fabricated or guessed meta field would contaminate the A/B evidence class (ADR-008).
- **Decision**: Add `bin/p6-capture.mjs` with pure exported `parseCaptureArgs`, `buildMeta` and `buildChecks`, plus `captureRun` for the file operations.
  - It finds the newest `<fixture>/.agentteam/teams/<team>/state.json` through the shared `collectStateFiles` walker, refuses to overwrite either `<evidence>/<arm>/<seq>` or `<evidence>/runs/<label>`, and requires `phase === "finalized"` unless `--failed <reason>` is given.
  - It byte-copies the state into the summarizer input and the run directory, copies the arm overlay, task and optional `report.md`, and writes `meta.json` from the README §4 template plus a `checks` array. Unknown values stay `null`; `commit` comes from this repo's `git rev-parse HEAD`, and `fixtureHead` records the documented `17ee30a` start commit only while it is an ancestor of the fixture HEAD.
  - Checks are advisory: arm c expects `docs-api` auto-approved by `host:low-risk`, `fix-normalize` reviewed by `reviewer-2`, `add-summarize` by `reviewer`, and `docs-api` started before both upstream approvals completed; arms a/b expect the opposite. Coverage is read through `usageCoverage()`, which moved from `bench/summarize-ab-runs.mjs` into `lib/telemetry.js` (re-exported by the summarizer) so the published `bin/` keeps not depending on `bench/` (ADR-037). A failed check warns but still exits 0 so a real sample is never discarded.
  - Auto-approval comes from `item.report.autoApproved`, `item.approvedBy === 'host:low-risk'`, or the `item/auto-approved` event. Reviewer assignment comes from submitted/pending review records, falling back to `item.reviewers`; early start comes from `item.git.earlyStartFrom` or `worktreeCreatedAt`/`git/worktree` versus upstream `approvedAt`. Lead quiescence and host-verify reuse are recorded as `info/*` rows with `ok: null`.
- **Rationale**: One capture path keeps the layout and metadata identical across operators, and deriving every value from state/git/args makes an unknown visibly `null` instead of plausible-looking. Reusing the existing walker, summarizer coverage and child-process runner avoids a second implementation of those contracts.
- **Trade-off / limits**:
  - The switch checks name the fixed P6 fixture items (`docs-api`, `fix-normalize`, `add-summarize`); another task would produce `observed: null` rows, not failures.
  - `provider`/`model` are inferred from `state.usage.routing` only when all recorded members agree; otherwise they stay `null` unless passed explicitly. `thinking` and `dshVersion` have no state field and come only from CLI arguments.
  - `fixtureHead` is `null` when the fixture no longer descends from `17ee30a`; this is intentional because the post-run HEAD is not the start point.
- **Evidence**: `test/p6-capture.test.mjs` covers argument validation, overwrite refusal, the finalized gate and `--failed` archive, the exact layout and meta keys, arm c positive / arm a negative checks, dry-run writing nothing, newest-state selection, and incomplete coverage being archived with a warning.

## ADR-040: Board Webview Render Gate, No Memoization Yet (docs/45 P-b)

- **Context**: `client.js` (7,328 lines) renders the whole board from one function component: `DashboardView` calls the pure `renderBoard(view, data)` on every render, with no `useMemo`, so each poll that delivers a changed snapshot rebuilds every expanded panel. Nothing measured whether that is a problem. docs/45 P-b says: measure first, optimize only if the numbers call for it.
- **Decision**:
  - **P-b1** `bench/client-harness.mjs` mounts the real bundle under Node with a zero-dependency hook stub (`useState` / `useRef` / `useEffect` / `useMemo`), settles it on one snapshot, then calls the component again as React would on the next changed poll, counting `createElement` calls. `measure-runtime` renders the existing 50-item / 5,000-event board in two states: finalized, and live (last two waves running / in review, populated roster).
  - **Result** (structural, Node 22.14 / macOS): 1,805 elements (finalized) and 1,832 (live) per render; the render function takes 1.3–1.6 ms. The flow map (~730), efficiency panel (~480), topology (~250) and events (~160) dominate. This excludes React reconciliation and DOM patching, which the bench cannot see.
  - **P-b2 not done, by measurement**: ~1.5 ms per render against a 1.2 s poll, on a board larger than `maxItems` (32) allows, does not justify per-panel memoization or view-scoped rendering and the state-shape churn they bring.
  - **P-b3** `client.render.elements.50-items-{done,live}` are gated at 2,300 (measured + ~25%, the docs/44 P-a convention); render time stays `info` (ADR-008: counts gate, timings do not). The scenario also requires the flow, topology, efficiency and events panels to be present, so an error card cannot pass as a "cheaper" board.
- **Rationale**: the element count is deterministic and moves with the code: an uncapped list or a panel that renders every event shows up immediately. Raising `EVENTS_LIMIT` from 30 to 5,000 as a mutation check fails the gate (2,655 / 2,682 elements).
- **Trade-off / limits**: real browser cost (reconciliation, layout, SVG paint) is not measured; if users report a sluggish board, profile in the host first. Collapsed panels (workflow library, history, devkit) are not in the scenario: they fetch and render only on open, never on the poll.
- **Ratchet (amended 2026-12-05, docs/46 S2)**: the `client.render.elements.*` budgets (`CLIENT_RENDER_ELEMENTS_BUDGET`, `CLIENT_HISTORY_RENDER_ELEMENTS_BUDGET` in `bench/measure-runtime.mjs`) work like the Lead payload budgets in ADR-038. A PR that adds a board panel or view and pushes a scenario past its budget raises that budget in the same change, to the new measured count + ~25%, and states in its ADR or PR which panel added how many elements. Raising a budget without a new panel, or to silence a regression such as an uncapped list, is not allowed: fix the rendering instead. At the time of this amendment the headroom was 2,052 / 2,300 (`50-items-timeline`) and 2,352 / 2,950 (`history-200-runs-grouped`).
- **Evidence**: `node bench/measure-runtime.mjs --check` (38 measurements, 23 gated); `docs/evidence/runtime-baseline.md` regenerated.

## ADR-041: Efficiency Timeline Recorded on Commit (docs/45 B4, PR-1)

- **Context**: The efficiency view (ADR-032) inferred four things it could not observe. Items never enter `running` (they go pending → in_review on report) and a worker dispatch is a message, not a board change, so implementation start was "when dependencies allowed it". The Lead owns no items, so its busy time showed "-". Lead wakes were proxied by Lead model calls. The token curve lived only in the page and reset on refresh, because the per-member ledger is process memory.
- **Decision**:
  - New `lib/timeline.js` recorder buffers observations in memory: member busy/idle transitions from `agent/status` (and `agent/disposed`), worker dispatches from the orchestrator pass (`wake-worker`, `lazy-spawn-worker`), and the run token total from the usage ledger.
  - `createStore({ decorate })`: `writeState` calls the decorator with the previous and next state before bumping `rev`, and `apply` folds the buffer into that same write. Recording never adds a revision, a reconcile pass or a client poll; a throwing decorator is swallowed.
  - Persisted fields, all absent on older boards: `item.timeline` (`[{ s, at }]`, ≤ 16, first entry kept), `state.timeline.members[name]` (`{ role, busyMs, wakes, busySince }`), `state.timeline.tokens` (`[[offsetSec, total]]`, ≤ 120; when full every other point is dropped and the sampling gap doubles, starting at 10 s).
  - `buildEfficiency` prefers recorded data: implementation starts at the first recorded dispatch (the gap after release counts as wait), items get `segments` (`[phase, startOffsetMs, endOffsetMs]`), members get `activeMs` / `wakes`, the Lead's `busyMs` is its measured activity, and the block gains `recorded`, `leadWakes` and `tokens.series`. Without a timeline every value falls back to the ADR-032 inference.
  - Switch `boardEfficiencyTimeline` (default on, process-level like `boardEfficiency`): off installs no decorator and makes the view ignore recorded fields.
- **Rationale**: a single commit-time hook covers all 40 mutation sites without touching them, and folding into existing writes keeps the board's revision cadence, ETag behaviour and orchestrator wake-ups exactly as before.
- **Trade-off / limits**:
  - The live board lags observations until the next commit; a busy run commits often, and an open busy span is stored as `busySince` so the view counts it up to "now".
  - Observations buffered since the last commit are lost if the process dies; the run itself is unaffected.
  - Activity closed before a run's first commit (the Lead's pre-plan conversation) is dropped; a span still open at that commit counts from `createdAt`.
  - Lead wakes are counted, not attributed to a cause.
  - The webview does not draw the new fields yet; that is PR-2 (B4-d).
- **Evidence** (structural, `measure-runtime --check`, ADR-008): 2,000 recorder commits over the 50-item board keep every item at 16 entries, the token ring at 72 points and the roster at 8 members; the recorded board adds 43,521 B to `state.json`; its snapshot is 112,196 B (existing 125,000 B budget) and its efficiency block 22,515 B, gated at 28,000 B (+25%). `test/efficiency-timeline.test.mjs` and a new orchestrator test cover stamping, bounds, run resets, the store hook and the fallback.

## ADR-042: Efficiency View Draws the Recorded Timeline (docs/45 B4, PR-2)

- **Context**: ADR-041 put real phase segments, measured member activity, Lead wakes and a host token ring into `run.efficiency`, but the webview still laid bar phases out by duration, showed "-" for the Lead and drew the token curve from page-local polls that a reload cleared.
- **Decision** (`client.js` only; the data layer is unchanged):
  - An item with `segments` gets a bar that starts at its first recorded phase. Each segment (`implement`, `review`, `rework`, `escalated`) is placed absolutely at its real offset, so a review → rework → review cycle reads in order. The wait stripe in front of it covers creation → dispatch. Items without segments keep the B2 duration layout.
  - The legend says phases are real (`eff.timelineHintRecorded`) only when every item with phase time has segments. A mixed board keeps the B2 hint.
  - The member table shows the Lead's busy, idle and share columns once its activity is measured (`activeMs` present). A new note shows the Lead wake count (`leadWakes`).
  - With ≥ 2 host samples the token sparkline uses `tokens.series` and explains it (`eff.seriesNote`). Otherwise the page-local history and its notes stay as before (old boards, switch off).
- **Rationale**: drawing what was recorded, and only claiming "real order" when it is, keeps old boards honest while new boards stop showing estimates.
- **Evidence**: two new client contract tests cover dispatch-aligned bars, segment order and offsets, the mixed-board hint, the Lead row, the wake note and the host curve, plus the fully recorded hint. `measure-runtime` adds `client.render.elements.50-items-timeline`: 2,052 elements for the ADR-041 worst-case board under the existing 2,300 budget. The finalized and live rows are unchanged at 1,805 and 1,832.

## ADR-043: Presets Become Built-in Settings-only Templates (docs/45 W5-a, PR-1)

- **Context**: W1 (ADR-033) left the five presets outside the template system: the library listed them separately, `workflow` could not name them, and a user could not start a template from one. A preset and a template differ in kind: a template splits each item into stage items (`A.design`, `A.implement`), while a preset only overrides run settings and the default item complexity / review depth. Rewriting a preset as a one-stage template would rename every item and break `preset`.
- **Decision**:
  - Template format: `stages` may be empty when `settings` or the new `item_defaults` (`complexity`, `review_depth`) is set. Such a settings-only template keeps items unsplit, applies its settings, and fills item defaults only where the Lead wrote no value. `item_defaults` also applies before a stage template expands. A template with none of the three is refused.
  - `lib/config/presets.js` now declares the presets as template documents (`BUILTIN_WORKFLOWS`). `WORKFLOW_PRESETS` is derived from them, with exactly the old shape and values.
  - Lookup order is project > config > built-in, for `loadWorkflowTemplate` and the catalogue. The catalogue lists the built-ins (source `builtin`) after project and config entries, and reports built-ins hidden by a same-name template as `shadowedBuiltin`.
  - `team_flow_plan { workflow: '<built-in>' }` works with `customWorkflows` off. With the switch off, project and config templates stay unreachable. A built-in reached through `workflow` also records `state.preset`, so tool pruning, reports and history behave as with `preset`. A same-name project or config template records no preset.
  - `team_flow_plan { preset }` is unchanged and always means the built-in.
  - `settings.fastPath` is reserved to built-ins. A user template setting it is invalid, and the board editor drops it when copying `fast-path`, saying so.
  - Board: built-ins appear as template cards with setting chips and a "settings only" note instead of a pipeline. The separate preset list is gone. The editor gains run settings and item defaults fields and allows saving with zero stages; built-ins can only be copied.
- **Rationale**: one library, one precedence rule and one editor for every named workflow, without changing item ids, `state.json` shape or the `preset` contract.
- **Trade-off / limits**:
  - A settings-only template saved with this version fails validation on an older plugin ("stages must list at least one stage"). Existing template files are unaffected.
  - The catalogue payload keeps the legacy `presets` array for compatibility, which duplicates five small entries.
  - A settings-only run shows no pipeline in the run's workflow panel, as preset runs did before.
- **Evidence**: tests in `test/workflow-templates.test.mjs` show:
  - every built-in normalizes to its preset's settings and item defaults;
  - `workflow: <built-in>` and `preset: <built-in>` produce the same `state.preset`, settings and items for all five, including with the switch off;
  - precedence and shadowing work, `fastPath` is reserved, and item defaults are applied before expansion.

  Two client contract tests cover copying a built-in (fast path dropped, settings-only save body) and the empty-template refusal. `measure-payloads --check` output is identical to main, since no tool description or policy text changed.

## ADR-044: Run History Grouped by Template (docs/45 W5-b, PR-2)

- **Context**: ADR-037 records one summary line per ended run, and each line already carries `workflow` and `preset`. The history view showed all runs as one list, so a user could not ask "do runs on this template do better than runs without one?".
- **Decision**:
  - Client-only change in `client.js`. The history route, `history.jsonl` format and `state.json` are unchanged.
  - Group key: `workflow` if set, else `preset`, else "auto" (no template). Groups are sorted by run count; at most 12 are shown, the rest are counted as hidden.
  - Group chips filter the trend and the run list. Rows show a template badge.
  - With two or more groups, a table shows each group's run count, finalized share and the median (min–max) of the history metrics. Statistics use finalized runs only; token figures also skip lines marked `complete: false` (ADR-026) and show their sample size.
  - Picking two groups shows a comparison; the first pick is the baseline, deltas are toned better / worse. A caveat line states that these are indicative only: runs differ in task size, and conclusions still need archived live runs (ADR-008).
- **Rationale**: the data is already recorded, so grouping on the client adds the comparison without a format change or a new route.
- **Trade-off / limits**: groups compare different tasks, so a difference is a hint, not evidence. The route's 200-line cap bounds the sample.
- **Evidence**: three client contract tests cover grouping, filtering, medians, the group comparison and the single-group case. `bench/client-harness.mjs` gains extra route bodies and a `click()` helper, and `measure-runtime --check` adds `client.render.elements.history-200-runs-grouped` (200 runs over 14 groups, two groups and two runs picked): 2352 elements, budget 2950 (≈ +25%). The row also fails if the chips, group table, group comparison, run comparison, chart or list are missing.

## ADR-045: Report and Review Tools Split out of `execution-and-review.js` (docs/46 S1)

- **Context**: `lib/tools/execution-and-review.js` had reached 743 of the 750-line module budget. It held three tools: `team_flow_report`, `team_flow_review_submit` and `team_flow_review_respond`. Any change to the report or review flow, including a default change following the P6 live A/B (docs/46 P6-d), would fail `check-architecture --check`.
- **Decision**:
  - `lib/tools/report-tool.js` holds `team_flow_report`; `lib/tools/review-tools.js` holds `team_flow_review_submit` and `team_flow_review_respond`. Both export `buildDomainTools`, like the other tool submodules. Tool bodies moved verbatim.
  - `lib/tools/execution-and-review.js` stays as a 16-line aggregator. It returns the three tools in their original order and still re-exports `runHostVerifyIfEnabled`, which `test/verify-cache.test.mjs` imports from it. `lib/tools.js` is unchanged.
  - The budget stays at 750 lines; it is not raised.
- **Rationale**: splitting along tool boundaries gives the review flow room to change (report-tool 336 lines, review-tools 432) without a behavior change, and follows the earlier `escalate-tool.js` extraction.
- **Trade-off / limits**: `report-tool.js` and `review-tools.js` still share some auto-commit and host-verify glue that was duplicated in the original file; deduplicating it would change code paths and is left out of this pure move.
- **Evidence**: `measure-payloads.mjs` output is byte-identical before and after the split (diffed locally), so tool order, names and schemas are unchanged. `check-architecture --check` reports no cycles, and the existing test suites pass without edits.

## ADR-046: P6 Live A/B Verdict — Arm C Switches Default-On, Conditional (docs/46 P6-c)

- **Context**: P2–P5 (ADR-028～031) added `leadQuiescence`, `reviewReuseHostVerify`, `leadDowngradeAfterPlan` (on by default) and `earlyDownstreamStart`, `autoApproveLowRisk`, `reviewerFanout` (off by default). `docs/evidence/live-p6/README.md` defines three arms on one plugin tree (identical to `53738fb`): A all off, B current defaults, C = B + the three default-off switches (`reviewerFanout: 2`). 15 headless DSH runs (5 per arm, interleaved a/b/c) on the rebuilt fixture `b78b866`, model `mistral/deepseek-v4-1-flash-1017`, thinking `auto` (bias low). `a-1` was interrupted by its launcher (archived with `FAILED.md`) and replaced by `a-1b`.
- **Data** (from `ab-summary-{a-vs-b,a-vs-c,b-vs-c}.md`; median, min–max):
  | Arm | Total tokens | Wall-clock | Lead tokens |
  |---|---:|---:|---:|
  | A | 1,811,639 (1,600,497 – 2,510,500) | 1113s (1049 – 1368) | 561,007 |
  | B | 1,555,319 (1,341,698 – 3,001,133) | 1110s (801 – 1157) | 486,671 |
  | C | 1,061,951 (1,035,563 – 4,070,281) | 721s (425 – 900) | 176,447 |
  Quality: first-pass approve median 100% in all arms; integration gate passed in all 15 runs; no gate override; rework rounds A 1/5 runs, B 0/5, C 2/5.
- **Manual checks** (README §6):
  - `autoApproveLowRisk`: `docs-api` was approved by `host:low-risk` in all five C runs; each merged README documents `average`, `normalizeCounts` and `summarizeCounts` and host verify passed, so the definition of done held.
  - `c-1`: with `lazyStaffing`, `fix-normalize` was assigned to `reviewer-2` before it was spawned. The Lead called `team_flow_repair reset_review` 76 s after the report; `reviewer-2` then arrived and also reviewed, giving duplicate rounds and the 4.07 M-token outlier. Lazy staffing itself worked: in c-2～c-5 `reviewer-2`'s first review came 1–6 min after the report. Root cause is visibility: with `lazyStaffing` on, `report-tool.js` suppresses the "not in the roster" warning and says nothing else, so the Lead sees an absent reviewer.
  - `c-2`: one `request_changes` round on `add-summarize`, an ordinary review finding of the kind A also had once; not attributed to a switch.
  - `b-2`, `b-4`, `c-1`: the Lead picked the built-in `feature` template, which sets `defaultReviewDepth: auto`; every item still resolved to the same depth (standard, standard, light) as the other runs, so they are counted.
  - `a-1b`, `b-3`: the Lead added a fourth trivial item; counted, noted as task-split variance.
- **Decision**:
  - B vs A: **insufficient sample**. Token median −14% but ranges overlap almost fully; wall-clock unchanged. B stays the default; no change.
  - C vs B: **default-on, conditional**. Cost falls clearly (tokens −32%, wall-clock −35%; C's slowest run is within 100 s of B's fastest) and quality is level except the `c-1` incident, which is a `reviewerFanout` + `lazyStaffing` visibility defect rather than a review-quality loss. P6-d turns `earlyDownstreamStart`, `autoApproveLowRisk` and `reviewerFanout: 2` on by default **only after** the report/status output tells the Lead that a missing fanned-out reviewer will be staffed automatically and must not be reset. Old values remain reachable as switches (AGENTS.md §2.4).
- **Trade-off / limits**: five runs per arm on one small task and one model. The three switches were measured together, so the saving is not attributable per switch. `summarize-ab-runs.mjs` counts every `state.json` under its input, finalized or not; A was summarized from a copy of `a/{1b,2,3,4,5}` so the interrupted `a-1` is excluded. These are live-run numbers, not bench numbers (ADR-008), and are not comparable with v2.6 (different fixture).
- **Evidence**: `docs/evidence/live-p6/runs/<label>/` (state, report, meta with switch-effect checks) and the three generated `ab-summary-*.md`.

## ADR-047: Explicit Hint for Reviewers Pending Lazy Staffing (docs/46 P6-d prerequisite)

- **Context**: With `lazyStaffing` on, a reviewer that is assigned but not yet spawned (for example `reviewer-2` added by `reviewerFanout: 2`) is created by the orchestrator's `autoWakeReviewers` pass. The "not in the roster" warning in `team_flow_report`, `team_flow_review_submit` and `team_flow_review_respond` was dropped entirely in that case, and `team_flow_status` still offered `team_flow_repair reset_review` for any pending review. In P6 sample c-1 (ADR-046) the Lead saw no signal, reset a healthy review and caused a duplicate review round; in c-2…c-5 the reviewer joined 1–6 minutes after the author's report. ADR-046 makes this fix the precondition for P6-d turning the Arm C switches on by default.
- **Decision**:
  - `lib/workflow/constants.js` adds `reviewerAutoSpawns(settings)` (true only for `lazyStaffing` with `autoOrchestrate` and `autoWakeReviewers` not off, the same gates the orchestrator uses), `lazyReviewerHint(name)` and `partitionPendingReviewers(items, members, settings)`; all three are exported through the `lib/workflow.js` barrel. They live in `constants.js` because `status-and-gates.js` is near its 650-line budget.
  - The three tool sites push `lazyReviewerHint` into `sync_warnings` when the reviewer will be auto-spawned, and the original spawn instruction otherwise. Lazy staffing with the orchestrator or reviewer wakes off now gets the spawn instruction instead of silence.
  - Lead `next_actions` lists the items whose pending reviewers are absent from the roster, says to wait and not to `reset_review` or reassign, and leaves those items out of the `reset_review` suggestion. This applies only when the caller supplies the roster (`team_flow_status` does).
  - No default changes; turning the P6 C-group switches on is left to P6-d.
- **Trade-off / limits**: The hint cannot tell in advance that a spawn will fail at the 8-member team limit; it names `team_flow_staff` as the fallback. Tool output grows by one sentence only in the lazy-staffing case; prompts and tool schemas are unchanged.
- **Evidence**: `test/orchestrator.test.mjs` covers report `sync_warnings` and Lead `next_actions` with `lazyStaffing` on and off, the `reviewerAutoSpawns` gates, and the mixed fan-out case where one reviewer is live and one is still pending a spawn. The review-tool sites share the same helper and have no tests of their own.

## ADR-048: Arm C Review Switches Default-On (docs/46 P6-d)

- **Context**: ADR-046 found that Arm C (`earlyDownstreamStart`, `autoApproveLowRisk`, `reviewerFanout: 2` on top of the defaults) cut median tokens by 32% and wall-clock by 35% versus Arm B at equal quality. It made default-on conditional on fixing the c-1 lazy-staffing visibility defect. ADR-047 shipped that fix (#78), so the condition is met.
- **Decision**:
  - `lib/config/defaults.js` and `cordis.patch.yml` now default to `earlyDownstreamStart: true`, `autoApproveLowRisk: true` and `reviewerFanout: 2`. The resolver and validation are unchanged (`reviewerFanout` is still clamped to 1..4).
  - Setting `earlyDownstreamStart: false`, `autoApproveLowRisk: false` and `reviewerFanout: 1` restores the pre-P6-d review flow exactly (AGENTS.md §2.4). That is also the rollback.
  - Tests that target other features (git end-to-end, parallel worktrees, v2.1 lifecycle, worktree engine merge/presync) pin those old values explicitly, so they keep exercising the single-reviewer, always-peer-reviewed path. `test/p3-review-critical-path.test.mjs` asserts the new defaults and the rollback values. The p5 "no fast path" test pins `reviewerFanout: 1`.
- **Safety**:
  - Fail-closed without verification: `runHostVerifyIfEnabled` returns null when no verify command is configured. `lowRiskAutoApproval` requires `hostVerified.ok === true` with at least one command, and `dependencyAllowsStart` requires `report.hostVerified.ok === true`. So in a deployment with no `gitVerifyCommands` (the shipped patch has `gitEnabled: false` and an empty list), `autoApproveLowRisk` and `earlyDownstreamStart` stay inert. They take effect only where host verification actually ran and passed.
  - `reviewerFanout: 2` works at plan time regardless of verification. It splits one reviewer's same-wave items across two reviewers. With `lazyStaffing` the second reviewer is spawned on demand, and ADR-047's hint stops the Lead from resetting that review. The plan's `validation.warnings` names each added reviewer.
  - Existing runs are unaffected. `runSettings()` freezes these switches into each run's `state.settings`. States written before P3 lack the two verify-dependent keys and those checks are `=== true`, so they stay off. Fan-out only runs at `team_flow_plan`, so already-planned runs keep their reviewer assignment.
- **Trade-off / limits**: The evidence is ADR-046's five runs per arm on one small task and one model, measured with all three switches together. The gain is not attributable per switch and may differ on larger plans. `autoApproveLowRisk` removes the peer review for auto-classified light items, so a project with weak verify commands gets less scrutiny on those items. Such projects should turn it off. In `docs/evidence/live-p6/`, Arm B now means "pre-P6-d defaults"; the overlays spell out every switch, so re-runs still reproduce A/B/C.
- **Evidence**: ADR-046 and `docs/evidence/live-p6/ab-summary-b-vs-c.md` (live-run evidence). For this change, the full test suite plus the payload, runtime and architecture gates (structural, ADR-008); no new live-run numbers are claimed.

## ADR-050: Board Switch-Effect Panel and Plan-Time Fan-Out Record (docs/46)

- **Context**: ADR-048 turned `autoApproveLowRisk`, `earlyDownstreamStart` and `reviewerFanout: 2` on by default, but two of them are fail-closed: without `gitVerifyCommands` (or with `hostVerifyOnReport: false`) host verification never runs and they cannot fire. The board only showed two counters (`autoApproved`, `earlyStarted`) as chips, so a user could not tell "on but inert" from "on and nothing qualified", and reviewer fan-out left no trace in the state at all. (ADR-049 is reserved for the P7 leave-one-out live runs, which land separately.)
- **Decision**:
  - `W.fanOutReviewers` adds an optional `reviewFanout: [{ reviewer, from }]` to each item it reassigns. Nothing else reads it; states written before this change simply lack it.
  - New `lib/dashboard/switches.js` (`buildSwitchEffects`, `SWITCH_STATES`) derives, from the run's frozen `state.settings` and persisted item fields only, one entry per switch: state `on` / `off` / `inert` (reason `no-verify-commands` or `host-verify-off`, mirroring `runHostVerifyIfEnabled`) / `unknown` (setting not recorded — never guessed from current defaults), plus what it did: auto-approved items with reasons and verified SHA, early-started items with lead time ahead of the last upstream approval, and fanned-out reviewers with their items. Rows are capped at 16.
  - `buildEfficiency` returns it as `switches`; `client.js` renders a "开关生效 / Switch effects" section in the efficiency panel and drops the `autoApproved` / `earlyStarted` chips when the section is present. Recorded effects show even when the state is `unknown`, so old runs lose no information.
  - No switch or default changes; the panel is display-only, so the rollback is reverting this PR.
- **Trade-off / limits**: `inert` is inferred from settings, not observed: a run with verify commands that all fail also never fires these switches but shows `on` with "not fired yet". Lead time needs the item's recorded `timeline`; without it the row shows no lead.
- **Evidence**: `test/switch-effects.test.mjs` (states, inert reasons, unknown on old state, lead time, fan-out record) and the ADR-050 test in `test/client.contract.test.mjs`; structural gates only (ADR-008), no live-run numbers claimed.

## ADR-051: Solo and Fast-Path Control Arms with a Hidden Acceptance Judge (docs/evidence/live-p6 §8)

- **Context**: P6/P7 compare team configurations with each other only, so they cannot say what the team workflow buys over one agent doing the same task. They also grade a run by "finalized", which the team decides itself: a run that finalizes with a wrong `average([])` or a README without the API section counts the same as a correct one.
- **Decision**:
  - Two new live arms. **S** (`overlays/arm-s-solo.yml`, `task-solo.txt`): the team runtime and this plugin off, same model, DSH's default reasoning effort, same objective, acceptance criteria and write scope as `task.txt` without team wording. **P** (`overlays/arm-p-fastpath.yml`): arm C plus `fastPath: true`. Both share arm C's samples and interleave with the remaining P7 rounds (a, b, c, d, e, f, s, p).
  - New `bin/p6-judge.mjs`: grades any arm after the run on a throwaway copy (team: `git archive` of `state.git.branch`, falling back to `integrationGate.runSha`; solo: a copy of the fixture working tree), running the project's tests, the 8 hidden cases in `docs/evidence/live-p6/judge/acceptance.test.mjs`, and a file diff against `fixture/files/` that flags writes outside the task's scope. The fixture is never modified.
  - New `bin/p6-solo-source.mjs`: a solo run has no `state.json`; its tokens and timing come from the DSH session projection cache, every session whose cwd is the fixture. Nothing is estimated; missing totals are flagged incomplete.
  - `bin/p6-capture.mjs`: `--arm p|s`, `--dsh-home`; judges every capture and writes `judge.json` beside the archived `state.json` / `solo.json` and in `runs/<label>/`; S and P refuse to archive without the hidden judge, older arms only warn. `meta.json` gains `reasoningEffort` and `judgePassed`. P checks single owner, no peer review and `host:fast-path` approval; S checks one top-level session and no team board.
  - `bench/summarize-ab-runs.mjs`: reads `solo.json` (tokens, cache ratio and wall-clock only; team-only metrics `n/a`), a sibling `judge.json` per run, a new "Hidden acceptance cases passed" row, and a per-side "hidden judge passed x/y" count.
  - No plugin runtime code, switch or default changes; the rollback is reverting this PR.
- **Trade-off / limits**: The task is small (3 items, 5 files), which favours a single agent; conclusions do not extend to large tasks. Wall-clock is not like-for-like: team runs measure board creation to finalize (excluding the Lead's pre-plan turn), solo runs measure session creation to the last cache write. The hidden cases can be gamed only by reading the evidence directory, which the fixture does not contain.
- **Evidence**: `test/p6-judge.test.mjs` (TAP parse, tree diff, unsolved fixture fails 5 named hidden cases, committed branch and working tree pass, out-of-scope file fails), `test/p6-control-arms.test.mjs` (arg parsing, fast-path checks, synthetic session cache, solo and team captures with judge, refusal without judge, summarizer solo and judge rows). Structural tests only (ADR-008); no live-run numbers claimed.

## ADR-052: SWE-bench Verified 15-Task Live A/B Verdict (Arm S Solo vs Arm C Default Team)

- **Context**: Prior live A/B runs (`live-v26`, `live-p6` / ADR-046) measured `@local/dsh-agent-team-workflow` only against an internal 3-item Node ESM fixture. To evaluate end-to-end effectiveness on real multi-repository issues against a single-agent baseline, PR #82 (`feat/eval-swebench-harness`) ran an interleaved 15-task stratified subset of `SWE-bench/SWE-bench_Verified` (10 Tier-1 multi-file tasks across 10 Python repos + 5 Tier-2 single-file `<15 min` tasks) comparing **Arm S (Solo)** (`dsh --profile headless`) against **Arm C (Default Team)** (`dsh --profile headless-team` with `evals/swebench/overlays/arm-c-default.yml`, plugin tree identical to `origin/main` `8ffe178`, ADR-048 defaults, `magpie` / `mistral/deepseek-v4-1-flash-1017`, 20-minute hard timeout per run). All 30 patches were graded with the official `swebench` `TestSpec.image`, `eval_script`, and `get_eval_report()` via Modal 1.7 Sandbox (`grade-modal.py`, 0 grader errors).
- **Data** (verbatim from `docs/evidence/swebench-v1/summary-15.md`, generated by `summarize.mjs`; median, min–max; ADR-026 complete-coverage filter `[k/n]`):
  | Arm / Tier | Resolved | Timeouts | Finalized | Wall-clock median (min–max) | Total tokens median (min–max) [coverage] | Cost / Resolved |
  |---|---:|---:|---:|---:|---:|---:|
  | Arm S (Total, 15) | 8/15 (53.3%) | 8/15 (53.3%) | n/a | 1199.9s (69.2s–1200.3s) | 5,470,725 (418,793–22,012,754) [15/15] | 16,188,331 |
  | Arm S · Tier 1 (10) | 3/10 (30.0%) | 7/10 (70.0%) | n/a | 1200.1s (283.4s–1200.3s) | 11,186,752 (1,028,095–18,167,599) [10/10] | 32,170,988 |
  | Arm S · Tier 2 (5) | 5/5 (100.0%) | 1/5 (20.0%) | n/a | 495.5s (69.2s–1200.3s) | 4,355,016 (418,793–22,012,754) [5/5] | 6,598,737 |
  | Arm C (Total, 15) | 14/15 (93.3%) | 2/15 (13.3%) | 13/15 (86.7%) | 1029.2s (471.9s–1200.8s) | 4,954,538 (2,571,226–22,876,246) [13/15] | n/a |
  | Arm C · Tier 1 (10) | 9/10 (90.0%) | 2/10 (20.0%) | 8/10 (80.0%) | 1119.1s (535.2s–1200.8s) | 6,233,025 (2,929,342–22,876,246) [8/10] | n/a |
  | Arm C · Tier 2 (5) | 5/5 (100.0%) | 0/5 (0.0%) | 5/5 (100.0%) | 686.6s (471.9s–835.6s) | 3,848,145 (2,571,226–4,954,538) [5/5] | 3,892,454 |

  Head-to-head: Both resolved 7/15; only Arm C resolved 7/15 (all Tier 1); only Arm S resolved 1/15 (`sympy__sympy-13091`, where Arm C stalled in `planned` after a headless store error `session ... is not live in this store`, yielding `empty_patch`); neither resolved 0/15. Across the 13 paired tasks where both arms have `usageCoverageComplete === true`, Arm C resolved 13/13 vs Arm S 7/13 using `97.05M` total tokens (`7.47M` tokens/resolved) vs Arm S `111.92M` (`15.99M` tokens/resolved).
- **Decision**:
  - **Keep current `main` ADR-048 defaults unchanged**: Arm C's +60.0 pp Tier-1 resolve advantage (`9/10` vs `3/10`) and 4× lower timeout rate (`2/15` vs `8/15`) validate the default team architecture (parallel worktree isolation, peer review, `reviewerFanout: 2` active on 10/15 runs) on multi-file real-world repositories without changing defaults.
  - **Stratified guidance**: Multi-file / medium-hard tasks clearly justify the default team workflow; on single-file `<15 min` tasks (Tier 2, 5/5 parity, Arm S median `495.5s` vs Arm C `686.6s`), team planning adds wall-clock latency while eliminating solo timeout tails (`0/5` vs `1/5` 22.01M-token timeout). Defer any Tier-2 default change until Arm P (`fastPath: true`) is measured on the same Tier-2 tasks.
- **Trade-off / limits**:
  - Small sample (15 tasks, single trial per `(arm, task)`, one model route) under a 20-minute cap that heavily truncated serial Arm S runs (7/10 Tier-1 timeouts).
  - `gitVerifyCommands: []` and `integrationVerifyCommands: []` on heterogeneous Python repos kept ADR-048's fail-closed switches (`autoApproveLowRisk`, `earlyDownstreamStart`) inert (0 fires across all 15 runs); this evaluation does not measure those two switches.
  - Token coverage is asymmetric: Arm S marks all 15 runs complete from `events.ndjson` (including 8 timeouts), whereas Arm C only persists `state.usage.coverage.complete === true` at `finalize` (`13/15`), leaving overall and Tier-1 `Cost / Resolved` as `n/a` (ADR-026).
  - Live-run evidence only (ADR-008); not comparable with P6 Node-fixture runs or structural CI benches.
- **Follow-up implications**:
  1. Persist incremental/shutdown usage snapshots on non-finalized team runs (while preserving ADR-026's explicit `complete` flag) so timed-out runs like `pytest-dev__pytest-5840` do not lose token observability.
  2. Harden `autoMergeWorktree` against dirty run-branch working trees and empty-diff review-only items (`mwaskom__seaborn-3187`: 6 merge conflicts, 21.81M tokens) and investigate headless session lifecycle drops after `team_flow_plan` (`sympy__sympy-13091`).
  3. Harden the eval harness: ignore untracked `.venv/` directories in `extractPatch` (Arm S `scikit-learn__scikit-learn-12682` raw diff was `50.9 MB` before `.venv/` stripping for grading) and align `stallNudges` event matching with `member/stall-nudge` (1 observed on `matplotlib__matplotlib-14623`, reported as 0 in `meta.json`).
  4. Evaluate Arm P (`fastPath: true`) on Tier 2 and test timeout sensitivity on a larger subset in `run-v2`.
- **Evidence**: `docs/evidence/swebench-v1/README.md`, `docs/evidence/swebench-v1/summary-15.md` (verbatim `summarize.mjs` output), and `docs/evidence/swebench-v1/instances-15.json` (script-extracted from all 30 `meta.json`, `judge-15-{s,c}.json`, and Arm C `state.json` artifacts).

## ADR-053: `lib/devkit.js` Barrel Facade Split (docs/46 §0.3)

- **Context**: `lib/devkit.js` had reached 686 of the 750-line module budget — the closest remaining domain module to the architecture line gate (flagged in `docs/46-p6-evidence-and-headroom-plan.md` §0.3). Every other large domain module (`lib/config.js`, `lib/dashboard.js`, `lib/git.js`, `lib/protocol.js`, `lib/tools.js`, `lib/workflow.js`) was already split behind a thin barrel facade.
- **Decision**:
  - `lib/devkit/scanner.js` (281 lines) is the leaf submodule: `devkitDir`, `extractExports`, `scanCodebase`, `ensureDevkit`, and the internal `findTestFiles` helper. It depends only on Node built-ins and `lib/templates/task-archetypes.json`.
  - `lib/devkit/contracts.js` (257 lines) holds contract registry, scaffolding, and handoff validation: `listContracts`, `readContract`, `publishContract`, `scaffoldContract`, and `validateItemHandoff`. It depends on `./scanner.js` and `../contract-stubs.js`.
  - `lib/devkit/lookup.js` (167 lines) holds structural query and cached read-only summary: `lookupStructure` and `readDevkitSummaryReadOnly`. It depends on `./scanner.js`, `./contracts.js`, and `lib/templates/task-archetypes.json`.
  - `lib/devkit.js` becomes a 23-line thin barrel facade re-exporting the exact 13 public symbols (including `generateContractStub` and `validateContract` from `./contract-stubs.js`). All function bodies moved verbatim with zero behavior change.
  - `bench/check-architecture.mjs` registers `lib/devkit.js` in `BARREL_FACADES` (120-line barrel budget); the 750-line module budget is unchanged.
- **Rationale**: splitting along cohesive domain boundaries (`scanner` → `contracts` → `lookup`) keeps the import graph strictly acyclic, brings every devkit submodule comfortably below 300 lines, and leaves all callers (`lib/tools/devkit-tools.js`, `lib/tools/report-tool.js`, `lib/dashboard-route.js`, `lib/workspace-map.js`, `bin/*.mjs`, and existing tests) untouched.
- **Trade-off / limits**: `lib/contract-stubs.js` (190 lines) remains at the top level of `lib/` rather than moving under `lib/devkit/` to avoid churn for any direct references and keep this refactor strictly additive on exports.
- **Evidence**: `measure-payloads.mjs` output is byte-identical before and after the split (diffed locally). `check-architecture.mjs --check` passes with `barrel:lib/devkit.js` (23 lines, budget 120) and 0 cycles across 92 modules. All existing test suites pass without edits, and `test/devkit-edge-cases.test.mjs` adds 11 unit tests covering barrel export parity, non-Node/missing/malformed `package.json`, monorepo scanning, symlink-loop safety, cache invalidation, contract ID sanitization, scaffolding errors, and handoff path-traversal rejection. Structural gates only (ADR-008); no live-run numbers claimed.
