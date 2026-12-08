/**
 * Codebase structural scanning, symbol extraction, and devkit directory seeding.
 *
 * Leaf submodule under `lib/devkit/` (ADR-053): depends only on Node built-ins
 * and the default task-archetypes template JSON.
 */

import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative } from 'node:path'

import DEFAULT_ARCHETYPES from '../templates/task-archetypes.json' with { type: 'json' }

/**
 * Resolve devkit directory for a given working directory.
 * @param {string} cwd
 * @returns {string}
 */
export function devkitDir(cwd) {
  return join(cwd, '.agentteam', 'devkit')
}

/**
 * Extract exported symbols from file contents using zero-dependency regex.
 * @param {string} source - JavaScript / TypeScript source code.
 * @returns {string[]} list of exported symbol names.
 */
export function extractExports(source) {
  const exports = new Set()
  if (typeof source !== 'string' || source.length === 0) return []

  // Remove block comments and line comments so commented-out code is ignored
  const clean = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')

  // export function foo / export async function foo / export class Foo
  const fnMatches = clean.matchAll(/(?:^|\n)[ \t]*export\s+(?:async\s+)?(?:function\*?|class)\s+([A-Za-z0-9_$]+)/g)
  for (const m of fnMatches) if (m[1]) exports.add(m[1])

  // export const foo = / export let foo =
  const varMatches = clean.matchAll(/(?:^|\n)[ \t]*export\s+(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*=/g)
  for (const m of varMatches) if (m[1]) exports.add(m[1])

  // export { foo, bar as baz }
  const blockMatches = clean.matchAll(/(?:^|\n)[ \t]*export\s*\{([^}]+)\}/g)
  for (const block of blockMatches) {
    if (!block[1]) continue
    const items = block[1].split(',')
    for (const item of items) {
      const parts = item.trim().split(/\s+as\s+/)
      const exportedName = (parts[1] ?? parts[0]).trim()
      if (/^[A-Za-z0-9_$]+$/.test(exportedName)) exports.add(exportedName)
    }
  }

  return [...exports].sort()
}

/**
 * Scan directory recursively for test files.
 * @param {string} dir
 * @param {string} rootDir
 * @returns {Promise<string[]>}
 */
async function findTestFiles(dir, rootDir) {
  const results = []
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.agentteam') continue
        const sub = await findTestFiles(full, rootDir)
        results.push(...sub)
      } else if (entry.isFile() && /\.(test|spec)\.(m?js|ts)$/.test(entry.name)) {
        results.push(relative(rootDir, full))
      }
    }
  } catch {
    /* directory unreadable, ignore */
  }
  return results
}

/**
 * Scan a project root or workspace to assemble a structural manifest.
 * @param {string} cwd - project root directory.
 * @returns {Promise<object>} manifest object.
 */
export async function scanCodebase(cwd) {
  const root = isAbsolute(cwd) ? cwd : join(process.cwd(), cwd)
  let pkg = {}
  try {
    const raw = await readFile(join(root, 'package.json'), 'utf8')
    pkg = JSON.parse(raw)
  } catch {
    pkg = {}
  }

  const manifest = {
    version: 1,
    project: pkg.name ?? basename(root),
    root: '.',
    runtime: {
      type: 'node',
      module: pkg.type === 'module' ? 'esm' : 'commonjs',
      testRunner: pkg.scripts?.test ? 'npm test' : 'node --test',
    },
    commands: {},
    modules: {},
    generatedAt: new Date().toISOString(),
  }

  // Extract commands from scripts
  if (pkg.scripts && typeof pkg.scripts === 'object') {
    for (const [name, command] of Object.entries(pkg.scripts)) {
      manifest.commands[name] = { command: String(command), description: `npm run ${name}` }
    }
  }

  // Scan root level entry
  const rootEntries = ['index.js', 'index.mjs', 'src/index.js', 'lib/index.js', 'main.js']
  let foundRootEntry = null
  for (const candidate of rootEntries) {
    try {
      const s = await stat(join(root, candidate))
      if (s.isFile()) {
        foundRootEntry = candidate
        break
      }
    } catch {}
  }

  if (foundRootEntry) {
    let exports = []
    try {
      const code = await readFile(join(root, foundRootEntry), 'utf8')
      exports = extractExports(code)
    } catch {}
    const rootTests = await findTestFiles(join(root, 'test'), root)
    manifest.modules['root'] = {
      path: '.',
      entry: foundRootEntry,
      exports,
      tests: rootTests,
      dependencies: Object.keys(pkg.dependencies ?? {}),
    }
  }

  // Scan src/*, lib/*, modules/* subdirectories for modular architectures
  for (const srcFolder of ['src', 'lib', 'modules']) {
    try {
      const parentDir = join(root, srcFolder)
      const entries = await readdir(parentDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const modDir = join(parentDir, entry.name)
        let modEntry = null
        for (const candidate of ['index.js', 'index.mjs', 'index.ts', `${entry.name}.js`, `${entry.name}.mjs`]) {
          try {
            const s = await stat(join(modDir, candidate))
            if (s.isFile()) {
              modEntry = join(srcFolder, entry.name, candidate)
              break
            }
          } catch {}
        }
        let modExports = []
        if (modEntry) {
          try {
            const code = await readFile(join(root, modEntry), 'utf8')
            modExports = extractExports(code)
          } catch {}
        }
        const modTests = await findTestFiles(join(root, 'test', entry.name), root)
        if (!manifest.modules[entry.name]) {
          manifest.modules[entry.name] = {
            path: join(srcFolder, entry.name),
            entry: modEntry,
            exports: modExports,
            tests: modTests,
            dependencies: [],
          }
        }
      }
    } catch {
      /* folder does not exist */
    }
  }

  // Scan packages/* directory if present (monorepo structure)
  try {
    const packagesDir = join(root, 'packages')
    const pkgs = await readdir(packagesDir, { withFileTypes: true })
    for (const p of pkgs) {
      if (!p.isDirectory()) continue
      const pkgDir = join(packagesDir, p.name)
      let subPkg = {}
      try {
        const raw = await readFile(join(pkgDir, 'package.json'), 'utf8')
        subPkg = JSON.parse(raw)
      } catch {
        subPkg = {}
      }

      let subEntry = null
      for (const candidate of ['index.js', 'index.mjs', 'lib/index.js', 'src/index.js']) {
        try {
          const s = await stat(join(pkgDir, candidate))
          if (s.isFile()) {
            subEntry = join('packages', p.name, candidate)
            break
          }
        } catch {}
      }

      let subExports = []
      if (subEntry) {
        try {
          const code = await readFile(join(root, subEntry), 'utf8')
          subExports = extractExports(code)
        } catch {}
      }

      const subTests = await findTestFiles(join(pkgDir, 'test'), root)
      const modName = subPkg.name ?? p.name
      manifest.modules[modName] = {
        path: join('packages', p.name),
        entry: subEntry,
        exports: subExports,
        tests: subTests,
        dependencies: Object.keys(subPkg.dependencies ?? {}),
      }
    }
  } catch {
    /* no packages directory, standard single-package repo */
  }

  return manifest
}

/**
 * Ensure the devkit directory and seed manifest/templates exist.
 * @param {string} cwd - project root directory.
 * @param {object} [options]
 * @param {boolean} [options.refresh] - force re-scan codebase manifest.
 * @returns {Promise<{ devkitPath: string, manifest: object }>}
 */
export async function ensureDevkit(cwd, options = {}) {
  const dir = devkitDir(cwd)
  await mkdir(join(dir, 'contracts'), { recursive: true })
  await mkdir(join(dir, 'templates'), { recursive: true })

  // Seed default task archetypes if not present
  const archetypesPath = join(dir, 'templates', 'task-archetypes.json')
  try {
    await stat(archetypesPath)
  } catch {
    await writeFile(archetypesPath, JSON.stringify(DEFAULT_ARCHETYPES, null, 2), 'utf8')
  }

  const manifestPath = join(dir, 'manifest.json')
  let manifest = null
  let exists = false
  try {
    const raw = await readFile(manifestPath, 'utf8')
    manifest = JSON.parse(raw)
    exists = true
  } catch {
    exists = false
  }

  if (!exists || options.refresh === true) {
    manifest = await scanCodebase(cwd)
    const tmp = `${manifestPath}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, JSON.stringify(manifest, null, 2), 'utf8')
    await rename(tmp, manifestPath)
  }

  return { devkitPath: dir, manifest }
}
