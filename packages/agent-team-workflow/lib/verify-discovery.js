/**
 * Whitelisted, read-only, fail-closed verification command discovery (ADR-055).
 *
 * Activated only when `autoDiscoverVerifyCommands: true` and explicit
 * `gitVerifyCommands` is empty. Inspects project config files via
 * `detectProjectRuntime` (never executes project scripts or parses Makefiles),
 * maps the detected runtime to a fixed whitelist of standard test runners, and
 * verifies the runner executable exists on `PATH` synchronously with zero
 * subprocesses.
 *
 * Fails closed (`{ commands: [], source: 'none', ... }`) whenever no runtime
 * matches, no safe test runner is evident, or the executable is missing on PATH.
 */

import { accessSync, constants, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'

import { detectProjectRuntime } from './devkit/scanner.js'

/** Fixed whitelist of standard test commands auto-discovery may ever emit. */
export const WHITELISTED_VERIFY_COMMANDS = Object.freeze([
  'npm test',
  'node --test',
  'pytest',
  'python3 -m unittest',
  'python -m unittest',
  'go test ./...',
  'cargo test',
])

const SAFE_BINARY_RE = /^[A-Za-z0-9._+-]+$/
const PLACEHOLDER_NPM_TEST_RE = /no test specified/i
const JS_TEST_RE = /\.(?:test|spec)\.(?:[cm]?js|tsx?|jsx?)$/
const PY_TEST_RE = /^(?:test_.+|.+_test)\.py$/
const SKIP_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  '.agentteam',
  '__pycache__',
  '.venv',
  'venv',
  '.tox',
  '.pytest_cache',
  'target',
  'vendor',
  'dist',
  'build',
])
const MAX_SCAN_DEPTH = 3
const MAX_SCAN_ENTRIES = 200

/**
 * Synchronous, zero-subprocess `PATH` executable check (`fs.accessSync(..., X_OK)`).
 * Ensures the matched entry is a regular file (or symlink to one), never a directory.
 *
 * @param {string} binary - bare executable name (e.g. `'pytest'`, `'node'`).
 * @param {NodeJS.ProcessEnv} [env] - environment object (defaults to `process.env`).
 * @returns {boolean}
 */
export function isExecutableOnPath(binary, env = process.env) {
  if (typeof binary !== 'string' || !SAFE_BINARY_RE.test(binary)) return false
  const rawPath = env?.PATH ?? env?.Path ?? ''
  if (typeof rawPath !== 'string' || rawPath.length === 0) return false
  const dirs = rawPath.split(delimiter).filter((entry) => entry.length > 0)
  const isWin = process.platform === 'win32'
  const exts = isWin
    ? (typeof env?.PATHEXT === 'string' && env.PATHEXT.length > 0 ? env.PATHEXT : '.EXE;.CMD;.BAT;.COM')
        .split(';')
        .filter((ext) => ext.length > 0)
    : ['']
  const candidates = isWin && /\.[A-Za-z0-9]+$/.test(binary) ? [binary] : exts.map((ext) => `${binary}${ext}`)

  for (const dir of dirs) {
    for (const name of candidates) {
      const full = join(dir, name)
      try {
        const info = statSync(full)
        if (!info.isFile()) continue
        accessSync(full, constants.X_OK)
        return true
      } catch {
        /* continue scanning PATH */
      }
    }
  }
  return false
}

/** Return true if a package.json `scripts.test` value is missing or the default `npm init` placeholder. */
function isPlaceholderNpmTestScript(script) {
  if (typeof script !== 'string') return true
  const trimmed = script.trim()
  if (trimmed.length === 0) return true
  return PLACEHOLDER_NPM_TEST_RE.test(trimmed)
}

/**
 * Bounded read-only check for at least one matching test file in the project.
 * Stops immediately on the first match and caps depth + visited entries.
 */
async function hasTestFiles(root, pattern) {
  let visited = 0
  const walk = async (dir, depth) => {
    if (visited >= MAX_SCAN_ENTRIES) return false
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return false
    }
    const subdirs = []
    for (const entry of entries) {
      visited += 1
      if (visited > MAX_SCAN_ENTRIES) return false
      if (entry.isFile()) {
        if (pattern.test(entry.name)) return true
      } else if (entry.isDirectory()) {
        if (depth < MAX_SCAN_DEPTH && !SKIP_SCAN_DIRS.has(entry.name)) {
          subdirs.push(join(dir, entry.name))
        }
      }
    }
    for (const subdir of subdirs) {
      if (await walk(subdir, depth + 1)) return true
      if (visited >= MAX_SCAN_ENTRIES) return false
    }
    return false
  }
  return walk(root, 0)
}

function safeProbe(probeExecutable, binary) {
  try {
    return probeExecutable(binary) === true
  } catch {
    return false
  }
}

function discovered(command, runtime) {
  return { commands: [command], source: 'auto-discovered', runtime }
}

function none(runtime, reason) {
  return { commands: [], source: 'none', runtime, reason }
}

/**
 * Discover a safe, whitelisted verification command for `cwd` (fail-closed).
 *
 * @param {string} cwd - workspace root directory.
 * @param {object} [options]
 * @param {(binary: string) => boolean} [options.probeExecutable] - injectable PATH probe for tests.
 * @returns {Promise<{ commands: string[], source: 'auto-discovered' | 'none', runtime: string, reason?: string }>}
 */
export async function discoverVerifyCommands(cwd, { probeExecutable = isExecutableOnPath } = {}) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) {
    return none('unknown', 'missing-cwd')
  }
  const probe = typeof probeExecutable === 'function' ? probeExecutable : isExecutableOnPath
  const root = isAbsolute(cwd) ? cwd : join(process.cwd(), cwd)

  let detected
  try {
    detected = await detectProjectRuntime(root)
  } catch {
    return none('unknown', 'probe-error')
  }

  const runtimeType = typeof detected?.runtime?.type === 'string' ? detected.runtime.type : 'unknown'
  const testRunner = typeof detected?.runtime?.testRunner === 'string' ? detected.runtime.testRunner.trim() : null

  if (runtimeType === 'node') {
    const testScript = detected?.pkg?.scripts?.test
    if (!isPlaceholderNpmTestScript(testScript)) {
      return safeProbe(probe, 'npm')
        ? discovered('npm test', 'node')
        : none('node', 'runner-not-found:npm')
    }
    if (await hasTestFiles(root, JS_TEST_RE)) {
      return safeProbe(probe, 'node')
        ? discovered('node --test', 'node')
        : none('node', 'runner-not-found:node')
    }
    return none('node', 'no-test-runner')
  }

  if (runtimeType === 'python') {
    if (testRunner === 'pytest') {
      return safeProbe(probe, 'pytest')
        ? discovered('pytest', 'python')
        : none('python', 'runner-not-found:pytest')
    }
    if (testRunner === 'python -m unittest' || testRunner === 'python3 -m unittest') {
      if (safeProbe(probe, 'python3')) return discovered('python3 -m unittest', 'python')
      if (safeProbe(probe, 'python')) return discovered('python -m unittest', 'python')
      return none('python', 'runner-not-found:python3')
    }
    if (await hasTestFiles(root, PY_TEST_RE)) {
      if (safeProbe(probe, 'pytest')) return discovered('pytest', 'python')
      if (safeProbe(probe, 'python3')) return discovered('python3 -m unittest', 'python')
      if (safeProbe(probe, 'python')) return discovered('python -m unittest', 'python')
      return none('python', 'runner-not-found:pytest')
    }
    return none('python', 'no-test-runner')
  }

  if (runtimeType === 'go') {
    return safeProbe(probe, 'go')
      ? discovered('go test ./...', 'go')
      : none('go', 'runner-not-found:go')
  }

  if (runtimeType === 'rust') {
    return safeProbe(probe, 'cargo')
      ? discovered('cargo test', 'rust')
      : none('rust', 'runner-not-found:cargo')
  }

  return none(runtimeType, 'unknown-runtime')
}
