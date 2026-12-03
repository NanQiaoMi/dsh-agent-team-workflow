# v2.6 live DSH A/B evidence

This directory holds **real** DSH Live Run A/B results for the v2.6–v3.0 optimization plan.
Structural bench numbers (`docs/evidence/runtime-baseline.md`) are a separate evidence class and must never be presented as live-run data (ADR-008).

## Evidence status

| Evidence | Status | File |
|---|---|---|
| Structural payload bench (real command output) | ✅ captured | [`bench-payloads.txt`](bench-payloads.txt) |
| Structural runtime bench (real command output) | ✅ captured | [`bench-runtime.txt`](bench-runtime.txt) |
| Three-package tests + architecture gate | ✅ captured | [`gates.txt`](gates.txt) |
| Real live-run token / wall-clock A/B (3 before / 3 after) | ✅ captured 2026-12-01 | [`ab-summary.md`](ab-summary.md), [`runs/`](runs/) |

> The structural files above are reproducible command output from `main` at `7e0f491`.
> They are **not** live-run data and must not be cited as token or wall-clock savings.

## Captured A/B (2026-12-01)

Generated table: [`ab-summary.md`](ab-summary.md) (produced by `bench/summarize-ab-runs.mjs`, never hand-written).
Raw boards and metadata: [`runs/`](runs/); summarizer inputs: [`before/`](before/) and [`after/`](after/).

| Item | Value |
|---|---|
| Before arm | v2.5 `6d6364f` + subagent-Team-API migration only, at `bench/v25-api-port` `f8c9911` (`/tmp/ab-before-src`) |
| After arm | `origin/main` `2abbe68` (v2.6 PRs + subagent-Team-API migration) |
| DSH | Desktop `2.0.24-next` (`dsh 0.2.2-rc.5`), embedded Node `v24.21.0` |
| Model route | magpie gateway `mistral/deepseek-v4-1-flash-1017`, thinking `auto` / bias `low` |
| Fixture | fixed Node ESM project, commit `17ee30a`; 3 items (`fix-normalize`, `add-summarize`, `docs-api`), 2 workers + 1 reviewer |
| Fixed task / overlay | archived beside each run as `task.txt` and `overlay.yml` |
| Settings | `gitEnabled: true`, `worktreeIsolation: parallel`, `defaultReviewDepth: standard`, `maxReviewRounds: 2`, verify + integration verify `node --test test/*.test.mjs` |
| Runs | `before-1/2/3`, `after-1/2b/3` — all 6 reached `finalized` with 3/3 approved items |

### Why the before arm is a ported baseline

The capture protocol's literal before commit (`6d6364f`) cannot load on the installed DSH: Agent Teams moved to the
subagent runtime (`ctx.subagents`), and the pre-migration `ctx.agentTeams` roster API no longer exists. The before arm
is therefore `6d6364f` plus **only** the migration from PR #47, kept in a separate worktree. It contains no v2.6
cache/concurrency/prompt/orchestration optimization.

One baseline-only port fix was required: on the new runtime an Agent is announced before its subagent activation is
resident, so `tryMembership` could miss late-spawned or resumed members at `agent/created`. The baseline keeps v2.5's
dynamic role scoping but adds the same status-transition retry the migration added. This is a migration fix, not a v2.6
optimization; without it the baseline's reviewer never received `team_flow_review_submit` and the run needed Lead
overrides.

### Correction (2026-12-02, ADR-026): the token rows below are invalid

None of the six runs captured every member's tokens: `state.usage` was read at gate/finalize time from members whose
session was still live, so members that had already finished were silently dropped (every before run misses
`worker-b`; `after-1` and `after-3` recorded only `lead`). The "−33.3% total tokens" headline therefore compares
different sets of members and must not be cited. Re-running the summarizer with the P0 coverage check
([`ab-summary-p0-recheck.md`](ab-summary-p0-recheck.md)) excludes every partial capture from the token rows. The only
token row both arms recorded fully is the Lead's own, and it went **up**: median 426,634 → 788,702 (+84.9%); Lead
model calls went 20 → 28. Wall-clock (+23.8%) is unaffected by the capture bug. A new capture under ADR-026 is required
before any token claim (see `live-run-capture.md` §8).

### Original reading of the numbers (superseded for tokens)

The generated summary is the authority. Headline medians from this capture:

- Total tokens: **1,183,206 → 788,702** (−33.3%)
- KV-cache hit ratio: **93.0% → 94.4%** (+1.5 pp)
- Wall-clock: **158.6s → 196.4s** (+23.8%; after range 131.3–264.8s vs before 132.7–173.4s)

Token and cache results move in the intended direction. Wall-clock did **not** improve in this sample: one after run
spent a fourth review round and a longer Lead cycle (`after-3`, 264.8s), while the other two after runs were 131–196s.
With n=3 this is noise, not a regression claim; do not cite wall-clock as an improvement from this capture.
First-pass approve rate was 100% before / 100% median after (one after run had `approve_with_nits` verdicts), and
verify-cache hits appeared only in one after run (28.6%). Stall nudges were 0 on both sides; rework rounds were 0
median, with one after run recording a single round.

### Capture anomalies (kept, not counted)

- `runs/after-2-attempt1/` — harness fault: the driver passed a symlinked (`/tmp/...`) `--add-dir` grant, which the
  DSH sandbox rejects with *"use the physical directory path"*. Both workers were blocked before any write; the run
  ended in `reviewing` with two resolved environment escalations and two arbitration escalations. It was rerun as
  `after-2b` with the physical path and is **excluded** from the 3-run comparison. See its `FAILED.md`.
- An earlier before-arm validation run (not archived) exposed the missing install-retry described above; the fixed
  baseline was validated before the three captured runs.
- `after-1` accepted reviewer nits via explicit Lead gate overrides (no waived failures); this is the workflow's
  documented nit path, not a failed gate.

## Reproduce

From `packages/agent-team-workflow`:

```bash
node bench/summarize-ab-runs.mjs \
  --before ../../docs/evidence/live-v26/before \
  --after ../../docs/evidence/live-v26/after \
  --before-label "v2.5 + subagent-API port (f8c9911)" \
  --after-label "v2.6 + subagent-API (2abbe68)" \
  --out ../../docs/evidence/live-v26/ab-summary.md
```

Add `--json` to print the structured report instead of Markdown.

## What the table reports

| Metric | Source in `state.json` |
| --- | --- |
| Total tokens | `usage.totals` (uncached input + output + cache read + cache write) |
| KV-cache hit ratio | `cacheRead / (cacheRead + uncachedInput + cacheWrite)` |
| Wall-clock duration | `finalizedAt` minus `createdAt` |
| First-pass approve rate | approved items with no change-requesting review round |
| Stall nudges | `member/stall-nudge` events |
| Rework rounds | change-requesting submitted reviews |
| Verify-cache hit rate | `verify/cache-hit` events over those plus `git/host-verified` runs |

For every metric the script prints the **median** and **min–max** per side, plus the median delta and
whether it moved in the desired direction (✓/✗). A metric a run does not record is `n/a` — never `0`.

## Rules

- Only commit data produced by real DSH runs. Never hand-edit a `state.json` or invent numbers.
- Keep a short note next to the data (date, DSH version, model, task) so the conditions are reproducible.
- Never present structural bench numbers as live-run results, or vice versa (ADR-008).
- Keep failed runs and explain them; do not silently drop a sample from the archive.
