/**
 * Route-level ETag / 304 regressions for the snapshot endpoint.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { runGit } from '../lib/git-engine.js'

async function createRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-gg-route-'))
  await runGit(['init', '-q'], dir)
  await runGit(['config', 'user.email', 'test@example.com'], dir)
  await runGit(['config', 'user.name', 'Test'], dir)
  await writeFile(join(dir, 'file.txt'), 'one\n')
  await runGit(['add', 'file.txt'], dir)
  await runGit(['commit', '-q', '-m', 'initial'], dir)
  return dir
}

function createMockContext(dir) {
  const routes = []
  const ctx = {
    inject(_deps, cb) {
      cb(ctx)
    },
    connection: {
      fetch: {
        register(route) {
          routes.push(route)
          return () => {
            const index = routes.indexOf(route)
            if (index !== -1) routes.splice(index, 1)
          }
        },
      },
    },
    tools: { register: () => () => {} },
    systemPrompt: {
      getSectionOrder: () => 9800,
      section: () => () => {},
    },
    agents: { get: () => null, list: () => [] },
    workingDirectory: { ensure: async () => dir },
    effect(fn) {
      return fn()
    },
  }
  return { ctx, routes }
}

test('snapshot route returns an ETag and answers If-None-Match with 304', async () => {
  const dir = await createRepo()
  try {
    const { ctx, routes } = createMockContext(dir)
    apply(ctx, { enableCache: true, cacheTtlMs: 0 })
    assert.equal(routes.length, 1)

    const url = `http://gitgraph.invalid/api/git-graph.snapshot?cwd=${encodeURIComponent(dir)}&limit=5`
    const first = await routes[0].fetch(new Request(url))
    assert.equal(first.status, 200)
    const etag = first.headers.get('etag')
    assert.match(etag, /^"[0-9a-f]{32}"$/)
    assert.equal(first.headers.get('cache-control'), 'no-store')
    const body = await first.json()
    assert.equal(body.isGitRepo, true)

    const second = await routes[0].fetch(new Request(url, { headers: { 'if-none-match': etag } }))
    assert.equal(second.status, 304)
    assert.equal(second.headers.get('etag'), etag)
    assert.equal(await second.text(), '', '304 must have no body')

    const weak = await routes[0].fetch(new Request(url, { headers: { 'if-none-match': `W/${etag}` } }))
    assert.equal(weak.status, 304, 'weak validators compare by opaque tag')

    // A working-tree change must produce a fresh ETag and a 200 body.
    await writeFile(join(dir, 'untracked.txt'), 'new\n')
    const changed = await routes[0].fetch(new Request(url, { headers: { 'if-none-match': etag } }))
    assert.equal(changed.status, 200)
    assert.notEqual(changed.headers.get('etag'), etag)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('commit inspection route still returns details without an ETag', async () => {
  const dir = await createRepo()
  try {
    const { ctx, routes } = createMockContext(dir)
    apply(ctx, {})
    const log = await runGit(['rev-parse', 'HEAD'], dir)
    const hash = log.stdout.trim()
    const url = `http://gitgraph.invalid/api/git-graph.snapshot?cwd=${encodeURIComponent(dir)}&commit=${hash}`
    const response = await routes[0].fetch(new Request(url))
    assert.equal(response.status, 200)
    const details = await response.json()
    assert.equal(details.ok, true)
    assert.equal(details.hash, hash)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
