# DSH live A/B summary (ADR-008)

Generated: 2026-11-30T18:20:12.910Z

- **v2.5 + subagent-API port (f8c9911)**: 3 run(s), 3 finalized, 0 unreadable file(s)
- **v2.6 + subagent-API (2abbe68)**: 3 run(s), 3 finalized, 0 unreadable file(s)

| Metric | Before median | After median | Before min–max | After min–max | Δ median |
| --- | ---: | ---: | ---: | ---: | ---: |
| Total tokens | 1,183,206 | 788,702 | 987,525 – 1,407,167 | 710,777 – 885,358 | -33.3% ✓ |
| KV-cache hit ratio | 93.0% | 94.4% | 92.9% – 93.1% | 92.0% – 95.7% | +1.5% ✓ |
| Wall-clock duration | 158.6s | 196.4s | 132.7s – 173.4s | 131.3s – 264.8s | +23.8% ✗ |
| First-pass approve rate | 100.0% | 100.0% | 100.0% – 100.0% | 66.7% – 100.0% | 0.0% |
| Stall nudges | 0 | 0 | 0 – 0 | 0 – 0 | n/a |
| Rework rounds | 0 | 0 | 0 – 0 | 0 – 1 | n/a |
| Verify-cache hit rate | 0.0% | 0.0% | 0.0% – 0.0% | 0.0% – 28.6% | n/a |

Notes:

- Medians and ranges come only from the state files on disk; a metric the runs do not record shows `n/a`, never `0`.
- `Total tokens` sums uncached input, output, cache-read and cache-write tokens from `state.usage.totals`.
- `KV-cache hit ratio` is `cacheReadTokens / (cacheReadTokens + uncachedInputTokens + cacheWriteTokens)`.
- `First-pass approve rate` counts approved items with no change-requesting review round.
- `Verify-cache hit rate` is `verify/cache-hit` events over those plus host verify runs; runs that never verify show `n/a`.
- This file is generated from real DSH runs only. Structural bench numbers (`runtime-baseline.md`) are a separate evidence class (ADR-008).
