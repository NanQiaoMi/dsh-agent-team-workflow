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
- Probe-3/4 (deferLoading, tool-history projection) and Probe-5 (`concludeTurn`/`inject`) are not run yet; they belong to PR-5/PR-6 and stay **未实测**.
