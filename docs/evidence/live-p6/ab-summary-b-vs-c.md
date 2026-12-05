# DSH live A/B summary (ADR-008)

Generated: 2026-12-05T04:42:30.410Z

- **B 默认**: 5 run(s), 5 finalized, 0 unreadable file(s)
- **C 激进**: 5 run(s), 5 finalized, 0 unreadable file(s)

| Metric | Before median | After median | Before min–max | After min–max | Δ median |
| --- | ---: | ---: | ---: | ---: | ---: |
| Total tokens | 1,555,319 | 1,061,951 | 1,341,698 – 3,001,133 | 1,035,563 – 4,070,281 | -31.7% ✓ |
| Lead tokens | 486,671 | 176,447 | 319,754 – 1,239,604 | 141,201 – 853,193 | -63.7% ✓ |
| KV-cache hit ratio | 88.3% | 86.5% | 85.4% – 93.2% | 84.5% – 90.5% | -2.0% ✗ |
| Wall-clock duration | 1110.4s | 721.4s | 801.3s – 1156.9s | 425.4s – 899.9s | -35.0% ✓ |
| Σ implement time | 694.6s | 420.0s | 444.7s – 965.1s | 270.4s – 626.3s | -39.5% ✓ |
| Σ review time | 448.3s | 372.9s | 237.2s – 1262.9s | 202.9s – 607.3s | -16.8% ✓ |
| Lead model calls | 18 | 9 | 14 – 38 | 8 – 28 | -50.0% ✓ |
| All model calls | 65 | 53 | 58 – 103 | 51 – 137 | -18.5% ✓ |
| Lead actions after finalize | 0 | 0 | 0 – 0 | 0 – 0 | n/a |
| First-pass approve rate | 100.0% | 100.0% | 100.0% – 100.0% | 66.7% – 100.0% | 0.0% |
| Stall nudges | 0 | 0 | 0 – 0 | 0 – 0 | n/a |
| Rework rounds | 0 | 0 | 0 – 0 | 0 – 1 | n/a |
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
