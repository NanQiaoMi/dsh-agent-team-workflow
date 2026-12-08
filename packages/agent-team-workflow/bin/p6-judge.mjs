#!/usr/bin/env node
/**
 * Hidden acceptance judge for the P6/P8 live runs (docs/evidence/live-p6 README §8).
 *
 * Every arm is graded the same way, after the run, on a throwaway copy of its
 * result: a team run's run branch (materialized with `git archive`), or a solo
 * run's fixture working tree. The judge runs the fixture's own tests, then the
 * hidden cases in `docs/evidence/live-p6/judge/acceptance.test.mjs`, and lists
 * every changed file against the fixture baseline so out-of-scope writes show.
 * The fixture itself is never modified.
 *
 * Usage:
 *   node bin/p6-judge.mjs --fixture <fixture repo> (--ref <git ref> | --working-tree)
 *     [--evidence <dir>] [--out <judge.json>]
 */

import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { runCommand } from '../lib/exec.js'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_EVIDENCE = resolve(MODULE_DIR, '..', '..', '..', 'docs', 'evidence', 'live-p6')

/** The task's write scope (task.txt / task-solo.txt): the only files an arm may change. */
export const JUDGE_ALLOWED_FILES = Object.freeze([
  'README.md',
  'src/normalize.js',
  'src/summarize.js',
  'test/normalize.test.mjs',
  'test/summarize.test.mjs',
])

/** Directories that are run machinery, not the deliverable. */
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.agentteam', '.p6-judge'])

/** OS metadata files ignored when diffing or materializing a working tree. */
const IGNORED_FILES = new Set(['.DS_Store'])

/** Minimal environment inherited by untrusted `node --test` subprocesses. */
const SAFE_TEST_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL']

const TEST_TIMEOUT_MS = 120_000

const USAGE =
  'usage: node bin/p6-judge.mjs --fixture <fixture repo> (--ref <git ref> | --working-tree) [--evidence <dir>] [--out <judge.json>]'

/** Reject empty or option-like git refs before passing them to git subprocesses. */
function isSafeGitRef(ref) {
  return typeof ref === 'string' && ref.length > 0 && !ref.startsWith('-')
}

function minimalTestEnv(source = process.env) {
  const env = {}
  for (const key of SAFE_TEST_ENV_KEYS) {
    if (typeof source[key] === 'string') env[key] = source[key]
  }
  return env
}

/** Walk `root` without following symlinks, separating regular files from symlinks. */
async function scanTree(root) {
  const files = []
  const symlinks = []
  async function walk(dir, prefix) {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
      if (error?.code === 'ENOENT') return []
      throw error
    })
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        symlinks.push(`${prefix}${entry.name}`)
      } else if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) await walk(join(dir, entry.name), `${prefix}${entry.name}/`)
      } else if (entry.isFile()) {
        if (!IGNORED_FILES.has(entry.name)) files.push(`${prefix}${entry.name}`)
      }
    }
  }
  await walk(root, '')
  return { files: files.sort(), symlinks: symlinks.sort() }
}

/** @returns every file and symlink path under `root`, relative and posix, skipping run machinery. */
export async function listTree(root) {
  const { files, symlinks } = await scanTree(root)
  return [...files, ...symlinks].sort()
}

/**
 * Compare a result tree with the fixture baseline.
 * Symlinks are never silently skipped or dereferenced: they are recorded with
 * `change: 'symlink'` so callers can reject them even at an allowed path.
 * @returns `[{ path, change: 'added'|'modified'|'deleted'|'symlink' }]`, sorted by path.
 */
export async function diffTrees(baselineDir, treeDir) {
  const beforeScan = await scanTree(baselineDir)
  const afterScan = await scanTree(treeDir)
  const beforeFiles = new Set(beforeScan.files)
  const afterFiles = new Set(afterScan.files)
  const afterSymlinks = new Set(afterScan.symlinks)
  const changes = []
  for (const path of [...new Set([...beforeFiles, ...beforeScan.symlinks, ...afterFiles, ...afterSymlinks])].sort()) {
    if (afterSymlinks.has(path)) changes.push({ path, change: 'symlink' })
    else if (!afterFiles.has(path)) changes.push({ path, change: 'deleted' })
    else if (!beforeFiles.has(path)) changes.push({ path, change: 'added' })
    else {
      const [a, b] = await Promise.all([readFile(join(baselineDir, path)), readFile(join(treeDir, path))])
      if (!a.equals(b)) changes.push({ path, change: 'modified' })
    }
  }
  return changes
}

/**
 * Parse top-level TAP results (`ok N - name` / `not ok N - name` at indent 0).
 * @returns `[{ name, ok }]` in report order.
 */
export function parseTap(text) {
  const cases = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^(not ok|ok) \d+ - (.*?)(?:\s+#\s*(SKIP|TODO)\b.*)?$/.exec(line)
    if (match === null) continue
    cases.push({ name: match[2], ok: match[1] === 'ok' && match[3] === undefined })
  }
  return cases
}

/** Copy regular files from a working tree into `dest`, without run machinery or symlinks. */
async function materializeWorkingTree(source, dest) {
  const { files } = await scanTree(source)
  for (const path of files) {
    await mkdir(dirname(join(dest, path)), { recursive: true })
    await cp(join(source, path), join(dest, path))
  }
}

/** Extract one committed tree into `dest` with `git archive`; the fixture is not touched. */
async function materializeRef(fixture, ref, dest, exec) {
  if (!isSafeGitRef(ref)) throw new Error(`invalid git ref: ${JSON.stringify(ref)}`)
  const tarPath = `${dest}.tar`
  const archived = await runCommand(exec, 'git', ['archive', '--format=tar', '-o', tarPath, ref], {
    cwd: fixture,
    timeout: 30_000,
  })
  if (archived.exitCode !== 0) {
    throw new Error(`git archive ${ref} failed: ${archived.stderr.trim() || `exit ${archived.exitCode}`}`)
  }
  await mkdir(dest, { recursive: true })
  const extracted = await runCommand(exec, 'tar', ['-xf', tarPath, '-C', dest], { timeout: 30_000 })
  await rm(tarPath, { force: true })
  if (extracted.exitCode !== 0) throw new Error(`tar -xf failed: ${extracted.stderr.trim() || `exit ${extracted.exitCode}`}`)
}

/** Run `node --test` with the TAP reporter in `cwd`. */
async function runNodeTests(exec, cwd, files) {
  // Pass a minimal environment when executing untrusted agent code so
  // NODE_TEST_CONTEXT, NODE_OPTIONS and any host API tokens/secrets are never inherited.
  const result = await runCommand(exec, process.execPath, ['--test', '--test-reporter=tap', ...files], {
    cwd,
    env: minimalTestEnv(),
    timeout: TEST_TIMEOUT_MS,
  })
  const cases = parseTap(result.stdout)
  return {
    command: `node --test ${files.join(' ')}`,
    exitCode: result.exitCode,
    passed: result.exitCode === 0 && cases.length > 0 && cases.every((entry) => entry.ok),
    total: cases.length,
    failed: cases.filter((entry) => !entry.ok).map((entry) => entry.name),
    cases,
  }
}

/**
 * Pick what to grade for one team run: the run branch when it still resolves,
 * otherwise the integration gate's recorded commit.
 * @returns a git ref, or null when the state records neither.
 */
export async function teamRunRef(state, fixture, exec = null) {
  const candidates = [state?.git?.branch, state?.integrationGate?.runSha].filter(isSafeGitRef)
  for (const ref of candidates) {
    const check = await runCommand(exec, 'git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd: fixture,
      timeout: 15_000,
    })
    if (check.exitCode === 0) return ref
  }
  return null
}

/**
 * Grade one run.
 * @param options - `{ fixture, ref?, workingTree?, evidence?, now? }`; exactly one of `ref`/`workingTree`.
 * @param context - `{ exec }` injection point.
 * @returns the judge record written to `judge.json`.
 */
export async function judgeRun(options, { exec = null } = {}) {
  const evidence = options.evidence ?? DEFAULT_EVIDENCE
  const hasRef = typeof options.ref === 'string' && options.ref.length > 0
  if (hasRef === Boolean(options.workingTree)) throw new Error('judge needs exactly one of a ref or the working tree')
  if (hasRef && !isSafeGitRef(options.ref)) throw new Error(`invalid git ref: ${JSON.stringify(options.ref)}`)
  const hiddenTests = await readFile(join(evidence, 'judge', 'acceptance.test.mjs'))
  const work = await mkdtemp(join(tmpdir(), 'p6-judge-'))
  try {
    const tree = join(work, 'tree')
    if (hasRef) await materializeRef(options.fixture, options.ref, tree, exec)
    else {
      await mkdir(tree, { recursive: true })
      await materializeWorkingTree(options.fixture, tree)
    }
    const changedFiles = await diffTrees(join(evidence, 'fixture', 'files'), hasRef ? tree : options.fixture)
    if (hasRef) {
      for (const entry of changedFiles) {
        if (entry.change === 'symlink') await rm(join(tree, entry.path), { force: true })
      }
    }
    const projectFiles = (await scanTree(join(tree, 'test'))).files.filter((path) => path.endsWith('.test.mjs'))
    const projectTests =
      projectFiles.length === 0
        ? { command: 'node --test test/*.test.mjs', exitCode: null, passed: false, total: 0, failed: [], cases: [] }
        : await runNodeTests(exec, tree, projectFiles.map((path) => `test/${path}`))
    await mkdir(join(tree, '.p6-judge'), { recursive: true })
    await writeFile(join(tree, '.p6-judge', 'acceptance.test.mjs'), hiddenTests)
    const acceptance = await runNodeTests(exec, tree, ['.p6-judge/acceptance.test.mjs'])
    const allowed = new Set(JUDGE_ALLOWED_FILES)
    const outOfScope = changedFiles
      .filter((entry) => entry.change === 'symlink' || !allowed.has(entry.path))
      .map((entry) => entry.path)
    return {
      judgedAt: options.now ?? new Date().toISOString(),
      source: hasRef ? { kind: 'ref', ref: options.ref } : { kind: 'working-tree' },
      projectTests,
      acceptance,
      changedFiles,
      outOfScope,
      passed: projectTests.passed && acceptance.passed && outOfScope.length === 0,
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

function parseJudgeArgs(argv, cwd = process.cwd()) {
  const options = { fixture: null, ref: null, workingTree: false, evidence: DEFAULT_EVIDENCE, out: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value\n${USAGE}`)
      index += 1
      return next
    }
    if (arg === '--fixture') options.fixture = resolve(cwd, value())
    else if (arg === '--ref') options.ref = value()
    else if (arg === '--working-tree') options.workingTree = true
    else if (arg === '--evidence') options.evidence = resolve(cwd, value())
    else if (arg === '--out') options.out = resolve(cwd, value())
    else throw new Error(`unknown argument ${arg}\n${USAGE}`)
  }
  if (options.fixture === null) throw new Error(`--fixture is required\n${USAGE}`)
  return options
}

async function main(argv) {
  const options = parseJudgeArgs(argv)
  const record = await judgeRun(options)
  const text = `${JSON.stringify(record, null, 2)}\n`
  if (options.out !== null) await writeFile(options.out, text, { encoding: 'utf8', flag: 'wx' })
  else process.stdout.write(text)
  console.error(
    `judge: ${record.passed ? 'PASS' : 'FAIL'} — project tests ${record.projectTests.passed ? 'pass' : 'fail'}, ` +
      `hidden ${record.acceptance.total - record.acceptance.failed.length}/${record.acceptance.total}, ` +
      `out of scope ${record.outOfScope.length}`,
  )
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (invokedDirectly) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error?.message ?? String(error))
    process.exitCode = 1
  })
}
