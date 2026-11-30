import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseGitStatus,
  parseRefs,
  formatRelativeTime,
  layoutGitGraph,
  getGitSnapshot,
  getCommitDetails,
} from '../lib/git-engine.js'

test('parseGitStatus parses porcelain v2 status correctly', () => {
  const sample = `
# branch.oid 6fe0e3454ad39e30fb61b1d81820607ac0692d1c
# branch.head feature/dsh-git-graph
# branch.upstream origin/feature/dsh-git-graph
# branch.ab +2 -1
1 .M N... 100644 100644 100644 c4b2a8d c4b2a8d packages/dsh-git-graph/index.js
1 M. N... 100644 100644 100644 a1b2c3d a1b2c3d packages/dsh-git-graph/package.json
? packages/dsh-git-graph/test/new.txt
`
  const res = parseGitStatus(sample)
  assert.equal(res.headOid, '6fe0e3454ad39e30fb61b1d81820607ac0692d1c')
  assert.equal(res.headBranch, 'feature/dsh-git-graph')
  assert.equal(res.upstream, 'origin/feature/dsh-git-graph')
  assert.equal(res.ahead, 2)
  assert.equal(res.behind, 1)
  assert.equal(res.staged, 1)
  assert.equal(res.unstaged, 1)
  assert.equal(res.untracked, 1)
  assert.equal(res.totalChanged, 3)
  assert.equal(res.isDirty, true)
  assert.equal(res.files.length, 3)
})

test('parseGitStatus handles clean branch and detached head', () => {
  const cleanSample = `
# branch.oid aabbccdd
# branch.head main
`
  const cleanRes = parseGitStatus(cleanSample)
  assert.equal(cleanRes.headBranch, 'main')
  assert.equal(cleanRes.isDirty, false)
  assert.equal(cleanRes.totalChanged, 0)

  const detachedSample = `
# branch.oid 1234567890abcdef
# branch.head (detached)
`
  const detachedRes = parseGitStatus(detachedSample)
  assert.equal(detachedRes.isDetached, true)
  assert.match(detachedRes.headBranch, /DETACHED/)
})

test('parseRefs categorizes head, branch, remote, and tag', () => {
  const refsStr = 'HEAD -> feature/my-branch, origin/feature/my-branch, tag: v1.0.0, origin/HEAD, develop'
  const refs = parseRefs(refsStr)
  assert.deepEqual(refs, [
    { type: 'head', name: 'feature/my-branch' },
    { type: 'remote', name: 'origin/feature/my-branch' },
    { type: 'tag', name: 'v1.0.0' },
    { type: 'branch', name: 'develop' },
  ])
})

test('formatRelativeTime computes human friendly intervals', () => {
  const now = Date.now()
  assert.equal(formatRelativeTime(new Date(now - 10 * 1000).toISOString(), now), '10s ago')
  assert.equal(formatRelativeTime(new Date(now - 5 * 60 * 1000).toISOString(), now), '5m ago')
  assert.equal(formatRelativeTime(new Date(now - 3 * 3600 * 1000).toISOString(), now), '3h ago')
  assert.equal(formatRelativeTime(new Date(now - 2 * 86400 * 1000).toISOString(), now), '2d ago')
})

test('layoutGitGraph builds nodes and Bezier connections for linear commits', () => {
  const rawCommits = [
    {
      hash: 'commit-2',
      shortHash: 'c2',
      parents: ['commit-1'],
      author: 'Alice',
      email: 'alice@example.com',
      date: new Date().toISOString(),
      subject: 'feat: step 2',
      rawRefs: 'HEAD -> main',
    },
    {
      hash: 'commit-1',
      shortHash: 'c1',
      parents: [],
      author: 'Alice',
      email: 'alice@example.com',
      date: new Date().toISOString(),
      subject: 'chore: initial commit',
      rawRefs: '',
    },
  ]

  const status = { isDirty: false, headOid: 'commit-2', headBranch: 'main' }
  const graph = layoutGitGraph(rawCommits, status)

  assert.equal(graph.nodes.length, 2)
  assert.equal(graph.nodes[0].hash, 'commit-2')
  assert.equal(graph.nodes[0].isHead, true)
  assert.equal(graph.nodes[0].lane, 0)
  assert.equal(graph.connections.length, 1)
  assert.equal(graph.connections[0].fromHash, 'commit-2')
  assert.equal(graph.connections[0].toHash, 'commit-1')
})

test('layoutGitGraph prepends working tree node when dirty', () => {
  const rawCommits = [
    {
      hash: 'commit-1',
      shortHash: 'c1',
      parents: [],
      author: 'Alice',
      email: 'alice@example.com',
      date: new Date().toISOString(),
      subject: 'init',
      rawRefs: 'HEAD -> main',
    },
  ]

  const status = { isDirty: true, staged: 1, unstaged: 2, untracked: 0, headOid: 'commit-1', headBranch: 'main' }
  const graph = layoutGitGraph(rawCommits, status)

  assert.equal(graph.nodes.length, 2)
  assert.equal(graph.nodes[0].isWorkingTree, true)
  assert.equal(graph.nodes[0].hash, 'working-tree')
  assert.equal(graph.nodes[1].hash, 'commit-1')
  assert.equal(graph.connections.length, 1)
  assert.equal(graph.connections[0].fromHash, 'working-tree')
  assert.equal(graph.connections[0].toHash, 'commit-1')
})

test('getGitSnapshot executes on real working directory', async () => {
  const snap = await getGitSnapshot(process.cwd(), 5)
  assert.equal(snap.ok, true)
  assert.equal(snap.isGitRepo, true)
  assert.ok(snap.graph.nodes.length > 0)
  assert.ok(typeof snap.status.headBranch === 'string')
})

test('getCommitDetails retrieves metadata and changed files for a real commit', async () => {
  const snap = await getGitSnapshot(process.cwd(), 3)
  const realCommit = snap.graph.nodes.find((n) => !n.isWorkingTree)
  assert.ok(realCommit, 'should have at least one real commit')

  const details = await getCommitDetails(process.cwd(), realCommit.hash)
  assert.equal(details.ok, true)
  assert.equal(details.hash, realCommit.hash)
  assert.equal(details.shortHash, realCommit.shortHash)
  assert.ok(details.author)
  assert.ok(details.date)
  assert.ok(Array.isArray(details.files))
  assert.ok(details.stats)
  assert.ok(typeof details.stats.filesChanged === 'number')
})


// ---------------------------------------------------------------------------
// v2.6 PR-1: subprocess budget, fingerprint cache, single-flight and ETag
// ---------------------------------------------------------------------------
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearGitSnapshotCache,
  computeRepoFingerprint,
  resolveRepoContext,
  runGit,
  snapshotEtag,
} from '../lib/git-engine.js'

async function createRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-gg-cache-'))
  await runGit(['init', '-q'], dir)
  await runGit(['config', 'user.email', 'test@example.com'], dir)
  await runGit(['config', 'user.name', 'Test'], dir)
  await writeFile(join(dir, 'file.txt'), 'one\n')
  await runGit(['add', 'file.txt'], dir)
  await runGit(['commit', '-q', '-m', 'initial'], dir)
  return dir
}

function countingRunner() {
  const calls = []
  return {
    calls,
    runGit: async (args, cwd, timeoutMs, options) => {
      calls.push(Array.isArray(args) ? args.join(' ') : String(args))
      return runGit(args, cwd, timeoutMs, options)
    },
  }
}

test('getGitSnapshot uses at most 4 subprocesses and a stable ETag', async () => {
  clearGitSnapshotCache()
  const repo = await createRepo()
  try {
    const counter = countingRunner()
    const snapshot = await getGitSnapshot(repo, 10, { runGit: counter.runGit, enableCache: false })
    assert.equal(snapshot.isGitRepo, true)
    assert.ok(counter.calls.length <= 4, `expected <= 4 git calls, got ${counter.calls.length}: ${counter.calls.join(' | ')}`)
    assert.ok(counter.calls.some((call) => call.startsWith('rev-parse --show-toplevel --git-dir')))

    const etag = snapshotEtag(snapshot, 10)
    assert.match(etag, /^"[0-9a-f]{32}"$/)
    assert.equal(snapshotEtag(snapshot, 10), etag, 'identical payloads yield the same ETag')
    assert.notEqual(snapshotEtag(snapshot, 11), etag, 'limit is part of the ETag')
  } finally {
    clearGitSnapshotCache()
    await rm(repo, { recursive: true, force: true })
  }
})

test('an unchanged fingerprint skips git log/branch and 304s', async () => {
  clearGitSnapshotCache()
  const repo = await createRepo()
  try {
    const first = await getGitSnapshot(repo, 10, { enableCache: true, cacheTtlMs: 0, now: () => 1000 })
    const counter = countingRunner()
    const second = await getGitSnapshot(repo, 10, {
      runGit: counter.runGit,
      enableCache: true,
      cacheTtlMs: 0,
      now: () => 2000,
    })

    assert.equal(snapshotEtag(second, 10), snapshotEtag(first, 10), 'unchanged repo keeps the ETag')
    assert.ok(!counter.calls.some((call) => call.startsWith('log ')), `unexpected git log: ${counter.calls.join(' | ')}`)
    assert.ok(!counter.calls.some((call) => call.startsWith('branch ')), `unexpected git branch: ${counter.calls.join(' | ')}`)
    assert.ok(counter.calls.some((call) => call.startsWith('status ')), 'status is re-checked after the TTL')
    assert.ok(counter.calls.length <= 3, `expected <= 3 calls, got ${counter.calls.join(' | ')}`)
  } finally {
    clearGitSnapshotCache()
    await rm(repo, { recursive: true, force: true })
  }
})

test('working-tree changes refresh status and the ETag without a new fingerprint', async () => {
  clearGitSnapshotCache()
  const repo = await createRepo()
  try {
    const before = await getGitSnapshot(repo, 10, { enableCache: true, cacheTtlMs: 0, now: () => 1000 })
    assert.equal(before.status.isDirty, false)

    await writeFile(join(repo, 'untracked.txt'), 'new\n')
    const context = await resolveRepoContext(repo)
    const fingerprint = await computeRepoFingerprint(context.repoRoot, context.gitDir)

    const after = await getGitSnapshot(repo, 10, { enableCache: true, cacheTtlMs: 0, now: () => 2000 })
    assert.equal(after.status.isDirty, true)
    assert.equal(after.status.untracked, 1)
    assert.notEqual(snapshotEtag(after, 10), snapshotEtag(before, 10))
    assert.equal(fingerprint, await computeRepoFingerprint(context.repoRoot, context.gitDir), 'untracked files do not touch .git')
  } finally {
    clearGitSnapshotCache()
    await rm(repo, { recursive: true, force: true })
  }
})

test('concurrent snapshot requests for one cwd/limit share a single build', async () => {
  clearGitSnapshotCache()
  const repo = await createRepo()
  try {
    const counter = countingRunner()
    const [a, b] = await Promise.all([
      getGitSnapshot(repo, 5, { runGit: counter.runGit, enableCache: false }),
      getGitSnapshot(repo, 5, { runGit: counter.runGit, enableCache: false }),
    ])
    assert.equal(a, b, 'concurrent callers receive the same snapshot object')
    assert.ok(counter.calls.length <= 4, `expected one build, got ${counter.calls.join(' | ')}`)
  } finally {
    clearGitSnapshotCache()
    await rm(repo, { recursive: true, force: true })
  }
})

test('computeRepoFingerprint changes when the current branch ref moves', async () => {
  clearGitSnapshotCache()
  const repo = await createRepo()
  try {
    const context = await resolveRepoContext(repo)
    const before = await computeRepoFingerprint(context.repoRoot, context.gitDir)
    await writeFile(join(repo, 'file.txt'), 'two\n')
    await runGit(['add', 'file.txt'], repo)
    await runGit(['commit', '-q', '-m', 'second'], repo)
    const after = await computeRepoFingerprint(context.repoRoot, context.gitDir)
    assert.notEqual(after, before)
  } finally {
    clearGitSnapshotCache()
    await rm(repo, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// v2.6 PR-8: multi-worktree awareness
// ---------------------------------------------------------------------------
import { agentTeamBadgeFor, parseWorktreeList } from '../lib/git-engine.js'

test('parseWorktreeList groups blocks, flags lock/prunable and badges agentteam branches', () => {
  const raw = [
    'worktree /repo',
    'HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'branch refs/heads/main',
    '',
    'worktree /repo/.agentteam/worktrees/run-1/W1',
    'HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    'branch refs/heads/agentteam-wt/run-1/W1',
    '',
    'worktree /repo/.agentteam/worktrees/run-1',
    'HEAD cccccccccccccccccccccccccccccccccccccccc',
    'branch refs/heads/agentteam/run-1',
    '',
    'worktree /tmp/gone',
    'HEAD dddddddddddddddddddddddddddddddddddddddd',
    'detached',
    'locked maintenance',
    '',
    'worktree /tmp/stale',
    'HEAD eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    'prunable gitdir file points to non-existent location',
    '',
  ].join('\n')
  const entries = parseWorktreeList(raw)
  assert.equal(entries.length, 5)
  assert.deepEqual(entries[0], {
    path: '/repo',
    head: 'a'.repeat(40),
    branch: 'main',
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
    isMain: true,
    agentTeam: null,
  })
  assert.equal(entries[1].branch, 'agentteam-wt/run-1/W1')
  assert.deepEqual(entries[1].agentTeam, { kind: 'worker', run: 'run-1', item: 'W1' })
  assert.deepEqual(entries[2].agentTeam, { kind: 'run', run: 'run-1', item: null })
  assert.equal(entries[3].detached, true)
  assert.equal(entries[3].locked, 'maintenance')
  assert.equal(entries[4].prunable, 'gitdir file points to non-existent location')
  assert.equal(entries[4].branch, null)
})

test('agentTeamBadgeFor only recognizes agentteam branches', () => {
  assert.equal(agentTeamBadgeFor('feat/x'), null)
  assert.equal(agentTeamBadgeFor(null), null)
  assert.equal(agentTeamBadgeFor('agentteam-wt/'), null)
  assert.deepEqual(agentTeamBadgeFor('agentteam/run-2'), { kind: 'run', run: 'run-2', item: null })
})

test('getGitSnapshot adds no subprocess and an empty list without linked worktrees', async () => {
  clearGitSnapshotCache()
  const repo = await createRepo()
  try {
    const counter = countingRunner()
    const snapshot = await getGitSnapshot(repo, 10, { runGit: counter.runGit, enableCache: false })
    assert.deepEqual(snapshot.worktrees, [])
    assert.ok(!counter.calls.some((call) => call.includes('worktree')), `unexpected worktree probe: ${counter.calls.join(' | ')}`)
    assert.ok(counter.calls.length <= 4, `expected <= 4 calls, got ${counter.calls.join(' | ')}`)
  } finally {
    clearGitSnapshotCache()
    await rm(repo, { recursive: true, force: true })
  }
})

test('getGitSnapshot lists linked worktrees with badges, dirty and ahead/behind', async () => {
  clearGitSnapshotCache()
  const repo = await createRepo()
  const wtPath = `${repo}-wt-W1`
  try {
    await runGit(['worktree', 'add', '-q', '-b', 'agentteam-wt/run-1/W1', wtPath], repo)
    await writeFile(join(wtPath, 'worktree-note.txt'), 'dirty\n')

    const snapshot = await getGitSnapshot(repo, 10, { enableCache: false })
    assert.equal(snapshot.worktrees.length, 2)
    const main = snapshot.worktrees.find((entry) => entry.isMain)
    const linked = snapshot.worktrees.find((entry) => entry.branch === 'agentteam-wt/run-1/W1')
    assert.ok(main)
    assert.ok(linked)
    assert.deepEqual(linked.agentTeam, { kind: 'worker', run: 'run-1', item: 'W1' })
    assert.equal(linked.dirty, true)
    assert.equal(linked.ahead, 0)
    assert.equal(linked.behind, 0)

    const etag = snapshotEtag(snapshot, 10)
    const cloned = { ...snapshot, worktrees: snapshot.worktrees.map((entry, index) => (index === 0 ? entry : { ...entry, dirty: false })) }
    assert.notEqual(snapshotEtag(cloned, 10), etag, 'worktree state is part of the ETag')

    const off = await getGitSnapshot(repo, 10, { enableCache: false, probeWorktrees: false })
    assert.deepEqual(off.worktrees, [], 'worktreeAwareness:false restores the pre-PR-8 snapshot')
  } finally {
    await runGit(['worktree', 'remove', '--force', wtPath], repo).catch(() => {})
    clearGitSnapshotCache()
    await rm(repo, { recursive: true, force: true })
    await rm(wtPath, { recursive: true, force: true })
  }
})
