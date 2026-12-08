import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import * as GitEngine from '../lib/git-engine.js'
import * as GitRunner from '../lib/engine/git-runner.js'
import * as GraphLayout from '../lib/engine/graph-layout.js'
import * as Parsers from '../lib/engine/parsers.js'
import * as Snapshot from '../lib/engine/snapshot.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const LIB_DIR = join(__dirname, '..', 'lib')
const ENGINE_DIR = join(LIB_DIR, 'engine')

const EXPECTED_EXPORTS = [
  'LANE_PALETTE',
  'agentTeamBadgeFor',
  'clearGitSnapshotCache',
  'computeRepoFingerprint',
  'formatRelativeTime',
  'getCommitDetails',
  'getGitSnapshot',
  'isGitRepository',
  'layoutGitGraph',
  'parseGitStatus',
  'parseRefs',
  'parseWorktreeList',
  'resolveCommonDir',
  'resolveRepoContext',
  'runGit',
  'snapshotEtag',
]

function countLines(filePath) {
  const src = readFileSync(filePath, 'utf8')
  if (src.length === 0) return 0
  return src.split('\n').length - (src.endsWith('\n') ? 1 : 0)
}

test('lib/git-engine.js barrel exposes the exact 16 symbols and references', () => {
  assert.deepEqual(Object.keys(GitEngine).sort(), EXPECTED_EXPORTS)

  assert.equal(Array.isArray(GitEngine.LANE_PALETTE), true)
  assert.equal(GitEngine.LANE_PALETTE.length, 8)
  for (const name of EXPECTED_EXPORTS) {
    if (name !== 'LANE_PALETTE') {
      assert.equal(typeof GitEngine[name], 'function', `${name} must be a function`)
    }
  }

  assert.equal(GitEngine.runGit, GitRunner.runGit)
  assert.equal(GitEngine.resolveRepoContext, GitRunner.resolveRepoContext)
  assert.equal(GitEngine.resolveCommonDir, GitRunner.resolveCommonDir)
  assert.equal(GitEngine.isGitRepository, GitRunner.isGitRepository)

  assert.equal(GitEngine.parseWorktreeList, Parsers.parseWorktreeList)
  assert.equal(GitEngine.agentTeamBadgeFor, Parsers.agentTeamBadgeFor)
  assert.equal(GitEngine.parseGitStatus, Parsers.parseGitStatus)
  assert.equal(GitEngine.parseRefs, Parsers.parseRefs)
  assert.equal(GitEngine.formatRelativeTime, Parsers.formatRelativeTime)

  assert.equal(GitEngine.LANE_PALETTE, GraphLayout.LANE_PALETTE)
  assert.equal(GitEngine.layoutGitGraph, GraphLayout.layoutGitGraph)

  assert.equal(GitEngine.computeRepoFingerprint, Snapshot.computeRepoFingerprint)
  assert.equal(GitEngine.clearGitSnapshotCache, Snapshot.clearGitSnapshotCache)
  assert.equal(GitEngine.snapshotEtag, Snapshot.snapshotEtag)
  assert.equal(GitEngine.getGitSnapshot, Snapshot.getGitSnapshot)
  assert.equal(GitEngine.getCommitDetails, Snapshot.getCommitDetails)
})

test('lib/git-engine.js barrel <= 120 lines and lib/engine/*.js submodules <= 450 lines', () => {
  const barrelLines = countLines(join(LIB_DIR, 'git-engine.js'))
  assert.ok(barrelLines <= 120, `git-engine.js barrel has ${barrelLines} lines (expected <= 120)`)
  assert.ok(barrelLines <= 60, `git-engine.js barrel has ${barrelLines} lines (expected <= 60)`)

  const engineFiles = readdirSync(ENGINE_DIR).filter((name) => name.endsWith('.js')).sort()
  assert.deepEqual(engineFiles, ['git-runner.js', 'graph-layout.js', 'parsers.js', 'snapshot.js'])

  for (const file of engineFiles) {
    const lines = countLines(join(ENGINE_DIR, file))
    assert.ok(lines <= 450, `lib/engine/${file} has ${lines} lines (expected <= 450)`)
    assert.ok(lines <= 360, `lib/engine/${file} has ${lines} lines (expected <= 360)`)
  }
})
