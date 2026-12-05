# DSH live A/B summary (ADR-008)

Generated: 2026-12-05T04:42:30.060Z

- **A 基线**: 5 run(s), 5 finalized, 0 unreadable file(s)
- **B 默认**: 5 run(s), 5 finalized, 0 unreadable file(s)

| Metric | Before median | After median | Before min–max | After min–max | Δ median |
| --- | ---: | ---: | ---: | ---: | ---: |
| Total tokens | 1,811,639 | 1,555,319 | 1,600,497 – 2,510,500 | 1,341,698 – 3,001,133 | -14.1% ✓ |
| Lead tokens | 561,007 | 486,671 | 511,488 – 873,562 | 319,754 – 1,239,604 | -13.3% ✓ |
| KV-cache hit ratio | 88.8% | 88.3% | 87.6% – 90.6% | 85.4% – 93.2% | -0.6% ✗ |
| Wall-clock duration | 1113.3s | 1110.4s | 1048.8s – 1367.8s | 801.3s – 1156.9s | -0.3% ✓ |
| Σ implement time | 737.5s | 694.6s | 335.2s – 1150.2s | 444.7s – 965.1s | -5.8% ✓ |
| Σ review time | 524.1s | 448.3s | 391.4s – 1179.9s | 237.2s – 1262.9s | -14.5% ✓ |
| Lead model calls | 19 | 18 | 19 – 26 | 14 – 38 | -5.3% ✓ |
| All model calls | 70 | 65 | 65 – 84 | 58 – 103 | -7.1% ✓ |
| Lead actions after finalize | 0 | 0 | 0 – 0 | 0 – 0 | n/a |
| First-pass approve rate | 100.0% | 100.0% | 66.7% – 100.0% | 100.0% – 100.0% | 0.0% |
| Stall nudges | 0 | 0 | 0 – 1 | 0 – 0 | n/a |
| Rework rounds | 0 | 0 | 0 – 1 | 0 – 0 | n/a |
| Verify-cache hit rate | 25.0% | 25.0% | 0.0% – 25.0% | 0.0% – 25.0% | 0.0% |

Notes:

- Medians and ranges come only from the state files on disk; a metric the runs do not record shows `n/a`, never `0`.
- `Total tokens` sums uncached input, output, cache-read and cache-write tokens from `state.usage.totals`, only for runs whose capture covers the Lead and every item owner/reviewer; partial captures show `n/a`.
- `Σ implement time` / `Σ review time` are rebuilt from the event log per item and summed across items (worker-time, not wall-clock).
- `Lead model calls` / `All model calls` come from the thinking-router snapshot (`state.usage.routing[*].calls`).
- `KV-cache hit ratio` is `cacheReadTokens / (cacheReadTokens + uncachedInputTokens + cacheWriteTokens)`.
- `First-pass approve rate` counts approved items with no change-requesting review round.
- `Verify-cache hit rate` is `verify/cache-hit` events over those plus host verify runs; runs that never verify show `n/a`.
- This file is generated from real DSH runs only. Structural bench numbers (`runtime-baseline.md`) are a separate evidence class (ADR-008).
