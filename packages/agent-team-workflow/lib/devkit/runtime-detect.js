/**
 * Multi-language runtime, test-runner, and test-file detection helpers.
 *
 * Leaf submodule under `lib/devkit/` consumed by `./scanner.js`: depends only
 * on Node built-ins.
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative } from 'node:path'

export const SKIP_SCAN_DIRS = new Set([
  'node_modules', '.git', '.agentteam', '__pycache__', '.venv', 'venv',
  '.tox', '.pytest_cache', 'target', 'vendor', 'dist', 'build',
])

export const JS_TEST_RE = /\.(?:test|spec)\.(?:[cm]?js|tsx?|jsx?)$/
export const PY_TEST_RE = /^(?:test_.+|.+_test)\.py$/
export const GO_TEST_RE = /_test\.go$/
export const RUST_TEST_RE = /(?:^|\/)tests\/.+\.rs$|_test\.rs$/

/**
 * Return true if `fileName` / `relPath` matches a JS/TS, Python, Go, or Rust test file.
 * @param {string} relPath
 * @param {string} fileName
 * @returns {boolean}
 */
export function isTestFile(relPath, fileName) {
  const posix = relPath.replaceAll('\\', '/')
  return JS_TEST_RE.test(fileName) || PY_TEST_RE.test(fileName) || GO_TEST_RE.test(fileName) || RUST_TEST_RE.test(posix)
}

/**
 * Scan directory recursively for test files across Node, Python, Go, and Rust.
 * @param {string} dir
 * @param {string} rootDir
 * @returns {Promise<string[]>}
 */
export async function findTestFiles(dir, rootDir) {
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

export async function collectTestsInDirs(dirs, rootDir) {
  const seen = new Set()
  for (const dir of dirs) {
    for (const file of await findTestFiles(dir, rootDir)) seen.add(file)
  }
  return [...seen].sort()
}

export async function readTextIfExists(filePath) {
  try {
    return await readFile(filePath, 'utf8')
  } catch {
    return null
  }
}

export async function isExistingFile(filePath) {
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

export function extractSectionField(raw, sections, key, { quoted = true, commentRe = /#.*$/ } = {}) {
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
