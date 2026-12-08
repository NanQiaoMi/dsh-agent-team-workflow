/**
 * Interface contract registry, scaffolding, and handoff validation.
 *
 * Submodule under `lib/devkit/` (ADR-053): depends on `./scanner.js` and
 * `../contract-stubs.js`.
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { validateContract } from '../contract-stubs.js'
import { devkitDir, ensureDevkit, extractExports } from './scanner.js'

/**
 * List all interface contracts registered in devkit.
 * @param {string} cwd - project root.
 * @returns {Promise<Array<object>>} list of contract summaries.
 */
export async function listContracts(cwd) {
  const dir = join(devkitDir(cwd), 'contracts')
  const results = []
  try {
    const files = await readdir(dir)
    for (const file of files) {
      if (!file.endsWith('.json')) continue
      try {
        const raw = await readFile(join(dir, file), 'utf8')
        const parsed = JSON.parse(raw)
        results.push({
          id: parsed.$id ?? parsed.id ?? file.replace(/\.json$/, ''),
          title: parsed.title ?? file,
          version: parsed.version ?? '1.0.0',
          methods: Object.keys(parsed.methods ?? {}),
          file,
        })
      } catch {}
    }
  } catch {}
  return results
}

/**
 * Read a contract by ID from devkit.
 * @param {string} cwd
 * @param {string} contractId
 * @returns {Promise<object|null>}
 */
export async function readContract(cwd, contractId) {
  const safeId = String(contractId ?? '').replace(/[^A-Za-z0-9._-]/g, '_')
  const contractPath = join(devkitDir(cwd), 'contracts', `${safeId}.json`)
  try {
    const raw = await readFile(contractPath, 'utf8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/**
 * Publish/persist an interface contract into devkit.
 * @param {string} cwd
 * @param {object} contract - `{ $id, title, version, methods, mock }`
 * @returns {Promise<{ ok: boolean, contractId: string, path: string }>}
 */
export async function publishContract(cwd, contract) {
  if (!contract || typeof contract !== 'object') throw new Error('Contract must be an object')
  const id = String(contract.$id ?? contract.id ?? '').trim()
  if (!id) throw new Error('Contract must have an "$id" or "id" field')
  if (!contract.methods || typeof contract.methods !== 'object') {
    throw new Error('Contract must specify a "methods" object')
  }

  const dir = join(devkitDir(cwd), 'contracts')
  await mkdir(dir, { recursive: true })
  const safeId = id.replace(/[^A-Za-z0-9._-]/g, '_')
  const target = join(dir, `${safeId}.json`)
  const tmp = `${target}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify(contract, null, 2), 'utf8')
  await rename(tmp, target)

  return { ok: true, contractId: id, path: target }
}

/**
 * Scaffold an interface contract from an existing module or source file.
 * Automatically discovers exported functions and basic parameter signatures.
 *
 * @param {string} cwd - workspace root.
 * @param {object} options
 * @param {string} [options.entry] - source file path to parse.
 * @param {string} [options.module] - module name in manifest to resolve entry from.
 * @param {string} [options.contractId] - target contract ID.
 * @param {string} [options.title] - human-readable contract title.
 * @param {string} [options.version='1.0.0'] - contract version.
 * @returns {Promise<{ ok: boolean, contractId: string, path: string, methods: string[], methodCount: number }>}
 */
export async function scaffoldContract(cwd, options = {}) {
  const root = isAbsolute(cwd) ? cwd : join(process.cwd(), cwd)
  let targetEntry = null

  if (options.entry && typeof options.entry === 'string') {
    targetEntry = resolve(root, options.entry)
  } else if (options.module && typeof options.module === 'string') {
    const { manifest } = await ensureDevkit(root)
    const mod = manifest.modules[options.module]
    if (!mod || !mod.entry) {
      throw new Error(`Module "${options.module}" not found or has no entry in devkit manifest`)
    }
    targetEntry = resolve(root, mod.entry)
  } else {
    throw new Error('scaffoldContract requires either "entry" (file path) or "module" (name)')
  }

  let code = ''
  try {
    code = await readFile(targetEntry, 'utf8')
  } catch (err) {
    throw new Error(`Failed to read source entry "${targetEntry}": ${err.message}`)
  }

  const exportedSymbols = extractExports(code)
  if (exportedSymbols.length === 0) {
    throw new Error(`No exported symbols found in "${targetEntry}"`)
  }

  // Derive default contractId if not supplied
  const baseName = basename(targetEntry, '.js').replace(/\.mjs$/, '').replace(/\.ts$/, '')
  const derivedId = options.module
    ? options.module.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '') + '-contract'
    : `${baseName}-contract`
  const contractId = String(options.contractId ?? options.contract_id ?? derivedId).trim()

  const title = String(options.title ?? `${contractId} Interface`).trim()
  const version = String(options.version ?? '1.0.0').trim()

  const methods = {}
  const mock = {}

  for (const name of exportedSymbols) {
    // Attempt to extract parameter list for functions
    const fnRegex = new RegExp(
      `(?:export\\s+)?(?:async\\s+)?(?:function\\s+${name}|const\\s+${name}\\s*=\\s*(?:async\\s*)?)\\s*\\(([^)]*)\\)`,
    )
    const match = fnRegex.exec(code)
    const paramNames = []
    if (match && match[1]) {
      const rawParams = match[1].trim()
      let s = rawParams
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
        .replace(/'[^']*'|"[^"]*"|`[^`]*`/g, '')
        .replace(/[{}[\]]/g, ',')
      for (const part of s.split(',')) {
        const left = part.split(/[=:]/)[0].trim()
        const clean = left.replace(/^\.\.\./, '').trim()
        if (/^[A-Za-z0-9_$]+$/.test(clean) && !['true', 'false', 'null', 'undefined'].includes(clean)) {
          if (!paramNames.includes(clean)) paramNames.push(clean)
        }
      }
    }

    const properties = {}
    for (const p of paramNames) {
      properties[p] = { type: 'any' }
    }

    methods[name] = {
      description: `Exported from ${relative(root, targetEntry)}`,
      input: {
        type: 'object',
        properties,
      },
      output: {
        type: 'object',
      },
    }
    mock[name] = {}
  }

  const contract = {
    $id: contractId,
    title,
    version,
    methods,
    mock,
  }

  const pubResult = await publishContract(root, contract)
  return {
    ok: true,
    contractId: pubResult.contractId,
    path: pubResult.path,
    methods: Object.keys(methods),
    methodCount: Object.keys(methods).length,
  }
}

/**
 * Return true iff `targetPath` is strictly inside `rootDir` (separator-safe;
 * rejects parent traversal, cross-drive paths, and sibling-prefix escapes such
 * as `/repo-evil/x.js` against `/repo`).
 * @param {string} rootDir
 * @param {string} targetPath
 * @returns {boolean}
 */
function isInsideRoot(rootDir, targetPath) {
  const rel = relative(rootDir, targetPath)
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Validate an item handoff packet against registered devkit contracts.
 * @param {string} cwd - workspace root.
 * @param {object} handoffPacket - handoff packet from report or item.
 * @returns {Promise<{ ok: boolean, contractId?: string, declaredMethods?: string[], actualExports?: string[], missing?: string[], entryExists?: boolean, error?: string, skipped?: boolean, reason?: string }>}
 */
export async function validateItemHandoff(cwd, handoffPacket) {
  if (!handoffPacket || typeof handoffPacket !== 'object') {
    return { ok: true, skipped: true, reason: 'no handoff packet' }
  }
  const contractId = String(handoffPacket.contractId ?? handoffPacket.contract_id ?? '').trim()
  if (!contractId) {
    return { ok: true, skipped: true, reason: 'no contract id specified' }
  }

  const contract = await readContract(cwd, contractId)
  if (!contract) {
    return {
      ok: false,
      contractId,
      error: `Contract "${contractId}" not found in devkit registry`,
      missing: [],
      declaredMethods: [],
      actualExports: [],
      entryExists: false,
    }
  }

  const exportsSet = new Set(
    Array.isArray(handoffPacket.exports) ? handoffPacket.exports.map(String).filter(Boolean) : [],
  )

  let entryExists = false
  if (handoffPacket.entry && typeof handoffPacket.entry === 'string') {
    const entryPath = resolve(cwd, handoffPacket.entry)
    const normalizedCwd = resolve(cwd)
    if (isInsideRoot(normalizedCwd, entryPath)) {
      try {
        const [realCwd, realEntry] = await Promise.all([realpath(normalizedCwd), realpath(entryPath)])
        if (isInsideRoot(realCwd, realEntry)) {
          const content = await readFile(realEntry, 'utf8')
          entryExists = true
          const parsed = extractExports(content)
          for (const exp of parsed) exportsSet.add(exp)
        }
      } catch {
        entryExists = false
      }
    }
  }

  const actualExports = Array.from(exportsSet)
  const validation = validateContract(contract, actualExports)

  return {
    ok: validation.ok,
    contractId,
    declaredMethods: Object.keys(contract.methods || {}),
    actualExports,
    missing: validation.missing,
    entryExists,
  }
}
