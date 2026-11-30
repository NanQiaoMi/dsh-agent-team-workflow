# v2.6 live DSH A/B evidence

This directory holds **real** DSH Live Run A/B results for the v2.6–v3.0 optimization plan.
Structural bench numbers (`docs/evidence/runtime-baseline.md`) are a separate evidence class and must never be presented as live-run data (ADR-008).

## Evidence status

| Evidence | Status | File |
|---|---|---|
| Structural payload bench (real command output) | ✅ captured | [`bench-payloads.txt`](bench-payloads.txt) |
| Structural runtime bench (real command output) | ✅ captured | [`bench-runtime.txt`](bench-runtime.txt) |
| Three-package tests + architecture gate | ✅ captured | [`gates.txt`](gates.txt) |
| Real live-run token / wall-clock A/B | ⏳ pending | [`live-run-capture.md`](live-run-capture.md) |

> The structural files above are reproducible command output from `main` at `7e0f491`.
> They are **not** live-run data and must not be cited as token or wall-clock savings.
> The live A/B stays pending until six real DSH runs (3 before / 3 after) are archived here.

## What to collect

Run the same task, model, member count and verify commands twice in a real DSH Desktop session:

1. **Before** — the baseline deployment (v2.5 behavior, or the previous plugin build).
2. **After** — the optimized build.

Each run writes `.agentteam/teams/<team-id>/state.json` in its workspace. Copy (do not edit) the whole
`.agentteam` directory for each side into this folder, for example:

```
docs/evidence/live-v26/
├── before/
│   └── .agentteam/teams/<team-id>/state.json
├── after/
│   └── .agentteam/teams/<team-id>/state.json
└── ab-summary.md          # generated, not hand-written
```

Three runs per side (3v3) is the ADR-008 plan; the script accepts any count and reports `n`.

## Generate the comparison

From `packages/agent-team-workflow`:

```bash
node bench/summarize-ab-runs.mjs \
  --before ../../docs/evidence/live-v26/before \
  --after ../../docs/evidence/live-v26/after \
  --before-label v2.5 --after-label v2.6 \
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
- If a side has no runs yet, the summary says `n/a`; that is expected before the live A/B session and is
  not evidence of an improvement.
