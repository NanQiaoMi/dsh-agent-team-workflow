/**
 * Route `?cwd=` workspace boundary enforcement tests.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { clearGitSnapshotCache, runGit } from '../lib/git-engine.js'
import { isPathWithin, registerGitGraphRoute } from '../lib/route.js'

async function createRepo(prefix = 'dsh-gg-boundary-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  await runGit(['init', '-q'], dir)
  await runGit(['config', 'user.email', 'test@example.com'], dir)
  await runGit(['config', 'user.name', 'Test'], dir)
  await writeFile(join(dir, 'file.txt'), 'one\n')
  await runGit(['add', 'file.txt'], dir)
  await runGit(['commit', '-q', '-m', 'initial'], dir)
  return dir
}

function mountRoute({ workspaceDir, sessionId = 'session-1', config = {} }) {
  const routes = []
  const agent = { id: sessionId }
  const connection = {
    fetch: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
  }
  const ctx = {
    agents: {
      get: (id) => (id === sessionId ? agent : null),
      list: () => [agent],
    },
    workingDirectory: {
      ensure: async () => workspaceDir,
    },
  }
  registerGitGraphRoute({ connection, ctx, config })
  assert.equal(routes.length, 1)
  return routes[0]
}

test('isPathWithin enforces path-segment boundaries rather than naive prefix matching', () => {
  assert.equal(isPathWithin('/tmp/repo', '/tmp/repo'), true)
  assert.equal(isPathWithin('/tmp/repo/sub/dir', '/tmp/repo'), true)
  assert.equal(isPathWithin('/tmp/repo/..dotdir', '/tmp/repo'), true)
  assert.equal(isPathWithin('/tmp/repo-evil', '/tmp/repo'), false)
  assert.equal(isPathWithin('/tmp/repo-evil/sub', '/tmp/repo'), false)
  assert.equal(isPathWithin('/tmp', '/tmp/repo'), false)
  assert.equal(isPathWithin('/etc', '/tmp/repo'), false)
})

test('snapshot route allows workspace root, subdirectories, and registered worktrees, and rejects external paths', async () => {
  clearGitSnapshotCache()
  const repo = await createRepo('dsh-gg-ws-')
  const siblingEvil = `${repo}-evil`
  const wtPath = `${repo}-wt-1`
  const unrelatedRepo = await createRepo('dsh-gg-other-')
  const subDir = join(repo, 'packages', 'sub')
  const wtSubDir = join(wtPath, 'nested')
  const escapeLink = join(repo, 'escape-link')

  try {
    await mkdir(subDir, { recursive: true })
    await mkdir(siblingEvil, { recursive: true })
    await runGit(['init', '-q'], siblingEvil)
    await runGit(['worktree', 'add', '-q', '-b', 'agentteam-wt/run-1/W1', wtPath], repo)
    await mkdir(wtSubDir, { recursive: true })
    await symlink(siblingEvil, escapeLink)

    const headHash = (await runGit(['rev-parse', 'HEAD'], repo)).stdout.trim()
    const route = mountRoute({ workspaceDir: repo, config: { enableCache: false } })
    const call = (query) => route.fetch(new Request(`http://gitgraph.invalid/api/git-graph.snapshot?session=session-1${query}`))

    // Allowed: workspace root (omitted & explicit)
    const defaultRes = await call('')
    assert.equal(defaultRes.status, 200)
    assert.equal((await defaultRes.json()).isGitRepo, true)

    const rootRes = await call(`&cwd=${encodeURIComponent(repo)}`)
    assert.equal(rootRes.status, 200)
    assert.equal((await rootRes.json()).isGitRepo, true)

    // Allowed: subdirectory inside workspace
    const subRes = await call(`&cwd=${encodeURIComponent(subDir)}`)
    assert.equal(subRes.status, 200)
    assert.equal((await subRes.json()).isGitRepo, true)

    // Allowed: registered linked git worktree and its subdirectory
    const wtRes = await call(`&cwd=${encodeURIComponent(wtPath)}`)
    assert.equal(wtRes.status, 200)
    const wtBody = await wtRes.json()
    assert.equal(wtBody.isGitRepo, true)
    assert.equal(wtBody.status.headBranch, 'agentteam-wt/run-1/W1')

    const wtSubRes = await call(`&cwd=${encodeURIComponent(wtSubDir)}`)
    assert.equal(wtSubRes.status, 200)
    assert.equal((await wtSubRes.json()).isGitRepo, true)

    // Rejected: /etc
    const etcRes = await call(`&cwd=${encodeURIComponent('/etc')}`)
    assert.equal(etcRes.status, 403)
    const etcBody = await etcRes.json()
    assert.equal(etcBody.ok, false)

    // Rejected: /etc via commit inspection
    const etcCommitRes = await call(`&cwd=${encodeURIComponent('/etc')}&commit=${headHash}`)
    assert.equal(etcCommitRes.status, 403)

    // Rejected: sibling prefix /repo-evil (existing git repo sharing string prefix)
    const siblingRes = await call(`&cwd=${encodeURIComponent(siblingEvil)}`)
    assert.equal(siblingRes.status, 403)

    // Rejected: non-existent sibling prefix /repo-evil-missing
    const missingSiblingRes = await call(`&cwd=${encodeURIComponent(`${repo}-evil-missing`)}`)
    assert.equal(missingSiblingRes.status, 403)

    // Rejected: path traversal out of workspace
    const traversalRes = await call(`&cwd=${encodeURIComponent(join(repo, '..', basename(siblingEvil)))}`)
    assert.equal(traversalRes.status, 403)

    const relTraversalRes = await call(`&cwd=${encodeURIComponent(`../${basename(siblingEvil)}`)}`)
    assert.equal(relTraversalRes.status, 403)

    // Rejected: symlink inside workspace pointing outside
    const symlinkRes = await call(`&cwd=${encodeURIComponent(escapeLink)}`)
    assert.equal(symlinkRes.status, 403)

    // Rejected: unrelated external git repository
    const otherRes = await call(`&cwd=${encodeURIComponent(unrelatedRepo)}`)
    assert.equal(otherRes.status, 403)

    // Rejected: NUL byte injection
    const nulRes = await call(`&cwd=${encodeURIComponent(`${repo}\0/evil`)}`)
    assert.equal(nulRes.status, 400)
  } finally {
    await runGit(['worktree', 'remove', '--force', wtPath], repo).catch(() => {})
    clearGitSnapshotCache()
    await rm(repo, { recursive: true, force: true })
    await rm(siblingEvil, { recursive: true, force: true })
    await rm(wtPath, { recursive: true, force: true })
    await rm(unrelatedRepo, { recursive: true, force: true })
  }
})
