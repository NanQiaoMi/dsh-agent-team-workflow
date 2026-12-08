/**
 * Zero-scouting worker brief digest (`briefContextDigest`, v2.6 PR-7).
 *
 * A fresh worker otherwise spends its first 2–4 turns discovering where the
 * code lives and which command runs the tests. This module renders a tiny
 * (< 700 B) map from two cheap, read-only sources:
 *   - the devkit manifest, through `readDevkitSummaryReadOnly` (never creates
 *     or rewrites `.agentteam/devkit`);
 *   - a bounded directory listing of the item's `writeScopes` (≤ 12 files,
 *     two levels deep, skipping vendor/build/dot directories).
 *
 * Everything fails open: an unreadable scope or package.json yields no line,
 * never an error, and a missing map yields no section at all.
 */

import { readdir } from 'node:fs/promises'
import { join, extname } from 'node:path'

import { readDevkitSummaryReadOnly } from './devkit.js'
import { detectProjectRuntime } from './devkit/scanner.js'

/** Hard byte budget for the rendered map (the brief has its own budget). */
export const WORKSPACE_MAP_BUDGET = 700
/** Maximum files listed across all scopes. */
export const MAX_MAP_FILES = 12
/** Directory names never descended into. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.agentteam',
  'dist',
  'build',
  'coverage',
  '.dsh-state',
  '.dsh-artifacts',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'vendor',
])
/** Extensions worth listing; everything else would be noise. */
const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.rb', '.php', '.json'])

const cache = new Map()
const CACHE_TTL_MS = 5_000

/** @returns a workspace-relative path without a leading `./` or `/`. */
function normalizeScope(scope) {
  return String(scope ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '')
}

/** Collect up to `limit` code files under one scope, two levels deep. */
async function collectFiles(cwd, scope, out, limit) {
  const rel = normalizeScope(scope)
  if (rel.length === 0 || rel.split('/').includes('..')) return
  const walk = async (dirRel, depth) => {
    if (out.length >= limit) return
    let entries
    try {
      entries = await readdir(join(cwd, dirRel), { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (out.length >= limit) return
      if (entry.name.startsWith('.')) continue
      const childRel = dirRel.length === 0 ? entry.name : `${dirRel}/${entry.name}`
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || depth >= 2) continue
        await walk(childRel, depth + 1)
      } else if (entry.isFile() && CODE_EXT.has(extname(entry.name))) {
        out.push(childRel)
      }
    }
  }
  await walk(rel, 0)
}

/** @returns the discovered test command, or ''. */
async function discoverTestCommand(cwd, devkit) {
  if (devkit?.runtime && typeof devkit.runtime === 'object') {
    return typeof devkit.runtime.testRunner === 'string' ? devkit.runtime.testRunner.trim() : ''
  }
  try {
    const detected = await detectProjectRuntime(cwd)
    if (detected.runtime.type === 'node') {
      const test = typeof detected.pkg?.scripts?.test === 'string' ? detected.pkg.scripts.test.trim() : ''
      return test.length > 0 ? `npm test (${test})` : ''
    }
    return typeof detected.runtime.testRunner === 'string' ? detected.runtime.testRunner.trim() : ''
  } catch {
    return ''
  }
}

/**
 * Assemble the map within `WORKSPACE_MAP_BUDGET`: reserve the test and module
 * lines first (they are the highest-value lines), then list as many files as
 * the remaining budget allows.
 */
function renderMap({ files, testCommand, moduleNames }) {
  const cleanTest = typeof testCommand === 'string' ? testCommand.trim() : ''
  const test = cleanTest.length > 120 ? `${cleanTest.slice(0, 119)}…` : cleanTest
  const testLine = test.length > 0 ? `Test: ${test}` : ''
  const moduleLine = moduleNames.length > 0 ? `Devkit modules: ${moduleNames.join(', ')}` : ''
  const reserved = [testLine, moduleLine].filter((line) => line.length > 0).reduce((sum, line) => sum + line.length + 1, 0)
  const fileBudget = WORKSPACE_MAP_BUDGET - reserved - 'Files: '.length
  const listed = []
  for (const file of files) {
    if ([...listed, file].join(', ').length > fileBudget) break
    listed.push(file)
  }
  const lines = []
  if (listed.length > 0) lines.push(`Files: ${listed.join(', ')}`)
  if (testLine.length > 0) lines.push(testLine)
  if (moduleLine.length > 0) lines.push(moduleLine)
  const text = lines.join('\n')
  return text.length > WORKSPACE_MAP_BUDGET ? text.slice(0, WORKSPACE_MAP_BUDGET) : text
}

/**
 * Render the quick map for one work item.
 *
 * @param options.cwd - project root.
 * @param options.item - workflow item with `writeScopes`.
 * @returns a string of at most `WORKSPACE_MAP_BUDGET` characters, or ''.
 */
export async function buildWorkspaceQuickMap({ cwd, item } = {}) {
  if (typeof cwd !== 'string' || cwd.length === 0) return ''
  const scopes = (Array.isArray(item?.writeScopes) ? item.writeScopes : []).map(normalizeScope).filter((scope) => scope.length > 0)
  if (scopes.length === 0) return ''
  const key = `${cwd}\0${scopes.join(',')}`
  const now = Date.now()
  const cached = cache.get(key)
  if (cached && now - cached.at < CACHE_TTL_MS) return cached.text

  const files = []
  for (const scope of scopes.slice(0, 4)) {
    await collectFiles(cwd, scope, files, MAX_MAP_FILES)
    if (files.length >= MAX_MAP_FILES) break
  }
  let devkit = null
  try {
    devkit = await readDevkitSummaryReadOnly(cwd)
  } catch {
    devkit = null
  }
  const testCommand = await discoverTestCommand(cwd, devkit)
  const moduleNames = devkit?.found ? Object.keys(devkit.modules ?? {}).slice(0, 3) : []

  const text = renderMap({ files, testCommand, moduleNames })

  if (cache.size >= 32) cache.delete(cache.keys().next().value)
  cache.set(key, { at: now, text })
  return text
}
