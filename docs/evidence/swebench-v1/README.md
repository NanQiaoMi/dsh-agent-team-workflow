# SWE-bench Verified 15-Task Live A/B Evidence (`run-v1`)

This directory archives the **real** DSH live A/B evaluation comparing **Arm S (Solo)** against **Arm C (Default Agent Team)** on a fixed 15-task stratified subset of `princeton-nlp/SWE-bench_Verified`.

Strictly follows **ADR-008** and **ADR-026**:
- Every number below is derived directly from on-disk run artifacts (`meta.json`, `state.json`, and official SWE-bench judge reports `judge-15-{s,c}.json`) via script; no number is estimated or mixed with structural bench results (`docs/evidence/runtime-baseline.md`).
- Token medians and `Cost / Resolved` include only runs with `usageCoverageComplete === true`; incomplete coverage is excluded and shown explicitly via `[k/n]` or `n/a`.

## 1. Archived Artifacts

| File | Description |
|---|---|
| [`summary-15.md`](summary-15.md) | Exact script-generated summary table from `evals/swebench/summarize.mjs` against `run-v1` + `judge-15-{s,c}.json` |
| [`instances-15.json`](instances-15.json) | Compact, script-extracted per-instance metadata, metrics, Arm C switch-effect counts, and official Modal judge verdicts across all 30 runs (no patches or multi-MB logs) |

Raw run directories (`runs/{s,c}/<instance_id>/`, `predictions-*.jsonl`, `judge-logs/`, `runner.log`) are gitignored under `evals/swebench/results/run-v1/` in the local harness checkout and excluded from git history to keep the repository lean.

## 2. Evaluation Protocol

### Harness & Official Judge
- **Harness**: PR #82 (`feat/eval-swebench-harness`, commits `8c5bff8` / `0f0e737`): `evals/swebench/run-eval.mjs`, `evals/swebench/summarize.mjs`, `evals/swebench/grade-modal.py`.
- **Plugin code**: Identical to `origin/main` at `8ffe178` (`git diff 8ffe178 8c5bff8 -- packages/` is empty). Task 1 (`psf__requests-1142`) recorded `pluginCommit: 8ffe178`; tasks 2–15 recorded `8c5bff8` (which only added `evals/swebench/`).
- **Official judge**: Modal 1.7 Sandbox grader (`evals/swebench/grade-modal.py`) executing official `swebench` `TestSpec.image`, `eval_script`, and `get_eval_report()` against `SWE-bench/SWE-bench_Verified`.
  - Judge run IDs: `run-v1-15-s` (Arm S) and `run-v1-15-c` (Arm C).
  - Grader completion: **15/15 completed, 0 errors** on both arms (`infra_failure: false` on all 30 runs).
- **Scheduling & isolation**: Interleaved per task (Arm S then Arm C), fresh local git clone at `base_commit` per `(arm, instance_id)`, 20-minute (`1200s`) hard wall-clock timeout (`SIGTERM`, followed by `SIGKILL` after 5 s), `--resume` enabled across restarts.

### Stratified Subset (`evals/swebench/subset-v1.json`)
- Generated `2026-12-07T09:35:38.310Z` from the 500-row `princeton-nlp/SWE-bench_Verified` test split (63 Tier-1 candidates, 188 Tier-2 candidates); non-leaking metadata only (`patch` and `test_patch` excluded).
- **Tier 1 (10 tasks — multi-file / medium-hard)**: `difficulty` in `15 min - 1 hour` (7 tasks) or `1-4 hours` (3 tasks), gold patch `modified_file_count >= 2` (range 2–21 files), spanning 10 distinct Python repositories (`astropy`, `django`, `matplotlib`, `seaborn`, `xarray`, `pylint`, `pytest`, `scikit-learn`, `sphinx`, `sympy`).
- **Tier 2 (5 tasks — single-file / routine)**: `difficulty` `<15 min fix`, `modified_file_count === 1` (`requests`, `flask`, `pytest`, `pylint`, `xarray`).

### Arm Configurations

| Dimension | Arm S (Solo) | Arm C (Default Agent Team) |
|---|---|---|
| DSH invocation | `dsh --profile headless --approval-policy never --json -` | `dsh --profile headless-team --patch evals/swebench/overlays/arm-c-default.yml --approval-policy never --json -` |
| Plugin / workflow | None (single agent editing directly in working tree) | `@local/dsh-agent-team-workflow` (current `main` ADR-048 defaults) |
| Model / thinking | Host `headless` default (`magpie` / `mistral/deepseek-v4-1-flash-1017`) | Explicit in overlay: `provider: magpie`, `model: mistral/deepseek-v4-1-flash-1017`, `thinkingRouting: auto`, `thinkingDefaultBias: low` |
| Git & worktrees | Direct edits on `main` | `gitEnabled: true`, `worktreeIsolation: parallel`, `lazyWorktreeProvision: true`, `autoCommitOnReport: true`, `autoPresyncWorktree: true`, `autoMergeWorktree: true`, `autoCleanupWorktrees: true` |
| Review & ADR-048 switches | n/a | `defaultReviewDepth: standard`, `maxReviewRounds: 2`, `leadQuiescence: true`, `reviewReuseHostVerify: true`, `leadDowngradeAfterPlan: true`, `earlyDownstreamStart: true`, `autoApproveLowRisk: true`, `reviewerFanout: 2`, `fastPath: false` |
| Host / integration verify | Agent-chosen local commands | `gitVerifyCommands: []`, `integrationVerifyCommands: []`, `gitRequireVerify: false` (Python-repo safe; see §5) |
| Token accounting | Summed from `events.ndjson` (`parseSoloUsageFromEvents`) | Persisted team ledger `state.usage` (`usageCoverageComplete === true` only when `state.usage.coverage.complete === true`) |

## 3. Reproducible Summary Findings

Verbatim table from [`summary-15.md`](summary-15.md) (re-verified by re-running `evals/swebench/summarize.mjs`):

| Arm / Tier | Samples | Official Resolved | Non-Empty Patch | Finalized | Timeouts | Wall-Clock Median (min–max) | Total Tokens Median (min–max) [Coverage] | Cost / Resolved |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Arm S (Total) | 15 | 8/15 (53.3%) | 15/15 (100.0%) | n/a | 8/15 (53.3%) | 1199.9s (69.2s–1200.3s) | 5,470,725 (418,793–22,012,754) [15/15] | 16,188,331 |
| Arm S · Tier 1 | 10 | 3/10 (30.0%) | 10/10 (100.0%) | n/a | 7/10 (70.0%) | 1200.1s (283.4s–1200.3s) | 11,186,752 (1,028,095–18,167,599) [10/10] | 32,170,988 |
| Arm S · Tier 2 | 5 | 5/5 (100.0%) | 5/5 (100.0%) | n/a | 1/5 (20.0%) | 495.5s (69.2s–1200.3s) | 4,355,016 (418,793–22,012,754) [5/5] | 6,598,737 |
| Arm C (Total) | 15 | 14/15 (93.3%) | 14/15 (93.3%) | 13/15 (86.7%) | 2/15 (13.3%) | 1029.2s (471.9s–1200.8s) | 4,954,538 (2,571,226–22,876,246) [13/15] | n/a |
| Arm C · Tier 1 | 10 | 9/10 (90.0%) | 9/10 (90.0%) | 8/10 (80.0%) | 2/10 (20.0%) | 1119.1s (535.2s–1200.8s) | 6,233,025 (2,929,342–22,876,246) [8/10] | n/a |
| Arm C · Tier 2 | 5 | 5/5 (100.0%) | 5/5 (100.0%) | 5/5 (100.0%) | 0/5 (0.0%) | 686.6s (471.9s–835.6s) | 3,848,145 (2,571,226–4,954,538) [5/5] | 3,892,454 |

### Head-to-Head & Additional Script-Derived Checks
- **Head-to-head outcomes (15 tasks)**:
  - Both resolved: **7/15** (all 5 Tier-2 tasks + `pydata__xarray-3095` + `scikit-learn__scikit-learn-12682`).
  - Only Arm C resolved: **7/15** (all in Tier 1: `astropy__astropy-13398`, `django__django-10554`, `matplotlib__matplotlib-14623`, `mwaskom__seaborn-3187`, `pylint-dev__pylint-4551`, `pytest-dev__pytest-5840`, `sphinx-doc__sphinx-10673`).
  - Only Arm S resolved: **1/15** (`sympy__sympy-13091`, where Arm C stalled in `planned` with an empty patch).
  - Neither resolved: **0/15** (union resolve rate 15/15).
- **Tier 1 vs Tier 2**:
  - On **Tier 1 (multi-file)**, Arm C resolved **9/10 (90.0%)** vs Arm S **3/10 (30.0%)** (+60.0 percentage points), with timeouts dropping from **7/10 (70.0%)** to **2/10 (20.0%)**.
  - On **Tier 2 (single-file `<15 min`)**, both arms resolved **5/5 (100.0%)**. Arm S had lower median wall-clock (`495.5s` vs `686.6s`), while Arm C had 0/5 timeouts (vs Arm S's 1/5 timeout on `pytest-dev__pytest-10081` at 22.01M tokens) and lower `Cost / Resolved` (`3,892,454` vs `6,598,737` tokens, −41.0%).
- **Paired complete-coverage subset (13 tasks where both arms have `usageCoverageComplete === true`)**:
  - Excludes the two timed-out Arm C tasks (`pytest-dev__pytest-5840` and `sympy__sympy-13091`) from both arms symmetrically.
  - Resolved on these 13 tasks: Arm S **7/13** vs Arm C **13/13**.
  - Sum of total tokens across these 13 tasks: Arm S `111,921,105` (median `5,470,725`; `15,988,729` tokens/resolved) vs Arm C `97,050,418` (median `4,954,538`; `7,465,417` tokens/resolved).
- **KV-cache hit ratio median** (complete-coverage runs): Arm S `98.56%` (`[15/15]`) vs Arm C `93.01%` (`[13/15]`), reflecting Arm S's single long-lived context vs Arm C's multi-member fresh-context workers.
- **Arm C ADR-048 switch activity** (from all 15 `state.json` files):
  - `autoApproveLowRisk`: **0** items (inert: `gitVerifyCommands: []`).
  - `earlyDownstreamStart`: **0** items (inert: `gitVerifyCommands: []`).
  - `reviewerFanout: 2`: active on **10/15** runs (**11** fanned-out items total).
  - Review rework (`request_changes`): **0** rounds across all 15 runs.

## 4. Per-Instance Breakdown (All 15 Tasks × 2 Arms)

All fields extracted verbatim from [`instances-15.json`](instances-15.json). `S` = Arm S (Solo, all `patchSource: workdir`, `usageCoverageComplete: true`), `C` = Arm C (Default Team).

| Instance | Tier | Gold Files | S Judge | S Timeout | S Dur | S Tokens | S Patch B | C Judge | C Timeout | C Phase | C Dur | C Tokens | C Patch B (Source) |
| --- | :---: | ---: | :---: | :---: | ---: | ---: | ---: | :---: | :---: | --- | ---: | ---: | ---: |
| `psf__requests-1142` | T2 | 1 | PASS | no | 495.5s | 4,355,016 | 5,436 | PASS | no | `finalized` | 471.9s | 3,740,533 | 5,231 (`branch`) |
| `pallets__flask-5014` | T2 | 1 | PASS | no | 69.2s | 418,793 | 2,213 | PASS | no | `finalized` | 763.1s | 2,571,226 | 1,428 (`branch`) |
| `pytest-dev__pytest-10081` | T2 | 1 | PASS | yes | 1200.3s | 22,012,754 | 65,374 | PASS | no | `finalized` | 835.6s | 4,954,538 | 2,695 (`branch`) |
| `pylint-dev__pylint-4970` | T2 | 1 | PASS | no | 603.5s | 5,470,725 | 3,780 | PASS | no | `finalized` | 581.2s | 4,347,827 | 2,041 (`branch`) |
| `pydata__xarray-4075` | T2 | 1 | PASS | no | 105.8s | 736,399 | 1,867 | PASS | no | `finalized` | 686.6s | 3,848,145 | 4,985 (`branch`) |
| `astropy__astropy-13398` | T1 | 4 | FAIL | yes | 1200.1s | 8,481,605 | 16,855 | PASS | no | `finalized` | 1085.5s | 22,876,246 | 31,314 (`branch`) |
| `django__django-10554` | T1 | 2 | FAIL | no | 470.6s | 2,702,704 | 2,829 | PASS | no | `finalized` | 1162.0s | 7,711,276 | 3,425 (`branch`) |
| `matplotlib__matplotlib-14623` | T1 | 3 | FAIL | yes | 1200.2s | 18,167,599 | 1,643 | PASS | no | `finalized` | 1194.9s | 5,261,959 | 6,082 (`branch`) |
| `mwaskom__seaborn-3187` | T1 | 2 | FAIL | yes | 1200.2s | 16,336,540 | 3,502 | PASS | no | `finalized` | 1091.7s | 21,812,359 | 2,134 (`workdir`) |
| `pydata__xarray-3095` | T1 | 2 | PASS | no | 283.4s | 1,028,095 | 6,028 | PASS | no | `finalized` | 1029.2s | 5,886,751 | 8,363 (`branch`) |
| `pylint-dev__pylint-4551` | T1 | 4 | FAIL | yes | 1200.2s | 15,707,158 | 22,166 | PASS | no | `finalized` | 535.2s | 2,929,342 | 11,491 (`branch`) |
| `pytest-dev__pytest-5840` | T1 | 2 | FAIL | no | 666.3s | 3,294,123 | 2,668 | PASS | yes | `reviewing` | 1200.2s | n/a | 7,435 (`branch`) |
| `scikit-learn__scikit-learn-12682` | T1 | 2 | PASS | yes | 1200.3s | 2,611,819 | 50,901,417 | PASS | no | `finalized` | 661.9s | 4,530,918 | 8,236 (`branch`) |
| `sphinx-doc__sphinx-10673` | T1 | 3 | FAIL | yes | 1199.9s | 13,891,898 | 3,919 | PASS | no | `finalized` | 1146.5s | 6,579,298 | 5,742 (`branch`) |
| `sympy__sympy-13091` | T1 | 21 | PASS | yes | 1200.2s | 14,291,422 | 21,247 | FAIL | yes | `planned` | 1200.8s | n/a | 0 (`workdir`) |

## 5. Anomalies & Discrepancies Observed in Raw Artifacts

1. **Arm S timeout concentration (8/15 overall; 7/10 in Tier 1, 1/5 in Tier 2)** vs **Arm C (2/15 overall; 2/10 in Tier 1, 0/5 in Tier 2)**:
   - Three of Arm S's 8 timed-out runs (`pytest-dev__pytest-10081`, `scikit-learn__scikit-learn-12682`, `sympy__sympy-13091`) still passed grading because partial working-tree edits were already in place when `SIGTERM` arrived; the other five timed out unresolved.
2. **Arm C `pytest-dev__pytest-5840` (timed out in `reviewing`, `usageCoverageComplete: false`, yet `PASS`)**:
   - Three of four items (`src-fix`, `tests-changelog`, `verify`) were approved and merged into `branch:agentteam/run-20261207153119-sfr4` (`7,435 B`) before the 20-minute cap hit while `final-review` was still pending.
   - Because the run did not reach `finalized`, `state.usage` was never persisted (`usageCoverageComplete: false`), so `summarize.mjs` properly excludes it from token totals (ADR-026) and prints `n/a` for overall and Tier-1 `Cost / Resolved`.
3. **Arm C `sympy__sympy-13091` (only Arm C failure — stalled in `planned`, `empty_patch`)**:
   - Lead spent 12m42s (`17:41:17` → `17:53:59`, 22 steps) inspecting the 21-file task, called `team_flow_plan` (5 items, 4 Wave-0 worktrees), and completed Turn 1 cleanly. Both `stderr.log` and `events.ndjson` then recorded `dsh: session "session-9af97ebc-b1c6-481c-a401-621d29bdedc9" is not live in this store`, and no worker ever reported before the 20-minute timeout (`1200.77s`), leaving `patchBytes: 0` (`judgeStatus: "empty_patch"`) and `usageCoverageComplete: false`.
4. **Arm S `scikit-learn__scikit-learn-12682` raw `patchBytes` (`50,901,417 B`)**:
   - The solo agent created a `.venv/` inside the repo working directory, so raw `extractPatch` (`git add -A`) included 3,356 files (`50,901,417 B`) in `runs/s/scikit-learn__scikit-learn-12682/patch.diff` and `meta.json`.
   - The prediction submitted to Modal in `tier1-p2-s.jsonl` stripped `.venv/`, leaving the 4 actual repository files (`8,389 B`: `sklearn/decomposition/dict_learning.py`, `test_dict_learning.py`, `examples/decomposition/plot_sparse_coding.py`, `doc/whats_new/v0.22.rst`), which graded `resolved: true`. `instances-15.json` preserves `meta.json`'s raw `patchBytes` verbatim for script reproducibility.
5. **Arm C worktree merge friction & token outliers (`mwaskom__seaborn-3187`, `astropy__astropy-13398`)**:
   - `mwaskom__seaborn-3187` hit 6 `git/worktree-merge-conflict` events (`Changes not staged for commit` on the run branch) and an empty-diff escalation on the review-only `peer-review` item; it reached `finalized` and `PASS` via `patchSource: workdir` (`2,134 B`), at `21,812,359` tokens (362 model calls).
   - `astropy__astropy-13398` hit 3 `git/worktree-merge-conflict` events before merging cleanly to `branch` (`finalized`, `PASS`, `22,876,246` tokens, 382 model calls). Earlier in `runner.log`, `astropy__astropy-13398` Arm C aborted twice at the harness layer (a `.agentteam` gitignore failure in `extractPatch`, fixed in `0f0e737`, and a 22.25 s `exit=1` error) before this completed run.
6. **Harness `stallNudges` event-type mismatch**:
   - `meta.json` records `stallNudges: 0` across all 15 Arm C runs because `run-eval.mjs` filtered `watchdog/nudge` and `stall/nudge`, whereas `@local/dsh-agent-team-workflow` emits `member/stall-nudge`. Direct inspection of all 15 `state.json` event logs shows **1** `member/stall-nudge` event (`matplotlib__matplotlib-14623`); `instances-15.json` records both `metaStallNudges` and `eventStallNudges`.
7. **Arm S `django__django-10554` judge detail**:
   - `judge-15-s.json` records `resolved: false`, `patch_successfully_applied: false`, `infra_failure: false`. The underlying Modal log (`judge-logs/tier1-p1-s/django__django-10554/test_output.txt`) shows `git apply` succeeded cleanly and the test suite failed with `django.db.utils.DatabaseError: ORDER BY term does not match any column in the result set.` (`SWEBENCH_TEST_EXIT_CODE=1`), confirming a genuine patch failure.
8. **Token coverage accounting asymmetry**:
   - Arm S's `parseSoloUsageFromEvents` marks `usageCoverageComplete: true` whenever any per-step usage event appears in `events.ndjson` (including all 8 timed-out runs → `[15/15]`).
   - Arm C's `summarizeTeamState` requires `state.usage.coverage.complete === true`, which is written at finalize, so the 2 timed-out Arm C runs are excluded (`[13/15]`). Comparing unmatched `[15/15]` vs `[13/15]` medians must account for this asymmetry (see the paired 13-task check in §3).

## 6. Explicit Limits & Caveats

- **Small sample, single trial, single model**: 15 tasks (10 Tier-1, 5 Tier-2), 1 run per `(arm, instance_id)`, on one model route (`magpie` / `mistral/deepseek-v4-1-flash-1017`). Do not generalize exact percentages to the full 500-task SWE-bench Verified benchmark without larger runs.
- **20-minute wall-clock cap**: The `1200s` cap heavily constrained single-agent serial exploration on multi-file tasks (7/10 Arm S Tier-1 timeouts). Longer timeouts could raise Arm S resolve rates at higher token and wall-clock cost.
- **Verify-gated ADR-048 switches were inert**: Because `arm-c-default.yml` sets `gitVerifyCommands: []` and `integrationVerifyCommands: []` across heterogeneous Python repos, both fail-closed switches (`autoApproveLowRisk` and `earlyDownstreamStart`, ADR-048) never fired (0/15 runs). Only `reviewerFanout: 2` fired (10/15 runs). This run therefore evaluates multi-agent decomposition, worktree isolation, peer review, and reviewer fan-out — **not** host-verify-gated auto-approval or early downstream start.
- **Tier-2 fast path untested**: Arm P (`fastPath: true`) was not executed in `run-v1`; Arm C's higher median wall-clock on Tier-2 single-file tasks (`686.6s` vs `495.5s`) reflects full plan + review overhead.
- **Evidence class boundary (ADR-008)**: These are external-benchmark live-run numbers, not comparable with P6 Node-fixture live A/B numbers (`docs/evidence/live-p6/`) or structural CI bench gates (`docs/evidence/runtime-baseline.md`).
