# DSH live A/B summary (ADR-008)

Generated: 2026-12-01T17:14:46.362Z

- **v2.5 + subagent-API port (f8c9911)**: 3 run(s), 3 finalized, 0 unreadable file(s), **3 with incomplete token capture (token rows exclude them)**
- **v2.6 + subagent-API (2abbe68)**: 3 run(s), 3 finalized, 0 unreadable file(s), **3 with incomplete token capture (token rows exclude them)**

| Metric | Before median | After median | Before min–max | After min–max | Δ median |
| --- | ---: | ---: | ---: | ---: | ---: |
| Total tokens | n/a | n/a | n/a | n/a | n/a |
| Lead tokens | 426,634 | 788,702 | 371,328 – 576,817 | 479,980 – 885,358 | +84.9% ✗ |
| KV-cache hit ratio | n/a | n/a | n/a | n/a | n/a |
| Wall-clock duration | 158.6s | 196.4s | 132.7s – 173.4s | 131.3s – 264.8s | +23.8% ✗ |
| Σ implement time | 113.8s | 144.0s | 112.2s – 124.7s | 100.7s – 178.2s | +26.5% ✗ |
| Σ review time | 121.6s | 133.6s | 94.1s – 137.3s | 82.1s – 175.2s | +9.8% ✗ |
| Lead model calls | 20 | 28 | 20 – 25 | 20 – 35 | +40.0% ✗ |
| All model calls | 71 | 79 | 66 – 80 | 67 – 95 | +11.3% ✗ |
| Lead actions after finalize | 0 | 1 | 0 – 0 | 0 – 1 | n/a |
| First-pass approve rate | 100.0% | 100.0% | 100.0% – 100.0% | 66.7% – 100.0% | 0.0% |
| Stall nudges | 0 | 0 | 0 – 0 | 0 – 0 | n/a |
| Rework rounds | 0 | 0 | 0 – 0 | 0 – 1 | n/a |
| Verify-cache hit rate | 0.0% | 0.0% | 0.0% – 0.0% | 0.0% – 28.6% | n/a |

Notes:

- Medians and ranges come only from the state files on disk; a metric the runs do not record shows `n/a`, never `0`.
- `Total tokens` sums uncached input, output, cache-read and cache-write tokens from `state.usage.totals`, only for runs whose capture covers the Lead and every item owner/reviewer; partial captures show `n/a`.
- `Σ implement time` / `Σ review time` are rebuilt from the event log per item and summed across items (worker-time, not wall-clock).
- `Lead model calls` / `All model calls` come from the thinking-router snapshot (`state.usage.routing[*].calls`).
- `KV-cache hit ratio` is `cacheReadTokens / (cacheReadTokens + uncachedInputTokens + cacheWriteTokens)`.
- `First-pass approve rate` counts approved items with no change-requesting review round.
- `Verify-cache hit rate` is `verify/cache-hit` events over those plus host verify runs; runs that never verify show `n/a`.
- This file is generated from real DSH runs only. Structural bench numbers (`runtime-baseline.md`) are a separate evidence class (ADR-008).
