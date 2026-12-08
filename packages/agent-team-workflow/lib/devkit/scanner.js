/**
 * Codebase structural scanning, symbol extraction, and devkit directory seeding.
 *
 * Leaf submodule under `lib/devkit/` (ADR-053): depends only on Node built-ins
 * and the default task-archetypes template JSON.
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative } from 'node:path'

import DEFAULT_ARCHETYPES from '../templates/task-archetypes.json' with { type: 'json' }

const SKIP_SCAN_DIRS = new Set([
  'node_modules', '.git', '.agentteam', '__pycache__', '.venv', 'venv',
  '.tox', '.pytest_cache', 'target', 'vendor', 'dist', 'build',
])
const SKIP_PY_TOP_DIRS = new Set([
  ...SKIP_SCAN_DIRS,
  'test', 'tests', 'docs', 'doc', 'scripts', 'src', 'lib', 'modules', 'packages', 'examples', 'benchmarks',
])

const JS_TEST_RE = /\.(?:test|spec)\.(?:[cm]?js|tsx?|jsx?)$/
const PY_TEST_RE = /^(?:test_.+|.+_test)\.py$/
const GO_TEST_RE = /_test\.go$/
const RUST_TEST_RE = /(?:^|\/)tests\/.+\.rs$|_test\.rs$/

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
 * Return true if `fileName` / `relPath` matches a JS/TS, Python, Go, or Rust test file.
 * @param {string} relPath
 * @param {string} fileName
 * @returns {boolean}
 */
function isTestFile(relPath, fileName) {
  const posix = relPath.replaceAll('\\', '/')
  return JS_TEST_RE.test(fileName) || PY_TEST_RE.test(fileName) || GO_TEST_RE.test(fileName) || RUST_TEST_RE.test(posix)
}

/**
 * Scan directory recursively for test files across Node, Python, Go, and Rust.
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
        if (SKIP_SCAN_DIRS.has(entry.name)) continue
        const sub = await findTestFiles(full, rootDir)
        results.push(...sub)
      } else if (entry.isFile()) {
        const rel = relative(rootDir, full)
        if (isTestFile(rel, entry.name)) results.push(rel)
      }
    }
  } catch {
    /* directory unreadable, ignore */
  }
  return results
}

async function collectTestsInDirs(dirs, rootDir) {
  const seen = new Set()
  for (const dir of dirs) {
    for (const file of await findTestFiles(dir, rootDir)) seen.add(file)
  }
  return [...seen].sort()
}

async function readTextIfExists(filePath) {
  try {
    return await readFile(filePath, 'utf8')
  } catch {
    return null
  }
}

async function isExistingFile(filePath) {
  try {
    const info = await stat(filePath)
    return info.isFile()
  } catch {
    return false
  }
}

function stripHashComments(text) {
  return text.replace(/#.*$/gm, '')
}

function extractSectionField(raw, sections, key, { quoted = true, commentRe = /#.*$/ } = {}) {
  if (typeof raw !== 'string') return null
  const targets = new Set(sections.map((s) => s.toLowerCase()))
  const fieldRe = quoted
    ? new RegExp(`^${key}\\s*=\\s*["']([^"']+)["']`, 'i')
    : new RegExp(`^${key}\\s*=\\s*(.+)$`, 'i')
  let current = ''
  for (const line of raw.split(/\r?\n/)) {
    const clean = line.replace(commentRe, '').trim()
    if (!clean) continue
    const header = /^\[([^\]]+)\]$/.exec(clean)
    if (header) {
      current = header[1].trim().toLowerCase()
      continue
    }
    if (!targets.has(current)) continue
    const match = fieldRe.exec(clean)
    if (match?.[1]) return match[1].trim()
  }
  return null
}

async function detectPythonTestRunner(root, files) {
  if (files.pytestIniRaw !== null) return 'pytest'
  if (files.pyprojectRaw !== null) {
    const clean = stripHashComments(files.pyprojectRaw)
    if (/\[tool\.pytest(?:\b|\.)/i.test(clean) || /['"]pytest(?:[>=<!~\[;\s'"]|$)/i.test(clean) || /^\s*pytest\s*=/m.test(clean)) {
      return 'pytest'
    }
  }
  if (files.setupCfgRaw !== null) {
    const clean = stripHashComments(files.setupCfgRaw)
    if (/\[(?:tool:)?pytest\]/i.test(clean) || /^\s*pytest(?:\s*[>=<!~\[;]|$)/im.test(clean)) {
      return 'pytest'
    }
  }
  if (files.toxIniRaw !== null) {
    const clean = stripHashComments(files.toxIniRaw)
    if (/\[pytest\]/i.test(clean) || /\bpytest\b/i.test(clean)) return 'pytest'
  }
  if (files.setupPyRaw !== null) {
    const clean = stripHashComments(files.setupPyRaw)
    if (/['"]pytest(?:[-_]runner)?(?:[>=<!~\[;\s'"]|$)/i.test(clean)) return 'pytest'
  }
  const conftestChecks = await Promise.all([
    isExistingFile(join(root, 'conftest.py')),
    isExistingFile(join(root, 'tests', 'conftest.py')),
    isExistingFile(join(root, 'test', 'conftest.py')),
  ])
  if (conftestChecks.some(Boolean)) return 'pytest'

  if (files.toxIniRaw !== null && /\bpython(?:\d+(?:\.\d+)?)?\s+-m\s+unittest\b/i.test(stripHashComments(files.toxIniRaw))) {
    return 'python -m unittest'
  }
  if (files.setupPyRaw !== null && /\btest_suite\s*=/i.test(stripHashComments(files.setupPyRaw))) {
    return 'python -m unittest'
  }
  return null
}

/**
 * Detect project runtime and test runner from root config files (read-only).
 *
 * Precedence: Node (`package.json`) -> Python (`pyproject.toml`/`pytest.ini`/
 * `setup.py`/`setup.cfg`/`tox.ini`) -> Go (`go.mod`) -> Rust (`Cargo.toml`) ->
 * `unknown` (with `testRunner: null`, never assuming Node).
 *
 * @param {string} cwd - project root directory.
 * @returns {Promise<{ project: string, runtime: { type: string, module: string|null, testRunner: string|null }, pkg: object }>}
 */
export async function detectProjectRuntime(cwd) {
  const root = isAbsolute(cwd) ? cwd : join(process.cwd(), cwd)

  const pkgRaw = await readTextIfExists(join(root, 'package.json'))
  if (pkgRaw !== null) {
    let pkg = {}
    try {
      const parsed = JSON.parse(pkgRaw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) pkg = parsed
    } catch {
      pkg = {}
    }
    return {
      project: pkg.name ?? basename(root),
      runtime: {
        type: 'node',
        module: pkg.type === 'module' ? 'esm' : 'commonjs',
        testRunner: pkg.scripts?.test ? 'npm test' : 'node --test',
      },
      pkg,
    }
  }

  const [pyprojectRaw, pytestIniRaw, setupPyRaw, setupCfgRaw, toxIniRaw] = await Promise.all([
    readTextIfExists(join(root, 'pyproject.toml')),
    readTextIfExists(join(root, 'pytest.ini')),
    readTextIfExists(join(root, 'setup.py')),
    readTextIfExists(join(root, 'setup.cfg')),
    readTextIfExists(join(root, 'tox.ini')),
  ])
  if (
    pyprojectRaw !== null ||
    pytestIniRaw !== null ||
    setupPyRaw !== null ||
    setupCfgRaw !== null ||
    toxIniRaw !== null
  ) {
    const testRunner = await detectPythonTestRunner(root, {
      pyprojectRaw,
      pytestIniRaw,
      setupPyRaw,
      setupCfgRaw,
      toxIniRaw,
    })
    const project =
      extractSectionField(pyprojectRaw, ['project', 'tool.poetry'], 'name') ??
      extractSectionField(setupCfgRaw, ['metadata'], 'name', { quoted: false, commentRe: /[#;].*$/ }) ??
      basename(root)
    return {
      project,
      runtime: { type: 'python', module: null, testRunner },
      pkg: {},
    }
  }

  const goModRaw = await readTextIfExists(join(root, 'go.mod'))
  if (goModRaw !== null) {
    const modMatch = /^\s*module\s+(\S+)/m.exec(goModRaw)
    return {
      project: modMatch?.[1] ?? basename(root),
      runtime: { type: 'go', module: null, testRunner: 'go test ./...' },
      pkg: {},
    }
  }

  const cargoRaw = await readTextIfExists(join(root, 'Cargo.toml'))
  if (cargoRaw !== null) {
    const project = extractSectionField(cargoRaw, ['package'], 'name') ?? basename(root)
    return {
      project,
      runtime: { type: 'rust', module: null, testRunner: 'cargo test' },
      pkg: {},
    }
  }

  return {
    project: basename(root),
    runtime: { type: 'unknown', module: null, testRunner: null },
    pkg: {},
  }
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
