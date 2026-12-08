/**
 * Host-side verification on `team_flow_report` (docs/43, `hostVerifyOnReport`).
 *
 * Runs the configured verify commands in the item's worktree, attaches a
 * tamper-proof snapshot to the report, and — when the commands fail and the
 * run requires a passing pre-report check — throws a validation error that
 * keeps the failing lines of the output (PR-7 structured diagnostics).
 */

import { secondsToMs, verifyWithCache } from './verify-cache.js'
import { diagnoseFailureOutput } from './verify-diagnostics.js'
import { clip, formatToolValidationError, readHeadSha } from './tools/shared.js'

export async function runHostVerifyIfEnabled({ cwd, snapshot, item, settings, now, toolName, allowDeviation = false, cacheFile = null, signal = null }) {
  const effective = snapshot?.settings ?? settings ?? {}
  const pick = (key, fallback) => (effective?.[key] !== undefined ? effective[key] : settings?.[key] !== undefined ? settings[key] : fallback)
  const hostVerifyEnabled = pick('hostVerifyOnReport', true)
  const verifyCommands = pick('gitVerifyCommands', [])
  if (hostVerifyEnabled === false || !Array.isArray(verifyCommands) || verifyCommands.length === 0) return null
  const verifyCwd = item.git?.worktreePath || cwd
  const sha = await readHeadSha(verifyCwd)
  const diagnostics = pick('structuredFailureDiagnostics', true) !== false
  const verified = await verifyWithCache({
    cwd: verifyCwd,
    keyCwd: cwd || verifyCwd,
    commands: verifyCommands,
    timeoutMs: secondsToMs(pick('hostVerifyTimeoutSeconds', 600), 600_000),
    concurrency: pick('verifyCommandConcurrency', 1),
    cacheFile,
    cacheEnabled: pick('verifyCache', true) !== false,
    successTtlMs: secondsToMs(pick('verifyCacheTtlSeconds', 1800), 1_800_000),
    failureTtlMs: secondsToMs(pick('verifyFailureTtlSeconds', 60), 60_000),
    maxEntries: pick('verifyCacheMaxEntries', 200),
    diagnostics,
    signal,
  })
  if (verified.aborted === true) throw Object.assign(new Error('host verification aborted'), { code: 'ABORT_ERR' })
  const hostVerified = {
    ok: verified.ok === true,
    sha,
    cwd: verifyCwd,
    capturedAt: now,
    cacheHits: Number.isFinite(verified.cacheHits) ? verified.cacheHits : 0,
    treeSha: verified.treeSha ?? null,
    commands: (verified.results ?? []).map((r) => ({
      command: r.command,
      exitCode: r.exitCode,
      outputTail: clip(String(r.outputTail ?? ''), 300),
      ...(r.allowedFailure === true ? { allowedFailure: true } : {}),
      ...(r.cached === true ? { cached: true, cachedAt: r.cachedAt ?? null } : {}),
    })),
  }
  if (!hostVerified.ok && pick('preReportCheck', true) !== false && !allowDeviation) {
    const failing = hostVerified.commands.filter((c) => c.exitCode !== 0)
    // Keep the assertion, not just the last characters of the log (PR-7).
    const detail = (verified.results ?? [])
      .filter((r) => r.exitCode !== 0 && r.allowedFailure !== true)
      .slice(0, 2)
      .map((r) => {
        const raw = String(r.outputTail ?? '')
        const excerpt = diagnostics ? diagnoseFailureOutput(raw, { max: 500 }) : clip(raw, 500)
        return excerpt.length > 0 ? `"${r.command}" (exit ${r.exitCode}):\n${excerpt}` : `"${r.command}" (exit ${r.exitCode})`
      })
      .join('\n')
    const summary = failing.length > 0
      ? (detail.length > 0 ? detail : failing.map((c) => `"${c.command}" (exit ${c.exitCode})`).join(', '))
      : (verified.error ?? 'verification command failed')
    throw new Error(
      formatToolValidationError({
        tool: toolName,
        reason: `host verification failed: ${summary}`,
        missing: ['passing verification commands'],
        example: `Fix the failing command(s) in your workspace and re-run ${toolName}.`,
      }),
    )
  }
  return hostVerified
}
