/**
 * PR-7: worker brief workspace quick map.
 *
 * The map is a bounded, read-only digest (test command, scope files, devkit
 * modules) that saves a fresh worker its first discovery turns. These tests
 * pin its hard limits: ≤ 700 characters, ≤ 12 files, dot/vendor directories
 * skipped, and no section at all when there is nothing useful to say.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveSettings } from '../lib/config.js'
import { renderWorkerBrief } from '../lib/protocol.js'
import { buildWorkspaceQuickMap, MAX_MAP_FILES, WORKSPACE_MAP_BUDGET } from '../lib/workspace-map.js'

async function withProject(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'atw-ws-map-'))
  try {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test test/*.test.mjs' } }))
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('lists scope files and the test command within the budget', async () => {
  await withProject(async (cwd) => {
    await mkdir(join(cwd, 'src', 'sub'), { recursive: true })
    await mkdir(join(cwd, 'node_modules', 'pkg'), { recursive: true })
    await mkdir(join(cwd, '.cache'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.js'), 'export const a = 1\n')
    await writeFile(join(cwd, 'src', 'sub', 'b.ts'), 'export const b = 1\n')
    await writeFile(join(cwd, 'node_modules', 'pkg', 'index.js'), '')
    await writeFile(join(cwd, '.cache', 'x.js'), '')

    const map = await buildWorkspaceQuickMap({ cwd, item: { writeScopes: ['src/'] } })
    assert.ok(map.length > 0)
    assert.ok(map.length <= WORKSPACE_MAP_BUDGET)
    assert.match(map, /Files: src\/a\.js, src\/sub\/b\.ts/)
    assert.match(map, /Test: npm test \(node --test test\/\*\.test\.mjs\)/)
    assert.doesNotMatch(map, /node_modules/)
    assert.doesNotMatch(map, /\.cache/)
  })
})

test('caps the file list and stays inside the byte budget for many files', async () => {
  await withProject(async (cwd) => {
    await mkdir(join(cwd, 'src'), { recursive: true })
    for (let index = 0; index < 20; index += 1) {
      await writeFile(join(cwd, 'src', `file-with-a-longer-name-${String(index).padStart(2, '0')}.js`), '')
    }
    const map = await buildWorkspaceQuickMap({ cwd, item: { writeScopes: ['src/'] } })
    const filesLine = map.split('\n').find((line) => line.startsWith('Files: '))
    assert.ok(filesLine)
    assert.ok(filesLine.slice('Files: '.length).split(', ').length <= MAX_MAP_FILES)
    assert.ok(map.length <= WORKSPACE_MAP_BUDGET)
  })
})

test('returns nothing without a cwd or without scopes, and never escapes a traversal scope', async () => {
  await withProject(async (cwd) => {
    assert.equal(await buildWorkspaceQuickMap({}), '')
    assert.equal(await buildWorkspaceQuickMap({ cwd, item: { writeScopes: [] } }), '')
    const traversal = await buildWorkspaceQuickMap({ cwd, item: { writeScopes: ['../outside'] } })
    assert.doesNotMatch(traversal, /Files: .*outside/)
  })
})

test('repeats are served from the short-lived cache', async () => {
  await withProject(async (cwd) => {
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'a.js'), '')
    const item = { writeScopes: ['src/'] }
    const first = await buildWorkspaceQuickMap({ cwd, item })
    await writeFile(join(cwd, 'src', 'later.js'), '')
    const second = await buildWorkspaceQuickMap({ cwd, item })
    assert.equal(second, first)
  })
})

const state = { objective: 'ship it', acceptanceCriteria: ['works'], constraints: ['zero deps'] }
const item = {
  id: 'W1',
  subject: 'demo',
  owner: 'impl',
  role: 'implementer',
  status: 'pending',
  blockedBy: [],
  definitionOfDone: ['works'],
  writeScopes: ['src/'],
  taskId: null,
  evidenceOptional: false,
  git: {},
}

test('worker brief includes the map only when one is provided', () => {
  const without = renderWorkerBrief(state, item).prompt
  assert.doesNotMatch(without, /Workspace quick map/)
  const withMap = renderWorkerBrief(state, item, [], 'fresh', { workspaceMap: 'Files: src/a.js\nTest: npm test' }).prompt
  assert.match(withMap, /# Workspace quick map \(read-only, generated at dispatch\)\nFiles: src\/a\.js\nTest: npm test/)
  assert.match(withMap, /\nDependencies: \(none\)\./)
})

test('PR-7 switches default on and can each be turned off', () => {
  const defaults = resolveSettings({})
  assert.equal(defaults.briefContextDigest, true)
  assert.equal(defaults.structuredFailureDiagnostics, true)
  assert.equal(defaults.orphanWorktreeGc, true)
  const off = resolveSettings({ briefContextDigest: false, structuredFailureDiagnostics: false, orphanWorktreeGc: false })
  assert.equal(off.briefContextDigest, false)
  assert.equal(off.structuredFailureDiagnostics, false)
  assert.equal(off.orphanWorktreeGc, false)
})
