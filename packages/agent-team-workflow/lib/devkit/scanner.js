/**
 * Codebase structural scanning, symbol extraction, and devkit directory seeding.
 *
 * Submodule under `lib/devkit/` (ADR-053): depends on Node built-ins,
 * `./runtime-detect.js`, and the default task-archetypes template JSON.
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative } from 'node:path'

import DEFAULT_ARCHETYPES from '../templates/task-archetypes.json' with { type: 'json' }
import {
  collectTestsInDirs,
  detectProjectRuntime,
  extractSectionField,
  findTestFiles,
  GO_TEST_RE,
  isExistingFile,
  readTextIfExists,
  SKIP_SCAN_DIRS,
} from './runtime-detect.js'

export { detectProjectRuntime } from './runtime-detect.js'

const SKIP_PY_TOP_DIRS = new Set([
  ...SKIP_SCAN_DIRS,
  'test', 'tests', 'docs', 'doc', 'scripts', 'src', 'lib', 'modules', 'packages', 'examples', 'benchmarks',
])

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

async function firstExistingCandidate(baseDir, candidates) {
  for (const candidate of candidates) {
    if (await isExistingFile(join(baseDir, candidate))) return candidate
  }
  return null
}

async function findFirstGoSource(dir, rootDir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    const names = entries
      .filter((e) => e.isFile() && e.name.endsWith('.go') && !e.name.endsWith('_test.go'))
      .map((e) => e.name)
      .sort()
    if (names.length === 0) return null
    return relative(rootDir, join(dir, names[0]))
  } catch {
    return null
  }
}

async function findShallowGoTests(dir, rootDir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter((e) => e.isFile() && GO_TEST_RE.test(e.name))
      .map((e) => relative(rootDir, join(dir, e.name)))
      .sort()
  } catch {
    return []
  }
}

async function listSubdirs(dir, skipSet = SKIP_SCAN_DIRS) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !skipSet.has(e.name)).map((e) => e.name)
  } catch {
    return []
  }
}

async function readExportsFromFile(filePath) {
  const code = await readTextIfExists(filePath)
  return code === null ? [] : extractExports(code)
}

async function scanPythonModules(root, manifest) {
  const allRootTests = await collectTestsInDirs([join(root, 'test'), join(root, 'tests')], root)
  const rootEntry = await firstExistingCandidate(root, ['__init__.py', 'main.py', 'app.py', 'src/__init__.py'])
  if (rootEntry) {
    manifest.modules['root'] = { path: '.', entry: rootEntry, exports: [], tests: allRootTests, dependencies: [] }
  }

  for (const srcFolder of ['src', 'lib']) {
    for (const name of await listSubdirs(join(root, srcFolder))) {
      if (manifest.modules[name]) continue
      const modDir = join(root, srcFolder, name)
      const cand = await firstExistingCandidate(modDir, ['__init__.py', `${name}.py`, 'main.py'])
      const modTests = await collectTestsInDirs([join(root, 'test', name), join(root, 'tests', name), modDir], root)
      manifest.modules[name] = {
        path: join(srcFolder, name),
        entry: cand ? join(srcFolder, name, cand) : null,
        exports: [],
        tests: modTests,
        dependencies: [],
      }
    }
  }

  // Flat-layout top-level Python packages (`<pkg>/__init__.py`)
  for (const name of await listSubdirs(root, SKIP_PY_TOP_DIRS)) {
    if (name.endsWith('.egg-info') || manifest.modules[name]) continue
    if (!(await isExistingFile(join(root, name, '__init__.py')))) continue
    const modTests = await collectTestsInDirs([join(root, 'test', name), join(root, 'tests', name), join(root, name)], root)
    manifest.modules[name] = { path: name, entry: join(name, '__init__.py'), exports: [], tests: modTests, dependencies: [] }
  }

  const modNames = Object.keys(manifest.modules).filter((k) => k !== 'root')
  if (!manifest.modules.root && allRootTests.length > 0 && modNames.length > 0) {
    for (const name of modNames) {
      const mod = manifest.modules[name]
      const set = new Set(mod.tests)
      for (const t of allRootTests) {
        const base = basename(t)
        if (base === `test_${name}.py` || base === `${name}_test.py` || modNames.length === 1) set.add(t)
      }
      mod.tests = [...set].sort()
    }
  }
}

async function scanGoModules(root, manifest) {
  const rootEntry = (await firstExistingCandidate(root, ['main.go'])) ?? (await findFirstGoSource(root, root))
  if (rootEntry) {
    const rootTests = [...new Set([...(await findShallowGoTests(root, root)), ...(await collectTestsInDirs([join(root, 'test'), join(root, 'tests')], root))])].sort()
    manifest.modules['root'] = { path: '.', entry: rootEntry, exports: [], tests: rootTests, dependencies: [] }
  }

  for (const srcFolder of ['cmd', 'pkg', 'internal']) {
    for (const name of await listSubdirs(join(root, srcFolder))) {
      if (manifest.modules[name]) continue
      const modDir = join(root, srcFolder, name)
      const cand = await firstExistingCandidate(modDir, ['main.go', `${name}.go`])
      const modEntry = cand ? join(srcFolder, name, cand) : await findFirstGoSource(modDir, root)
      manifest.modules[name] = {
        path: join(srcFolder, name),
        entry: modEntry,
        exports: [],
        tests: (await findTestFiles(modDir, root)).sort(),
        dependencies: [],
      }
    }
  }
}

async function scanRustModules(root, manifest) {
  const rootEntry = await firstExistingCandidate(root, ['src/lib.rs', 'src/main.rs'])
  if (rootEntry) {
    manifest.modules['root'] = {
      path: '.',
      entry: rootEntry,
      exports: [],
      tests: await collectTestsInDirs([join(root, 'tests')], root),
      dependencies: [],
    }
  }

  for (const wsFolder of ['crates', 'packages']) {
    for (const name of await listSubdirs(join(root, wsFolder))) {
      const crateDir = join(root, wsFolder, name)
      const crateCargo = await readTextIfExists(join(crateDir, 'Cargo.toml'))
      if (crateCargo === null) continue
      const cand = await firstExistingCandidate(crateDir, ['src/lib.rs', 'src/main.rs'])
      const crateName = extractSectionField(crateCargo, ['package'], 'name') ?? name
      manifest.modules[crateName] = {
        path: join(wsFolder, name),
        entry: cand ? join(wsFolder, name, cand) : null,
        exports: [],
        tests: await collectTestsInDirs([join(crateDir, 'tests')], root),
        dependencies: [],
      }
    }
  }
}

async function scanJsModules(root, pkg, manifest) {
  const foundRootEntry = await firstExistingCandidate(root, ['index.js', 'index.mjs', 'src/index.js', 'lib/index.js', 'main.js'])
  if (foundRootEntry) {
    manifest.modules['root'] = {
      path: '.',
      entry: foundRootEntry,
      exports: await readExportsFromFile(join(root, foundRootEntry)),
      tests: await collectTestsInDirs([join(root, 'test'), join(root, 'tests')], root),
      dependencies: Object.keys(pkg.dependencies ?? {}),
    }
  }

  for (const srcFolder of ['src', 'lib', 'modules']) {
    for (const name of await listSubdirs(join(root, srcFolder), new Set())) {
      if (manifest.modules[name]) continue
      const modDir = join(root, srcFolder, name)
      const cand = await firstExistingCandidate(modDir, ['index.js', 'index.mjs', 'index.ts', `${name}.js`, `${name}.mjs`])
      const modEntry = cand ? join(srcFolder, name, cand) : null
      manifest.modules[name] = {
        path: join(srcFolder, name),
        entry: modEntry,
        exports: modEntry ? await readExportsFromFile(join(root, modEntry)) : [],
        tests: await collectTestsInDirs([join(root, 'test', name), join(root, 'tests', name)], root),
        dependencies: [],
      }
    }
  }

  for (const name of await listSubdirs(join(root, 'packages'), new Set())) {
    const pkgDir = join(root, 'packages', name)
    let subPkg = {}
    try {
      const raw = await readFile(join(pkgDir, 'package.json'), 'utf8')
      subPkg = JSON.parse(raw)
    } catch {
      subPkg = {}
    }
    const cand = await firstExistingCandidate(pkgDir, ['index.js', 'index.mjs', 'lib/index.js', 'src/index.js'])
    const subEntry = cand ? join('packages', name, cand) : null
    manifest.modules[subPkg.name ?? name] = {
      path: join('packages', name),
      entry: subEntry,
      exports: subEntry ? await readExportsFromFile(join(root, subEntry)) : [],
      tests: await collectTestsInDirs([join(pkgDir, 'test'), join(pkgDir, 'tests')], root),
      dependencies: Object.keys(subPkg.dependencies ?? {}),
    }
  }
}

/**
 * Scan a project root or workspace to assemble a structural manifest.
 * @param {string} cwd - project root directory.
 * @returns {Promise<object>} manifest object.
 */
export async function scanCodebase(cwd) {
  const root = isAbsolute(cwd) ? cwd : join(process.cwd(), cwd)
  const { project, runtime, pkg } = await detectProjectRuntime(root)

  const manifest = {
    version: 1,
    project,
    root: '.',
    runtime,
    commands: {},
    modules: {},
    generatedAt: new Date().toISOString(),
  }

  // Extract commands from scripts (Node) or detected test runner (Python/Go/Rust)
  if (runtime.type === 'node' && pkg.scripts && typeof pkg.scripts === 'object') {
    for (const [name, command] of Object.entries(pkg.scripts)) {
      manifest.commands[name] = { command: String(command), description: `npm run ${name}` }
    }
  } else if (runtime.type !== 'node' && typeof runtime.testRunner === 'string' && runtime.testRunner.length > 0) {
    manifest.commands.test = { command: runtime.testRunner, description: `${runtime.type} test runner` }
  }

  if (runtime.type === 'python') {
    await scanPythonModules(root, manifest)
  } else if (runtime.type === 'go') {
    await scanGoModules(root, manifest)
  } else if (runtime.type === 'rust') {
    await scanRustModules(root, manifest)
  } else {
    await scanJsModules(root, pkg, manifest)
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
    const tmp = `${manifestPath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(tmp, JSON.stringify(manifest, null, 2), 'utf8')
    await rename(tmp, manifestPath)
  }

  return { devkitPath: dir, manifest }
}
