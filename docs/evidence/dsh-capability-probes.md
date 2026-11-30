# DSH Host Capability Probes (v2.6)

Each probe runs against the **installed** DSH package, not a hand-written double, and records exactly what was observed. A probe that could not be completed in this environment is marked **未实测** — it is never reported as passing.

Environment for every run below:

| Item | Value |
|---|---|
| Date | 2026-11-30 |
| Host bundle | `/Applications/DSH NEXT.app/Contents/Resources/app` |
| Module | `@deepseek-ai/dsh-tools/lib/index.js` |
| Node | v22.14.0 |
| OS | darwin (Darwin 22.6.0) |
| Probe script | `scripts/dsh-capability-probe.mjs` |

Reproduce:

```bash
node scripts/dsh-capability-probe.mjs
```

The script resolves `DSH_TOOLS_PATH` first, then the DSH NEXT / DSH Desktop bundle paths. It exits `2` when no host module is installed and `1` when a probe fails.

## Probe-1 · `isConcurrencySafe`

**Question**: does the Host accept `isConcurrencySafe` on a tool definition, and how does it treat `true` / `false` / malformed arguments?

**Method**: build a tool through the Host's own `defineTool`, with `isConcurrencySafe: (args) => args?.action === 'list' || args?.action === 'read'`, then call the returned classifier with valid and invalid arguments.

**Observed output**:

```text
probe: parameters schema {"type":"object","properties":{"action":{"type":"string","enum":["list","read","write"]},"item_id":{"type":"string"}},"required":["action"]}
probe-1 isConcurrencySafe: {"validList":true,"validRead":true,"write":false,"invalidArgs":false,"accepted":true}
probe: PASS
```

| Check | Result |
|---|---|
| Field accepted and surfaced as a function | ✅ |
| `action: "list"` → concurrency-safe | ✅ `true` |
| `action: "read"` → concurrency-safe | ✅ `true` |
| `action: "write"` → exclusive | ✅ `false` |
| Invalid arguments (`action: "nope"`) | ✅ fail-closed `false` |

**Host source evidence** (`dsh-tools/lib/pipeline.js:286-292`): `executionMode` returns `{ kind: 'exclusive' }` when the classifier is absent or throws, and `{ kind: 'parallel' }` only for a strict `=== true`; `defineTool` wraps a user classifier so schema-invalid arguments return `false` before the user function runs (`dsh-tools/lib/index.js:348-354`).

**Conclusion**: **Pass**. Use `true` for always-read-only tools and argument-conditioned classifiers for mixed tools; an exception or malformed argument falls back to exclusive, so the classifier cannot widen concurrency by accident.

## Probe-2 · `presentCall` / `presentResult`

**Question**: does the Host accept both presenters, and does the returned value match the documented `ToolCallView` / `ToolResultView` union?

**Method**: attach `presentCall` returning `{ card: 'generic', title, kind: 'read' }` and `presentResult` returning `{ card: 'generic', title }`, call them through the Host's `defineTool` wrapper, and replay an obsolete argument shape.

**Observed output**:

```text
probe-2 presentation: {"call":{"card":"generic","title":"probe list","kind":"read"},"result":{"card":"generic","title":"probe done"},"callCardIsGeneric":true,"resultCardIsGeneric":true,"obsoleteArgsFallBackToUndefined":true}
probe: PASS
```

| Check | Result |
|---|---|
| `presentCall` value passes through unchanged | ✅ |
| `presentResult` value passes through unchanged | ✅ |
| Both use the tagged `card: 'generic'` form from `dsh-tools/src/presentation.ts` | ✅ |
| Schema-invalid / obsolete arguments fall back to `undefined` (generic card) | ✅ |

**Limitation**: the Web client deliberately ignores these values — `dsh-client-ui-tool/README.md` states “Host `presentCall` and `presentResult` values never enter the Client”. Rendering was therefore **not** exercised in a live DSH Desktop session in this environment. The probe validates the Host-side contract (acceptance, union shape, fail-soft replay), not the Desktop pixel output.

**Conclusion**: **Host-side Pass / Desktop rendering 未实测**. `richToolPresentation` ships **opt-in (`false`)** until a live Desktop session confirms the cards; enabling it is a one-line config change.

## Follow-ups gated on these probes

- Probe-1 passed → PR-4 declares `isConcurrencySafe` for the read-only tools.
- Probe-2 host-side passed, live rendering pending → PR-4 ships `richToolPresentation: false` with fail-open presenters (a throwing presenter is caught and degrades to the generic card).
- Probe-5 (`concludeTurn`/`inject`) is not run yet; it belongs to PR-6 and stays **未实测**.

## Probe-3 · `deferLoading`

**Question**: does the Host accept `deferLoading: true` and keep it through schema projection?

**Method**: build the same tool through the Host's `defineTool` with `deferLoading: true`, then run the Host's `projectToolSchema(tool, true)` and inspect the result.

**Observed output**:

```text
probe-3 deferLoading: {"accepted":true,"projected":true,"schemaOmitsDeferredFlag":true}
probe: PASS
```

| Check | Result |
|---|---|
| `defineTool` keeps `deferLoading` on the definition | ✅ |
| `projectToolSchema` emits `deferLoading: true` for the model-facing schema | ✅ |

**Host source evidence**: `ToolSchema.deferLoading?: true` is part of the documented schema (`docs/02` §A.2); `defineTool` only copies the flag when it is exactly `true` (`dsh-tools/lib/index.js:336`) and `projectToolSchema` forwards it (`:367-374`).

**Conclusion**: **Pass (host-side)**. Deferred tools can be registered once at install time without occupying the resident tool schema. Live model discovery of a deferred tool was not exercised in this environment, so `toolSurfaceStrategy` keeps `'stable'` as its default and `'defer'` stays opt-in until a real session confirms the Host loads cold tools on demand.

## Probe-4 · `projectContent` / `finalizeContent` and KV-cache prefix

**Question**: if a tool rewrites its result content via `projectContent` / `finalizeContent`, does that rewrite historical messages (breaking the KV-cache prefix), or only the result being produced?

**Method**: source-level trace of the installed pipeline (`dsh-tools/lib/pipeline.js`):

1. `execute()` captures the definition's projector/finalizer **before** dispatch (`pipeline.js:323-335`) and stores them on the execution token.
2. `complete()` applies the projector exactly once, at result completion (`:539-545`), then marks the projected result canonical with `markCanonical` before `postExecute`.
3. `finish()` applies `finalizeContent` once to the materialized result (`:560-584`).
4. No later code path re-runs a projector over earlier conversation messages; the projected content is materialized as the canonical result at creation time.

**Conclusion**: **Pass for creation-time compaction**. A tool may compact its own result before it enters history; that cannot rewrite an already-sent prefix. It is *not* a licence to mutate older message objects later — the run keeps all historical results immutable.

**Implication for PR-5**: `compactToolHistory` may replace an over-threshold result with a compact stub at creation time. The alternative (rewriting older results) remains forbidden. Live token savings are **not measured** here; this probe only establishes prefix safety.

## Follow-ups gated on Probe-5

- Probe-5 (`concludeTurn` / silent `inject`) belongs to PR-6 and stays **未实测**.
