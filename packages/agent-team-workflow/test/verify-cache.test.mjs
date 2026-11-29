/**
 * Tests for docs/43 Track A: content-addressed verification cache, command
 * dedupe, per-command timeouts, and the host/integration wiring.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveSettings } from '../lib/config.js'
import { gitVerify } from '../lib/git.js'
import { readCacheFile, verifyWithCache } from '../lib/verify-cache.js'
import { runHostVerifyIfEnabled } from '../lib/tools/execution-and-review.js'
import { runIntegrationVerify } from '../lib/worktree-manager.js'

function run(file, args, options = {}) {
  return new Promise((resolvePromise) => {
    execFile(file, args, { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', ...options }, (error, stdout, stderr) => {
      resolvePromise({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

async function gitRun(cwd, args) {
  const result = await run('git', args, { cwd })
  if (result.error) throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.error.message}`)
  return result.stdout
}

async function withRepo(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'verify-cache-test-'))
  const repo = join(dir, 'repo')
  try {
    await gitRun(dir, ['init', '-q', '-b', 'main', 'repo'])
    await gitRun(repo, ['config', 'user.email', 'verify-cache@example.test'])
    await gitRun(repo, ['config', 'user.name', 'Verify Cache Test'])
    await gitRun(repo, ['config', 'commit.gpgsign', 'false'])
    await writeFile(join(repo, 'README.md'), '# verify cache\n')
    await gitRun(repo, ['add', '.'])
    await gitRun(repo, ['commit', '-q', '-m', 'initial commit'])
    return await fn({ dir, repo })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** A command that appends one byte to a counter outside the repository. */
function countCommand(counter) {
  return `printf x >> ${JSON.stringify(counter)}`
}

async function countOf(file) {
  try {
    return (await readFile(file, 'utf8')).length
  } catch {
    return 0
  }
}

test('verification cache avoids a second execution for the same tree and command', () => {
  return withRepo(async ({ dir, repo }) => {
    const counter = join(dir, 'counter.log')
    const cacheFile = join(dir, 'cache.json')
    const command = countCommand(counter)

    const first = await verifyWithCache({ cwd: repo, commands: [command], cacheFile })
    assert.equal(first.ok, true)
    assert.equal(first.cacheHits, 0)
    assert.equal(await countOf(counter), 1)

    const second = await verifyWithCache({ cwd: repo, commands: [command], cacheFile })
    assert.equal(second.ok, true)
    assert.equal(second.cacheHits, 1)
    assert.equal(second.results[0].cached, true)
    assert.equal(await countOf(counter), 1, 'the cached command must not run again')
  })
})

test('verification cache misses after the tree changes', () => {
  return withRepo(async ({ dir, repo }) => {
    const counter = join(dir, 'counter.log')
    const cacheFile = join(dir, 'cache.json')
    const command = countCommand(counter)

    await verifyWithCache({ cwd: repo, commands: [command], cacheFile })
    await writeFile(join(repo, 'change.txt'), 'changed\n')
    await gitRun(repo, ['add', '.'])
    await gitRun(repo, ['commit', '-q', '-m', 'change tracked file'])

    const after = await verifyWithCache({ cwd: repo, commands: [command], cacheFile })
    assert.equal(after.cacheHits, 0)
    assert.equal(await countOf(counter), 2)
  })
})

test('failure results use the failure TTL and then expire', () => {
  return withRepo(async ({ dir, repo }) => {
    const counter = join(dir, 'counter.log')
    const cacheFile = join(dir, 'cache.json')
    const command = `${countCommand(counter)}; exit 7`
    let clock = 1000

    const first = await verifyWithCache({ cwd: repo, commands: [command], cacheFile, failureTtlMs: 1000, now: () => clock })
    assert.equal(first.ok, false)
    assert.equal(await countOf(counter), 1)

    const cached = await verifyWithCache({ cwd: repo, commands: [command], cacheFile, failureTtlMs: 1000, now: () => clock })
    assert.equal(cached.ok, false)
    assert.equal(cached.cacheHits, 1)
    assert.equal(await countOf(counter), 1)

    clock += 1001
    const expired = await verifyWithCache({ cwd: repo, commands: [command], cacheFile, failureTtlMs: 1000, now: () => clock })
    assert.equal(expired.cacheHits, 0)
    assert.equal(await countOf(counter), 2)
  })
})

test('a corrupt cache file fails open and is repaired', () => {
  return withRepo(async ({ dir, repo }) => {
    const counter = join(dir, 'counter.log')
    const cacheFile = join(dir, 'cache.json')
    await writeFile(cacheFile, '{not valid json')

    const result = await verifyWithCache({ cwd: repo, commands: [countCommand(counter)], cacheFile })
    assert.equal(result.ok, true)
    assert.equal(await countOf(counter), 1)

    const repaired = await readCacheFile(cacheFile)
    assert.equal(Object.keys(repaired.entries).length, 1)
  })
})

test('a dirty worktree is never cached', () => {
  return withRepo(async ({ dir, repo }) => {
    const counter = join(dir, 'counter.log')
    const cacheFile = join(dir, 'cache.json')
    const command = countCommand(counter)
    await writeFile(join(repo, 'untracked.txt'), 'dirty\n')

    const first = await verifyWithCache({ cwd: repo, commands: [command], cacheFile })
    assert.equal(first.cacheable, false)
    assert.equal(first.cacheHits, 0)
    assert.equal(await countOf(counter), 1)

    const second = await verifyWithCache({ cwd: repo, commands: [command], cacheFile })
    assert.equal(second.cacheable, false)
    assert.equal(second.cacheHits, 0)
    assert.equal(await countOf(counter), 2)
  })
})

test('gitVerify dedupes commands and honors object entries with allowedFailure', () => {
  return withRepo(async ({ repo }) => {
    const result = await gitVerify({
      cwd: repo,
      commands: ['printf one', 'printf one', { command: 'exit 9', allowedFailure: true }],
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.results.map((entry) => entry.command), ['printf one', 'exit 9'])
    assert.equal(result.results[1].exitCode, 9)
    assert.equal(result.results[1].allowedFailure, true)
  })
})

test('verify settings expose cache, timeout, and concurrency controls', () => {
  const settings = resolveSettings({
    verifyCache: false,
    verifyCacheTtlSeconds: 5,
    verifyFailureTtlSeconds: 1,
    verifyCacheMaxEntries: 3,
    hostVerifyTimeoutSeconds: 12,
    integrationVerifyTimeoutSeconds: 34,
    verifyCommandConcurrency: 2,
  })
  assert.equal(settings.verifyCache, false)
  assert.equal(settings.verifyCacheTtlSeconds, 5)
  assert.equal(settings.verifyFailureTtlSeconds, 1)
  assert.equal(settings.verifyCacheMaxEntries, 3)
  assert.equal(settings.hostVerifyTimeoutSeconds, 12)
  assert.equal(settings.integrationVerifyTimeoutSeconds, 34)
  assert.equal(settings.verifyCommandConcurrency, 2)
})

test('per-command timeoutSeconds overrides the global timeout', () => {
  return withRepo(async ({ repo }) => {
    const slow = await gitVerify({ cwd: repo, commands: [{ command: 'sleep 2', timeoutSeconds: 0.1 }], timeoutMs: 5000 })
    assert.equal(slow.ok, false)
    assert.equal(slow.results[0].exitCode, 124)
  })
})

test('host verification reuses the cache on the second report', () => {
  return withRepo(async ({ dir, repo }) => {
    const counter = join(dir, 'counter.log')
    const command = countCommand(counter)
    const settings = resolveSettings({ hostVerifyOnReport: true, gitVerifyCommands: [command], verifyCache: true })
    const snapshot = { settings }
    const item = { id: 'W1', git: { worktreePath: repo } }
    const cacheFile = join(dir, 'host-cache.json')

    const first = await runHostVerifyIfEnabled({ cwd: repo, snapshot, item, settings, now: '2026-11-29T00:00:00.000Z', toolName: 'test', cacheFile })
    assert.equal(first.cacheHits, 0)
    assert.equal(await countOf(counter), 1)

    const second = await runHostVerifyIfEnabled({ cwd: repo, snapshot, item, settings, now: '2026-11-29T00:00:00.000Z', toolName: 'test', cacheFile })
    assert.equal(second.cacheHits, 1)
    assert.equal(second.commands[0].cached, true)
    assert.equal(await countOf(counter), 1)
  })
})

test('integration verification reuses the run-branch cache across retries', () => {
  return withRepo(async ({ dir, repo }) => {
    const counter = join(dir, 'counter.log')
    const command = countCommand(counter)
    const settings = resolveSettings({ integrationVerifyCommands: [command], verifyCache: true })
    await gitRun(repo, ['branch', 'agentteam/test-run'])
    const state = {
      runId: 'integration-cache',
      teamId: 'team-test',
      git: { branch: 'agentteam/test-run' },
      settings,
    }
    const cacheFile = join(dir, 'integration-cache.json')

    const first = await runIntegrationVerify({ cwd: repo, state, cacheFile, timeoutMs: 30_000 })
    assert.equal(first.ok, true)
    assert.equal(first.cacheHits, 0)
    assert.equal(await countOf(counter), 1)

    const second = await runIntegrationVerify({ cwd: repo, state, cacheFile, timeoutMs: 30_000 })
    assert.equal(second.ok, true)
    assert.equal(second.cacheHits, 1)
    assert.equal(await countOf(counter), 1)
  })
})

test('integration verification does not cache a dirty main checkout', () => {
  return withRepo(async ({ dir, repo }) => {
    const counter = join(dir, 'counter.log')
    const command = countCommand(counter)
    const settings = resolveSettings({ integrationVerifyCommands: [command], verifyCache: true })
    await gitRun(repo, ['checkout', '-q', '-b', 'agentteam/dirty-run'])
    await writeFile(join(repo, 'untracked.txt'), 'dirty\n')
    const state = {
      runId: 'integration-dirty',
      teamId: 'team-test',
      git: { branch: 'agentteam/dirty-run' },
      settings,
    }
    const cacheFile = join(dir, 'integration-dirty-cache.json')

    const first = await runIntegrationVerify({ cwd: repo, state, cacheFile, timeoutMs: 30_000 })
    assert.equal(first.ok, true)
    assert.equal(first.cacheHits, 0)
    assert.equal(await countOf(counter), 1)

    const second = await runIntegrationVerify({ cwd: repo, state, cacheFile, timeoutMs: 30_000 })
    assert.equal(second.ok, true)
    assert.equal(second.cacheHits, 0)
    assert.equal(await countOf(counter), 2, 'dirty content must not be served from the run-branch cache')
  })
})
