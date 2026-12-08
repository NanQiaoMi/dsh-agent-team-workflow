/**
 * Zero-grep structural queries and cached read-only summary for the board
 * snapshot and worker quick-map.
 *
 * Submodule under `lib/devkit/` (ADR-053): depends on `./scanner.js` and
 * `./contracts.js`.
 */

import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import DEFAULT_ARCHETYPES from '../templates/task-archetypes.json' with { type: 'json' }
import { listContracts } from './contracts.js'
import { devkitDir, ensureDevkit } from './scanner.js'

/**
 * Fast zero-grep structural query against the local devkit.
 * @param {string} cwd - project root.
 * @param {object} query - `{ action, module, export_name }`
 * @returns {Promise<object>} query result.
 */
export async function lookupStructure(cwd, query = {}) {
  const { manifest } = await ensureDevkit(cwd)
  const action = String(query.action ?? (query.module ? 'module' : 'modules')).toLowerCase().trim()

  if (query.module || action === 'module') {
    const targetName = String(query.module ?? '').trim()
    const foundKey = Object.keys(manifest.modules).find(
      (k) => k === targetName || k.endsWith(`/${targetName}`) || targetName.endsWith(`/${k}`),
    )
    if (!foundKey) {
      return {
        found: false,
        error: `module "${targetName}" not found in devkit manifest`,
        available_modules: Object.keys(manifest.modules),
      }
    }
    return {
      found: true,
      module: foundKey,
      details: manifest.modules[foundKey],
    }
  }

  if (action === 'commands') {
    return {
      found: true,
      runtime: manifest.runtime,
      commands: manifest.commands,
    }
  }

  if (action === 'contracts') {
    const contracts = await listContracts(cwd)
    return {
      found: true,
      contracts,
    }
  }

  if (action === 'templates') {
    const archetypesPath = join(devkitDir(cwd), 'templates', 'task-archetypes.json')
    try {
      const raw = await readFile(archetypesPath, 'utf8')
      const parsed = JSON.parse(raw)
      return { found: true, archetypes: parsed.archetypes }
    } catch {
      return { found: true, archetypes: DEFAULT_ARCHETYPES.archetypes }
    }
  }

  if (action === 'search' || query.export_name) {
    const symbol = String(query.export_name ?? query.symbol ?? '').trim()
    const matches = []
    for (const [name, mod] of Object.entries(manifest.modules)) {
      if (Array.isArray(mod.exports) && mod.exports.includes(symbol)) {
        matches.push({ module: name, entry: mod.entry, path: mod.path })
      }
    }
    return {
      found: matches.length > 0,
      symbol,
      matches,
    }
  }

  // Default: list all known modules concisely
  const summary = {}
  for (const [name, mod] of Object.entries(manifest.modules)) {
    summary[name] = {
      path: mod.path,
      entry: mod.entry,
      exportsCount: mod.exports?.length ?? 0,
      testsCount: mod.tests?.length ?? 0,
    }
  }

  return {
    found: true,
    project: manifest.project,
    runtime: manifest.runtime,
    modules: summary,
  }
}

const readOnlySummaryCache = new Map()
const READ_ONLY_SUMMARY_TTL_MS = 5000

/** @returns a stat fingerprint for one path, or 'missing'. */
async function statStamp(path) {
  try {
    const info = await stat(path)
    return `${Math.round(info.mtimeMs)}:${info.size}`
  } catch {
    return 'missing'
  }
}

/**
 * Read the devkit manifest and contracts without creating or rewriting anything.
 *
 * The dashboard snapshot is a read-only GET, so it must never trigger
 * `ensureDevkit` (mkdir + template writes + a full codebase scan). Results are
 * memoized for 5 s keyed by the manifest/contracts stat fingerprint.
 * @param {string} cwd - project root.
 * @returns {Promise<{found: boolean, project: object|null, runtime: object|null, modules: object, contracts: Array<object>}>}
 */
export async function readDevkitSummaryReadOnly(cwd) {
  const dir = devkitDir(cwd)
  const manifestPath = join(dir, 'manifest.json')
  const [manifestStamp, contractsStamp] = await Promise.all([
    statStamp(manifestPath),
    statStamp(join(dir, 'contracts')),
  ])
  const cached = readOnlySummaryCache.get(cwd)
  const now = Date.now()
  if (cached && cached.manifestStamp === manifestStamp && cached.contractsStamp === contractsStamp && now - cached.at < READ_ONLY_SUMMARY_TTL_MS) {
    return cached.summary
  }
  let manifest = null
  try {
    manifest = JSON.parse(String(await readFile(manifestPath, 'utf8')))
  } catch {
    manifest = null
  }
  const contracts = await listContracts(cwd)
  const modules = {}
  for (const [name, mod] of Object.entries(manifest?.modules ?? {})) {
    if (mod === null || typeof mod !== 'object') continue
    modules[name] = {
      path: mod.path,
      entry: mod.entry,
      exportsCount: Array.isArray(mod.exports) ? mod.exports.length : 0,
      testsCount: Array.isArray(mod.tests) ? mod.tests.length : 0,
    }
  }
  const summary = {
    found: manifest !== null || contracts.length > 0,
    project: manifest?.project ?? null,
    runtime: manifest?.runtime ?? null,
    modules,
    contracts,
  }
  if (readOnlySummaryCache.size >= 32) readOnlySummaryCache.delete(readOnlySummaryCache.keys().next().value)
  readOnlySummaryCache.set(cwd, { manifestStamp, contractsStamp, at: now, summary })
  return summary
}
