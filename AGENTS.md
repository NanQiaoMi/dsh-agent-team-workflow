# AGENTS.md — Repository Guide & Engineering Guardrails

This repository is a zero-dependency Node.js (ESM) monorepo hosting DeepSeek Harness (DSH) Cordis plugins for multi-agent workflow orchestration, Git graph visualization, and native-tool sandboxing.

---

## 1. Monorepo Layout & Module Map

```text
.
├── .github/workflows/ci.yml        # CI matrix (Node 22 & 24, ubuntu-latest)
├── docs/
│   ├── DECISIONS.md                # Architecture Decision Records (ADRs)
│   ├── 42-reliability-and-efficiency-v2.1-plan.md  # v2.1–v2.5 roadmap & delivery log
│   └── 47-v2.9-roadmap-plan.md     # v2.9 roadmap, audit & Wave 1–5 delivery log
├── evals/
│   └── swebench/                   # SWE-bench Verified stratified eval harness (ADR-052)
│       ├── select-subset.mjs       # Stratified Tier-1/Tier-2 subset selector
│       ├── subset-v1.json          # Fixed 15-task non-leaking subset metadata
│       ├── run-eval.mjs            # Anti-leak git-archive runner & patch extractor
│       ├── grade-modal.py          # Official swebench TestSpec Modal 1.7 grader
│       ├── summarize.mjs           # Median/min–max & complete-coverage report generator
│       ├── overlays/               # Arm overlays (arm-c-default, arm-p-fastpath, arm-s-solo)
│       └── test/                   # 1 Node test suite (harness.test.mjs)
└── packages/
    ├── agent-team-workflow/        # Core multi-agent workflow plugin (@local/dsh-agent-team-workflow)
    │   ├── index.js                # Cordis plugin entrypoint, lifecycle, tool/prompt/sandbox wiring
    │   ├── client.js               # Live dashboard webview bundle incl. efficiency, workflow & history views (grouped by template), switch-effect panel + template editor (ADR-034/035/036/037/044/050; must obey zero-require sandbox)
    │   ├── cordis.patch.yml        # Default deployment patch overrides
    │   ├── bench/
    │   │   ├── check-architecture.mjs # Zero-deps, acyclic DAG & module size gate (--check) for agent-team-workflow/lib & dsh-git-graph/lib; client.js & dsh-git-graph/lib sizes as info
    │   │   ├── measure-payloads.mjs   # Prompt/tool payload size budget gate (--check)
    │   │   ├── measure-runtime.mjs    # State I/O, git calls, stall deadline, verify cache, guard hot path, board-route 304, large-board snapshot size, efficiency timeline bounds & recorded-board snapshot size, board webview render element count (incl. grouped history), transcript tail-scan & git-graph subprocess bench (--check)
    │   │   ├── client-harness.mjs     # Zero-deps React hook stub that mounts client.js under Node for the render bench, with extra route bodies & click() (docs/45 P-b, W5-b)
    │   │   └── summarize-ab-runs.mjs  # Real DSH Live Run A/B summarizer (before/after state.json or solo.json → median/min–max, ADR-008; rejects partial token capture, ADR-026; hidden-judge row, ADR-051)
    │   ├── bin/                    # CLI helpers (agent-team-dev.mjs, external-review.mjs, import-history.mjs, p6-capture.mjs, p6-judge.mjs hidden acceptance judge, p6-solo-source.mjs solo-arm session-cache reader, scan-devkit.mjs)
    │   ├── lib/
    │   │   ├── config.js           # Thin barrel facade aggregating lib/config/*.js
    │   │   ├── config/             # defaults (reversible feature switches), presets (= built-in settings-only templates, ADR-043), readers, resolve (settings + frozen run subset)
    │   │   ├── store.js            # Per-team atomic JSON blackboard (<cwd>/.agentteam/) + locking, commit-time decorator, commit & run-end observers
    │   │   ├── timeline.js         # Efficiency timeline recorder: item phase stamps, member busy spans & wakes, bounded token ring, folded into the next commit (ADR-041)
    │   │   ├── workflow.js         # Thin barrel facade aggregating lib/workflow/*.js
    │   │   ├── workflow/           # Domain workflow submodules (constants, plan, review, collaboration, external-review, status-and-gates → gates + next-actions + status, template)
    │   │   ├── orchestrator.js     # Event-driven dispatcher, stall watchdog, auto-finalize
    │   │   ├── orchestrator/       # Pass internals: notifications, stall, dispatch, pass-guards, pass-dispatch, convergence, scheduler
    │   │   ├── dispatch-governor.js # Worker dispatch concurrency cap (maxActiveWorkers)
    │   │   ├── watchdog-scheduler.js # Earliest-deadline scheduling for pending stall nudges
    │   │   ├── exec.js             # Shared child-process runner: timeout + cooperative AbortSignal + SIGTERM/SIGKILL
    │   │   ├── verify-cache.js     # Content-addressed verify cache (tree SHA + command + cwd)
    │   │   ├── verify-command.js   # Verify command normalization shared by git verify, cache & integration gate
    │   │   ├── verify-diagnostics.js # Failure signal lines (assertions, stacks, conflict markers) under a fixed budget
    │   │   ├── verify-discovery.js # Whitelisted read-only verify-command probe (autoDiscoverVerifyCommands, ADR-055)
    │   │   ├── host-verify.js      # Host-side verify snapshot on report + failing-command diagnostics
    │   │   ├── review-merge.js     # Post-approval worktree merge + provisioning shared by report/review tools
    │   │   ├── worktree-manager.js # Lazy Wave 1+ worktrees, merge orchestration (integration gate & worktree-diff re-exported)
    │   │   ├── worktree-diff.js    # Worktree diff/summary, scope-checked auto-commit, branch presync & early-start upstream merge
    │   │   ├── worktree-git.js     # Low-level git helpers shared by worktree-manager & integration-gate
    │   │   ├── integration-gate.js # Post-merge integration verification + persisted gate record
    │   │   ├── worktree-gc.js      # Orphan worktree registration prune, stale .tmp sweep, conflict wake message
    │   │   ├── workspace-map.js    # Read-only worker brief digest: scope files, test command, devkit modules
    │   │   ├── workflow-library.js # Named workflow template lookup + read-only catalogue: project <artifactsDir>/workflows/*.json over config over built-in (ADR-033/035/043)
    │   │   ├── protocol.js         # Thin barrel facade aggregating lib/protocol/*.js
    │   │   ├── protocol/           # policy (role duties), briefs, messages (review notices, stall nudges), report, shared
    │   │   ├── presentation.js     # Host-local presentCall/presentResult cards (richToolPresentation, opt-in)
    │   │   ├── actionable.js       # "member still has work?" query for wake suppression & terminal turns
    │   │   ├── tool-matrix.js      # Role/preset scoping + full role surface for stable/defer strategies
    │   │   ├── tools.js            # Thin barrel facade aggregating lib/tools/*.js
    │   │   ├── tools/              # Domain tool submodules (shared, plan-tools → plan-run-tool + plan-approval-tool + plan-helpers, gate-and-repair-tools → status-and-repair-tools + gate-tool, staff-and-stop-tools, execution-and-review → report-tool + review-tools, escalate-tool, git-tools, collab-tools → collab-item-talk-tools + collab-work-decide-tools, devkit-tools)
    │   │   ├── thinking-router.js  # Model selection via agent.model.select(), capability cache, routing telemetry
    │   │   ├── thinking-plan.js    # Pure plan selection: role × stage × complexity → tier + role route
    │   │   ├── thinking-effort.js  # Tier→effort mapping & budget pressure, pure helpers
    │   │   ├── review-policy.js    # Risk classification & review depth/rubric routing
    │   │   ├── telemetry.js        # Token usage (+ per-member ledger & coverage, ADR-026), cache-hit ratio, routing switches & reliability metrics
    │   │   ├── dashboard.js        # Thin barrel facade aggregating lib/dashboard/*.js
    │   │   ├── dashboard/          # Domain dashboard submodules (shared, items-and-git, collaboration, efficiency, switches (review switch effects, ADR-050), workflow, snapshot)
    │   │   ├── dashboard-route.js  # Authenticated Connection route for dashboard state
    │   │   ├── member-route.js     # Authenticated Connection route for member transcript/view
    │   │   ├── workflow-route.js   # Authenticated workflow catalogue route: GET templates + presets (ADR-035), Lead-only guarded POST save/delete (ADR-036)
    │   │   ├── workflow-editor.js  # The board's only file-write path: whitelisted, validated, symlink-refusing, hash-checked atomic template save/delete (ADR-036)
    │   │   ├── run-history.js      # Cross-run history: one summary line per ended run in <artifactsDir>/history.jsonl, capped + rotated; recorder, reader, state-file walker (ADR-037)
    │   │   ├── history-route.js    # Authenticated read-only run history route: GET summary lines with ETag/304 (ADR-037)
    │   │   ├── git.js              # Thin barrel facade over lib/git/*.js (repo, PR, worktree)
    │   │   ├── git/                # repo.js, pr.js, worktree.js, core.js (shared helpers)
    │   │   ├── devkit.js           # Thin barrel facade aggregating lib/devkit/*.js and lib/contract-stubs.js (ADR-053)
    │   │   ├── devkit/             # Devkit submodules (scanner: multi-language runtime/test detection, contracts: registry/scaffolding/handoff guard, lookup)
    │   │   ├── contract-stubs.js   # Contract validation, TS/ESM mock stub generation
    │   │   ├── scope-guard.js      # Runtime write-scope enforcement
    │   │   ├── tool-guard.js       # Team role subject resolver for tool-guard-kit
    │   │   ├── roster.js           # Team roster port over ctx.subagents (identity, roster, message, spawn, interrupt)
    │   │   ├── member-role.js      # Single effective-role resolver (policy, tool matrix, thinking routing; ADR-027)
    │   │   ├── hooks.js            # Hook helpers
    │   │   └── transcript.js       # Session log summarizer
    │   └── test/                   # 63 Node test suites (*.test.mjs)
    ├── dsh-git-graph/              # Git commit DAG & branch visualizer (@local/dsh-git-graph)
    │   ├── index.js                # Cordis plugin entrypoint & git_graph_* tools
    │   ├── client.js               # Webview UI bundle (zero-require sandbox)
    │   ├── lib/
    │   │   ├── git-engine.js       # Thin barrel facade aggregating lib/engine/*.js (ADR-056)
    │   │   ├── engine/             # Acyclic submodules: git-runner, parsers, graph-layout, snapshot
    │   │   └── route.js            # Authenticated Connection route with workspace cwd boundary & ETag/304 caching
    │   └── test/                   # 6 Node test suites (*.test.mjs)
    └── tool-guard-kit/             # Reusable per-agent tool sandbox (@local/dsh-tool-guard-kit)
        ├── index.js                # Policy-driven ctx.tools.guard wrapper + audit ring buffer
        └── test/                   # 1 Node test suite (kit.test.mjs)
```

---

## 2. Core Engineering Invariants (Do Not Violate)

1. **Zero External Runtime Dependencies**:
   - All packages use pure Node.js ESM (`"type": "module"`, Node `>= 22` in CI) with `node:*` built-ins only. Never add third-party `dependencies` or build steps unless explicitly approved.
2. **Webview `client.js` Sandbox Contract**:
   - Both `packages/agent-team-workflow/client.js` and `packages/dsh-git-graph/client.js` run inside the Host webview sandbox and must not contain external `require(...)` or Node-only imports. Always verify via `test/client.contract.test.mjs`.
3. **Barrel Facade Pattern for Large Modules**:
   - When splitting large `lib/*.js` files (as done for `lib/tools.js` → `lib/tools/*.js`), preserve the top-level `lib/<module>.js` file as a thin barrel facade re-exporting the exact public API so existing callers and tests remain 100% compatible.
   - Agent Teams identity, messaging and staffing go through `lib/roster.js` over `ctx.subagents` (`rootOf`, `namesOf`, `listDescendants`, `sendMessage`, `startActivation`, `interrupt`). This requires DSH ≥ 0.2.1-rc.2; the pre-migration `ctx.agentTeams.{tryMembership,membership,listMembers,sendMessage,spawnTeammate,interrupt}` API no longer exists upstream and must not be reintroduced.
   - Model route and reasoning effort are recorded with `agent.model.select()`, never proposed from the `agent/request` waterfall: on DSH ≥ 0.2.1-rc.2 a step's selection is fixed before that waterfall and any change throws. `agent.model.select()` only affects the following step, so `lib/thinking-router.js` decides at `agent/pre-step`, after every board commit (`store.subscribe`), and at install; `agent/request` is observed for telemetry only.
- Keep submodule dependencies strictly acyclic (layered downwards toward a `shared` / `constants` leaf).
4. **Reversible Feature Switches & State Compatibility**:
   - All workflow/orchestration features must be gated behind explicit switches in `packages/agent-team-workflow/lib/config/defaults.js` (read via the `lib/config.js` barrel, resolved in `lib/config/resolve.js`) with safe defaults, and must remain backward-compatible with existing `.agentteam/teams/<id>/state.json` records.
5. **No Host-Path Coupling in Tests**:
   - All tests must pass in plain Node / Ubuntu GitHub Actions without requiring `/Applications/DSH Desktop.app` or local-only binaries.
6. **Evidence Discipline**:
   - Efficiency claims must cite reproducible bench output archived under `docs/evidence/` (see ADR-008). Structural bench numbers and live model-run token/wall-clock data are separate evidence classes: never present one as the other, and never fabricate live-run numbers. Bench harnesses that wrap executables must warm the wrapper before starting timers; OS first-execution scan cost is not product duration. A gate that counts subprocesses must exercise a deterministic path: where production retries a racy operation (e.g. concurrent `git worktree add`), the counted scenario uses the serial path so the gate moves with code, not runner timing.

---

## 3. Local Verification Commands (Run All Before Pushing)

All 6 gates run in `.github/workflows/ci.yml` on Node 22 & Node 24 and must pass locally before pushing:

```bash
cd packages/tool-guard-kit && node --test test/*.test.mjs
cd packages/dsh-git-graph && node --test test/*.test.mjs
cd packages/agent-team-workflow && node bench/measure-payloads.mjs --check
cd packages/agent-team-workflow && node bench/measure-runtime.mjs --check
cd packages/agent-team-workflow && node bench/check-architecture.mjs --check
cd packages/agent-team-workflow && node --test test/*.test.mjs
```

Live DSH A/B evidence is a separate evidence class and is not a CI gate: `node bench/summarize-ab-runs.mjs --before <dir> --after <dir>` summarizes real `state.json` runs and solo-arm `solo.json` records, with any sibling hidden-judge `judge.json` (see `docs/evidence/live-v26/README.md` and `docs/evidence/live-p6/README.md` §8, ADR-051). Never commit hand-written or predicted numbers.

---

## 4. Git & PR Workflow Rules

- **Never commit or push directly to `main`.** Always branch off up-to-date `origin/main` using `<type>/<scope>-<short-desc>`.
- Follow **Conventional Commits** (`feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `ci`, `chore`).
- Check `git status` and `git diff --staged` before committing; never commit secrets, `.env`, logs, or scratch artifacts.
- Open a structured PR, watch `gh pr checks --watch` until all CI checks are green, and wait for explicit user approval before Squash Merging.
- Whenever architecture, module boundaries, or test/bench commands change, update `AGENTS.md` and `docs/DECISIONS.md` in the same PR.
