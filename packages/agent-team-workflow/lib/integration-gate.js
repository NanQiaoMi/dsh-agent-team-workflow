/**
 * Post-merge integration verification for the run branch (extracted from
 * `worktree-manager.js`, v2.6 PR-9A).
 */

import path from 'node:path'
import * as G from './git.js'
import { normalizeVerifyCommands } from './verify-command.js'
import { diagnoseFailureOutput } from './verify-diagnostics.js'
import { resolveTreeSha, secondsToMs, verifyWithCache } from './verify-cache.js'
import { discoverVerifyCommands } from './verify-discovery.js'
import { ensureExcludeAgentteam, execGitResult, readRunHeadSha } from './worktree-git.js'

/**
 * Normalize a `runIntegrationVerify` result into the persisted `state.integrationGate`
 * and `gate.integration` structure.
 */
export function toIntegrationGateRecord(integration) {
  return {
    pass: integration.ok === true,
    branch: integration.branch ?? null,
    runSha: integration.runSha ?? null,
    ranAt: integration.ranAt ?? new Date().toISOString(),
    durationMs: Number.isFinite(integration.durationMs) ? integration.durationMs : 0,
    results: Array.isArray(integration.results) ? integration.results : [],
    summary: integration.summary ?? null,
    cacheHits: Number.isFinite(integration.cacheHits) ? integration.cacheHits : 0,
    treeSha: integration.treeSha ?? null,
    ...(typeof integration.verifySource === 'string' && integration.verifySource.length > 0 ? { verifySource: integration.verifySource } : {}),
    ...(integration.itemsSignature ? { itemsSignature: integration.itemsSignature } : {}),
  }
}

/**
 * Run post-merge integration verification commands against the run branch (using
 * an isolated detached temporary worktree when the main checkout is on another branch).
 *
 * Results are cached by the run branch's tree SHA and the main workspace path,
 * not the ephemeral temporary worktree, so retrying finalize does not re-run
 * commands that already passed on the same committed content.
 *
 * @param options - `{ cwd, state, timeoutMs?, cacheFile?, signal?, probeExecutable? }`
 * @returns `{ ok, skipped, branch, runSha?, treeSha?, cacheHits, ranAt?, durationMs?, results, verifySource, error?, summary? }`
 */
export async function runIntegrationVerify({ cwd, state, timeoutMs = null, cacheFile = null, signal = null, probeExecutable = null } = {}) {
  const settings = state?.settings ?? {}
  let commands = normalizeVerifyCommands(settings.integrationVerifyCommands)
  let verifySource = commands.length > 0 ? 'configured' : 'none'
  const runBranch = typeof state?.git?.branch === 'string' && state.git.branch.length > 0 ? state.git.branch : null

  if (commands.length === 0 && settings.autoDiscoverIntegrationVerify === true) {
    const frozenGitCommands = normalizeVerifyCommands(settings.gitVerifyCommands)
    if (frozenGitCommands.length > 0) {
      commands = frozenGitCommands
      verifySource = 'auto-discovered'
    } else if (typeof cwd === 'string' && cwd.length > 0) {
      const discovered = await discoverVerifyCommands(
        cwd,
        typeof probeExecutable === 'function' ? { probeExecutable } : undefined,
      )
      const discoveredCommands = normalizeVerifyCommands(discovered?.commands)
      if (discoveredCommands.length > 0) {
        commands = discoveredCommands
        verifySource = 'auto-discovered'
      }
    }
  }

  if (commands.length === 0) {
    return { ok: true, skipped: true, branch: runBranch, commands: [], results: [], cacheHits: 0, treeSha: null, verifySource }
  }
  if (typeof cwd !== 'string' || cwd.length === 0) {
    return {
      ok: false,
      skipped: false,
      branch: runBranch,
      runSha: null,
      treeSha: null,
      ranAt: new Date().toISOString(),
      durationMs: 0,
      results: [],
      cacheHits: 0,
      verifySource,
      error: 'integration verification requires a workspace cwd',
      summary: 'integration verification requires a workspace cwd',
    }
  }

  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : secondsToMs(settings.integrationVerifyTimeoutSeconds, 900_000)
  const runSha = await readRunHeadSha(cwd, runBranch)
  const treeSha = runSha === null ? null : await resolveTreeSha(cwd, runSha)
  const startedAt = Date.now()
  let verifyCwd = cwd
  let tempWorktreeRel = null
  // The cache key is only trustworthy when we verify runSha in a detached
  // worktree, or when the main checkout is actually on runBranch. If git
  // status fails, run the commands but do not read or write the cache.
  let cacheKeyValid = runBranch === null
  let allowDirty = false

  if (runBranch !== null) {
    const status = await G.gitStatus({ cwd })
    if (status.ok && status.branch === runBranch) cacheKeyValid = true
    if (status.ok && status.branch !== runBranch) {
      await ensureExcludeAgentteam(status, cwd)
      const safeRunId = String(state?.runId ?? 'run').replace(/[^A-Za-z0-9._-]+/g, '-')
      tempWorktreeRel = `.agentteam/worktrees/${safeRunId}/__integration__-${Date.now()}`
      const added = await execGitResult(cwd, ['worktree', 'add', '--detach', tempWorktreeRel, runBranch])
      if (added.exitCode !== 0) {
        const errMsg = (added.stderr || added.stdout || 'git worktree add --detach failed').trim()
        return {
          ok: false,
          skipped: false,
          branch: runBranch,
          runSha,
          treeSha,
          ranAt: new Date().toISOString(),
          durationMs: Date.now() - startedAt,
          results: [],
          cacheHits: 0,
          verifySource,
          error: errMsg,
          summary: errMsg,
        }
      }
      verifyCwd = path.resolve(cwd, tempWorktreeRel)
      cacheKeyValid = true
      allowDirty = true
    }
  }

  try {
    const verified = await verifyWithCache({
      cwd: verifyCwd,
      commands,
      timeoutMs: effectiveTimeoutMs,
      concurrency: settings.verifyCommandConcurrency ?? 1,
      cacheFile,
      cacheEnabled: settings.verifyCache !== false && cacheKeyValid,
      successTtlMs: secondsToMs(settings.verifyCacheTtlSeconds, 1_800_000),
      failureTtlMs: secondsToMs(settings.verifyFailureTtlSeconds, 60_000),
      maxEntries: settings.verifyCacheMaxEntries ?? 200,
      treeSha,
      keyCwd: cwd,
      allowDirty,
      diagnostics: settings.structuredFailureDiagnostics !== false,
      signal,
    })
    const durationMs = Date.now() - startedAt
    const ranAt = new Date().toISOString()
    const results = Array.isArray(verified.results) ? verified.results : []
    const cacheHits = Number.isFinite(verified.cacheHits) ? verified.cacheHits : 0
    const verifiedTreeSha = verified.treeSha ?? treeSha
    if (verified.ok === true) {
      return { ok: true, skipped: false, branch: runBranch, runSha, treeSha: verifiedTreeSha, ranAt, durationMs, results, cacheHits, verifySource }
    }
    const failing = results.filter((r) => r.exitCode !== 0 && r.allowedFailure !== true)
    const summary = failing.length > 0
      ? failing
          .map((r) => {
            const raw = String(r.outputTail ?? '')
            const excerpt = (settings.structuredFailureDiagnostics !== false
              ? diagnoseFailureOutput(raw, { max: 500 })
              : raw.slice(-500)).trim()
            return excerpt.length > 0 ? `${r.command} (exit ${r.exitCode}): ${excerpt}` : `${r.command} (exit ${r.exitCode})`
          })
          .join('; ')
      : (verified.error ?? 'integration verification failed')
    return {
      ok: false,
      skipped: false,
      branch: runBranch,
      runSha,
      treeSha: verifiedTreeSha,
      ranAt,
      durationMs,
      results,
      cacheHits,
      verifySource,
      error: verified.error ?? summary,
      summary,
    }
  } finally {
    if (tempWorktreeRel !== null) {
      await execGitResult(cwd, ['worktree', 'remove', '--force', tempWorktreeRel]).catch(() => {})
    }
  }
}
