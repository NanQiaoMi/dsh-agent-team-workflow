# DSH live A/B summary (ADR-008)

Generated: 2026-12-05T04:42:30.257Z

- **A 基线**: 5 run(s), 5 finalized, 0 unreadable file(s)
- **C 激进**: 5 run(s), 5 finalized, 0 unreadable file(s)

| Metric | Before median | After median | Before min–max | After min–max | Δ median |
| --- | ---: | ---: | ---: | ---: | ---: |
| Total tokens | 1,811,639 | 1,061,951 | 1,600,497 – 2,510,500 | 1,035,563 – 4,070,281 | -41.4% ✓ |
| Lead tokens | 561,007 | 176,447 | 511,488 – 873,562 | 141,201 – 853,193 | -68.5% ✓ |
| KV-cache hit ratio | 88.8% | 86.5% | 87.6% – 90.6% | 84.5% – 90.5% | -2.6% ✗ |
| Wall-clock duration | 1113.3s | 721.4s | 1048.8s – 1367.8s | 425.4s – 899.9s | -35.2% ✓ |
| Σ implement time | 737.5s | 420.0s | 335.2s – 1150.2s | 270.4s – 626.3s | -43.1% ✓ |
| Σ review time | 524.1s | 372.9s | 391.4s – 1179.9s | 202.9s – 607.3s | -28.9% ✓ |
| Lead model calls | 19 | 9 | 19 – 26 | 8 – 28 | -52.6% ✓ |
| All model calls | 70 | 53 | 65 – 84 | 51 – 137 | -24.3% ✓ |
| Lead actions after finalize | 0 | 0 | 0 – 0 | 0 – 0 | n/a |
| First-pass approve rate | 100.0% | 100.0% | 66.7% – 100.0% | 66.7% – 100.0% | 0.0% |
| Stall nudges | 0 | 0 | 0 – 1 | 0 – 0 | n/a |
| Rework rounds | 0 | 0 | 0 – 1 | 0 – 1 | n/a |
| Verify-cache hit rate | 25.0% | 25.0% | 0.0% – 25.0% | 0.0% – 37.5% | 0.0% |

Notes:

- Medians and ranges come only from the state files on disk; a metric the runs do not record shows `n/a`, never `0`.
- `Total tokens` sums uncached input, output, cache-read and cache-write tokens from `state.usage.totals`, only for runs whose capture covers the Lead and every item owner/reviewer; partial captures show `n/a`.
- `Σ implement time` / `Σ review time` are rebuilt from the event log per item and summed across items (worker-time, not wall-clock).
- `Lead model calls` / `All model calls` come from the thinking-router snapshot (`state.usage.routing[*].calls`).
- `KV-cache hit ratio` is `cacheReadTokens / (cacheReadTokens + uncachedInputTokens + cacheWriteTokens)`.
- `First-pass approve rate` counts approved items with no change-requesting review round.
- `Verify-cache hit rate` is `verify/cache-hit` events over those plus host verify runs; runs that never verify show `n/a`.
- This file is generated from real DSH runs only. Structural bench numbers (`runtime-baseline.md`) are a separate evidence class (ADR-008).
