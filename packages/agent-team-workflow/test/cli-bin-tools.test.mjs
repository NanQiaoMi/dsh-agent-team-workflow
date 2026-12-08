/**
 * CLI tooling unit & subprocess tests for:
 *   - bin/scan-devkit.mjs
 *   - bin/import-history.mjs
 *   - bin/agent-team-dev.mjs
 *
 * Uses isolated temporary directories only (zero host-path coupling).
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { importHistory, parseImportArgs } from '../bin/import-history.mjs'
import { HISTORY_FILE, readRunHistory } from '../lib/run-history.js'

const execFileAsync = promisify(execFile)
const __dirname = dirname(fileURLToPath(import.meta.url))
const SCAN_DEVKIT_BIN = join(__dirname, '../bin/scan-devkit.mjs')
const IMPORT_HISTORY_BIN = join(__dirname, '../bin/import-history.mjs')
const AGENT_TEAM_DEV_BIN = join(__dirname, '../bin/agent-team-dev.mjs')

async function runCli(scriptPath, args = [], options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, ...args], {
      encoding: 'utf8',
      ...options,
    })
    return { code: 0, stdout, stderr }
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    }
  }
}

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function seedNodeRepo(root) {
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify(
      {
        name: '@fixture/node-app',
        version: '1.0.0',
        type: 'module',
        scripts: { test: 'node --test' },
      },
      null,
      2,
    ),
    'utf8',
  )
  await mkdir(join(root, 'src', 'auth'), { recursive: true })
  await mkdir(join(root, 'test', 'auth'), { recursive: true })
  await writeFile(
    join(root, 'src', 'auth', 'index.js'),
    'export function login(user) { return user }\nexport const VERSION = 1\n',
    'utf8',
  )
  await writeFile(join(root, 'test', 'auth', 'auth.test.mjs'), 'import test from "node:test"\n', 'utf8')
}

async function seedPythonRepo(root) {
  await writeFile(
    join(root, 'pyproject.toml'),
    ['[project]', 'name = "fixture-py-app"', '', '[tool.pytest.ini_options]', 'testpaths = ["tests"]', ''].join('\n'),
    'utf8',
  )
  await mkdir(join(root, 'billing'), { recursive: true })
  await mkdir(join(root, 'tests'), { recursive: true })
  await writeFile(join(root, 'billing', '__init__.py'), 'def charge(amount): return amount\n', 'utf8')
  await writeFile(join(root, 'tests', 'test_billing.py'), 'def test_charge(): assert True\n', 'utf8')
}

function makeStateFixture(runId, overrides = {}) {
  return {
    runId,
    teamId: 'team-cli',
    phase: 'finalized',
    createdAt: '2026-12-01T10:00:00.000Z',
    finalizedAt: '2026-12-01T10:15:00.000Z',
    objective: `Fixture objective for ${runId}`,
    preset: 'default',
    items: [
      {
        id: 'i1',
        owner: 'w1',
        status: 'approved',
        blockedBy: [],
        createdAt: '2026-12-01T10:01:00.000Z',
        reviews: [{ status: 'submitted', verdict: 'approve' }],
      },
    ],
    events: [],
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// 1. bin/scan-devkit.mjs
// ---------------------------------------------------------------------------

test('scan-devkit.mjs scans a Node ESM repo and writes manifest + templates', async () => {
  await withTempDir('atw-scan-node-', async (root) => {
    await seedNodeRepo(root)
    const res = await runCli(SCAN_DEVKIT_BIN, [root])
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /Project: @fixture\/node-app \(node\/esm\)/)
    assert.match(res.stdout, /Modules discovered: 1/)
    assert.match(res.stdout, /- auth: entry="src\/auth\/index\.js", exports=2, tests=1/)

    const manifestPath = join(root, '.agentteam', 'devkit', 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    assert.equal(manifest.project, '@fixture/node-app')
    assert.equal(manifest.runtime.type, 'node')
    assert.equal(manifest.runtime.module, 'esm')
    assert.deepEqual(manifest.modules.auth.exports, ['VERSION', 'login'])
    assert.equal(await exists(join(root, '.agentteam', 'devkit', 'templates', 'task-archetypes.json')), true)
  })
})

test('scan-devkit.mjs scans a Python repo using default cwd when no path arg is given', async () => {
  await withTempDir('atw-scan-py-', async (root) => {
    await seedPythonRepo(root)
    const res = await runCli(SCAN_DEVKIT_BIN, [], { cwd: root })
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /Project: fixture-py-app \(python\/null\)/)
    assert.match(res.stdout, /- billing: entry="billing\/__init__\.py"/)

    const manifest = JSON.parse(await readFile(join(root, '.agentteam', 'devkit', 'manifest.json'), 'utf8'))
    assert.equal(manifest.runtime.type, 'python')
    assert.equal(manifest.runtime.testRunner, 'pytest')
    assert.deepEqual(manifest.modules.billing.tests, ['tests/test_billing.py'])
  })
})

test('scan-devkit.mjs preserves cached manifest without --refresh and rescans with --refresh', async () => {
  await withTempDir('atw-scan-refresh-', async (root) => {
    await seedNodeRepo(root)
    const first = await runCli(SCAN_DEVKIT_BIN, [root])
    assert.equal(first.code, 0, first.stderr)
    const manifestPath = join(root, '.agentteam', 'devkit', 'manifest.json')
    const initialManifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    assert.equal(Object.keys(initialManifest.modules).length, 1)

    // Add a second module after the initial scan
    await mkdir(join(root, 'src', 'payments'), { recursive: true })
    await writeFile(join(root, 'src', 'payments', 'index.js'), 'export function pay() {}\n', 'utf8')

    // Without --refresh, the existing manifest is reused
    const cached = await runCli(SCAN_DEVKIT_BIN, [root])
    assert.equal(cached.code, 0, cached.stderr)
    const cachedManifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    assert.equal(cachedManifest.generatedAt, initialManifest.generatedAt)
    assert.equal(Object.keys(cachedManifest.modules).length, 1)

    // With --refresh (also testing flag-before-path ordering), the new module is discovered
    const refreshed = await runCli(SCAN_DEVKIT_BIN, ['--refresh', root])
    assert.equal(refreshed.code, 0, refreshed.stderr)
    assert.match(refreshed.stdout, /Modules discovered: 2/)
    const refreshedManifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    assert.ok(refreshedManifest.modules.payments)
    assert.deepEqual(refreshedManifest.modules.payments.exports, ['pay'])
  })
})

test('scan-devkit.mjs handles --help, unknown flags, non-existent directories, and file targets', async () => {
  await withTempDir('atw-scan-err-', async (root) => {
    const help = await runCli(SCAN_DEVKIT_BIN, ['--help'])
    assert.equal(help.code, 0)
    assert.match(help.stdout, /Usage:.*scan-devkit\.mjs/)

    const shortHelp = await runCli(SCAN_DEVKIT_BIN, ['-h'])
    assert.equal(shortHelp.code, 0)
    assert.match(shortHelp.stdout, /Usage:/)

    const badFlag = await runCli(SCAN_DEVKIT_BIN, ['--unknown-flag', root])
    assert.equal(badFlag.code, 1)
    assert.match(badFlag.stderr, /Unknown option: --unknown-flag/)

    const missingDir = join(root, 'does-not-exist')
    const missing = await runCli(SCAN_DEVKIT_BIN, [missingDir])
    assert.equal(missing.code, 1)
    assert.match(missing.stderr, /Target directory does not exist/)
    assert.equal(await exists(missingDir), false, 'must not create a non-existent directory')

    const filePath = join(root, 'not-a-dir.txt')
    await writeFile(filePath, 'hello', 'utf8')
    const fileRes = await runCli(SCAN_DEVKIT_BIN, [filePath])
    assert.equal(fileRes.code, 1)
    assert.match(fileRes.stderr, /Target path is not a directory/)
  })
})

// ---------------------------------------------------------------------------
// 2. bin/import-history.mjs
// ---------------------------------------------------------------------------

test('import-history.mjs CLI imports valid runs, skips malformed/incomplete records, and deduplicates re-runs', async () => {
  await withTempDir('atw-import-cli-', async (root) => {
    const srcDir = join(root, 'runs')
    const intoDir = join(root, 'workspace', '.agentteam')
    await mkdir(join(srcDir, 'r2'), { recursive: true })
    await mkdir(join(srcDir, 'r1'), { recursive: true })
    await mkdir(join(srcDir, 'malformed'), { recursive: true })
    await mkdir(join(srcDir, 'incomplete'), { recursive: true })

    await writeFile(
      join(srcDir, 'r2', 'state.json'),
      JSON.stringify(makeStateFixture('run-later', { createdAt: '2026-12-02T10:00:00.000Z', finalizedAt: '2026-12-02T10:10:00.000Z' })),
      'utf8',
    )
    await writeFile(
      join(srcDir, 'r1', 'state.json'),
      JSON.stringify(makeStateFixture('run-earlier', { createdAt: '2026-12-01T10:00:00.000Z', finalizedAt: '2026-12-01T10:05:00.000Z' })),
      'utf8',
    )
    await writeFile(join(srcDir, 'malformed', 'state.json'), '{ not valid json', 'utf8')
    await writeFile(join(srcDir, 'incomplete', 'state.json'), JSON.stringify({ phase: 'finalized' }), 'utf8')

    // Dry run writes nothing
    const dry = await runCli(IMPORT_HISTORY_BIN, ['--label', 'arm-a', srcDir, '--into', intoDir, '--dry-run'])
    assert.equal(dry.code, 0)
    assert.match(dry.stdout, /dry run: 2 of 4 state file\(s\) would be imported as "arm-a"/)
    assert.match(dry.stderr, /skipped .*malformed\/state\.json/)
    assert.match(dry.stderr, /skipped .*incomplete\/state\.json: no runId or createdAt/)
    assert.equal(await exists(join(intoDir, HISTORY_FILE)), false)

    // Real import writes 2 records oldest-first
    const first = await runCli(IMPORT_HISTORY_BIN, ['--label', 'arm-a', srcDir, '--into', intoDir])
    assert.equal(first.code, 0)
    assert.match(first.stdout, /imported 2 run\(s\) as "arm-a"/)
    const history = await readRunHistory(intoDir)
    assert.deepEqual(
      history.entries.map((e) => e.runId),
      ['run-earlier', 'run-later'],
    )

    // Re-run skips both duplicates
    const second = await runCli(IMPORT_HISTORY_BIN, ['--label', 'arm-a', srcDir, '--into', intoDir])
    assert.equal(second.code, 0)
    assert.match(second.stdout, /imported 0 run\(s\) as "arm-a" .* \(2 already present\)/)
    assert.equal((await readRunHistory(intoDir)).total, 2)
  })
})

test('import-history.mjs handles empty directories and rejects invalid CLI arguments', async () => {
  await withTempDir('atw-import-empty-', async (root) => {
    const emptyDir = join(root, 'empty')
    const intoDir = join(root, 'out')
    await mkdir(emptyDir, { recursive: true })

    const emptyRes = await runCli(IMPORT_HISTORY_BIN, ['--label', 'arm-empty', emptyDir, '--into', intoDir])
    assert.equal(emptyRes.code, 0)
    assert.match(emptyRes.stdout, /nothing to import \(0 state file\(s\) found\)/)
    assert.equal(await exists(join(intoDir, HISTORY_FILE)), false)

    // Direct module helper also handles empty dirs cleanly
    const modRes = await importHistory({ label: 'arm-empty', into: intoDir, dirs: [emptyDir], dryRun: false })
    assert.deepEqual(modRes, { found: 0, records: [], skipped: [], result: null })

    // Missing --into value (trailing or followed by another flag)
    assert.throws(() => parseImportArgs(['--label', 'arm-a', emptyDir, '--into'], root), /--into requires a directory path/)
    assert.throws(() => parseImportArgs(['--label', 'arm-a', '--into', '--dry-run', emptyDir], root), /--into requires a directory path/)

    // Subprocess non-zero exit for invalid arguments
    const missingLabel = await runCli(IMPORT_HISTORY_BIN, [emptyDir])
    assert.equal(missingLabel.code, 1)
    assert.match(missingLabel.stderr, /--label/)

    const missingIntoVal = await runCli(IMPORT_HISTORY_BIN, ['--label', 'arm-a', emptyDir, '--into'])
    assert.equal(missingIntoVal.code, 1)
    assert.match(missingIntoVal.stderr, /--into requires a directory path/)

    const unknownOpt = await runCli(IMPORT_HISTORY_BIN, ['--label', 'arm-a', '--bogus', emptyDir])
    assert.equal(unknownOpt.code, 1)
    assert.match(unknownOpt.stderr, /unknown option --bogus/)

    const helpRes = await runCli(IMPORT_HISTORY_BIN, ['--help'])
    assert.equal(helpRes.code, 1)
    assert.match(helpRes.stderr, /usage: import-history/)
  })
})

// ---------------------------------------------------------------------------
// 3. bin/agent-team-dev.mjs
// ---------------------------------------------------------------------------

test('agent-team-dev.mjs prints help, rejects unknown subcommands and invalid flag usage', async () => {
  const noArgs = await runCli(AGENT_TEAM_DEV_BIN, [])
  assert.equal(noArgs.code, 0)
  assert.match(noArgs.stdout, /Agent Team DevKit CLI/)
  assert.match(noArgs.stdout, /Commands:/)

  const helpFlag = await runCli(AGENT_TEAM_DEV_BIN, ['--help'])
  assert.equal(helpFlag.code, 0)
  assert.match(helpFlag.stdout, /Usage:/)

  const shortHelp = await runCli(AGENT_TEAM_DEV_BIN, ['-h'])
  assert.equal(shortHelp.code, 0)
  assert.match(shortHelp.stdout, /Usage:/)

  const unknownCmd = await runCli(AGENT_TEAM_DEV_BIN, ['no-such-cmd'])
  assert.equal(unknownCmd.code, 1)
  assert.match(unknownCmd.stderr, /Unknown command: "no-such-cmd"/)

  const missingCwdVal = await runCli(AGENT_TEAM_DEV_BIN, ['inspect', '--cwd'])
  assert.equal(missingCwdVal.code, 1)
  assert.match(missingCwdVal.stderr, /missing value for --cwd/)

  const flagAsVal = await runCli(AGENT_TEAM_DEV_BIN, ['inspect', '--cwd', '--json'])
  assert.equal(flagAsVal.code, 1)
  assert.match(flagAsVal.stderr, /missing value for --cwd/)

  const unknownFlag = await runCli(AGENT_TEAM_DEV_BIN, ['inspect', '--nope'])
  assert.equal(unknownFlag.code, 1)
  assert.match(unknownFlag.stderr, /unknown option "--nope"/)
})

test('agent-team-dev.mjs scan & inspect work with --cwd in any position, --json, --refresh, and reject missing dir', async () => {
  await withTempDir('atw-dev-cli-', async (root) => {
    await seedNodeRepo(root)

    // scan with --json outputs clean, parseable JSON
    const scanJson = await runCli(AGENT_TEAM_DEV_BIN, ['scan', '--cwd', root, '--json'])
    assert.equal(scanJson.code, 0, scanJson.stderr)
    const parsedManifest = JSON.parse(scanJson.stdout)
    assert.equal(parsedManifest.project, '@fixture/node-app')
    assert.ok(parsedManifest.modules.auth)

    // inspect without module name, with --cwd (must NOT treat root path as module name)
    const listAll = await runCli(AGENT_TEAM_DEV_BIN, ['inspect', '--cwd', root])
    assert.equal(listAll.code, 0, listAll.stderr)
    assert.match(listAll.stdout, /Project: @fixture\/node-app/)
    assert.match(listAll.stdout, /Modules \(1\):/)
    assert.match(listAll.stdout, /- auth/)

    // inspect --cwd <dir> --json
    const listJson = await runCli(AGENT_TEAM_DEV_BIN, ['inspect', '--cwd', root, '--json'])
    assert.equal(listJson.code, 0, listJson.stderr)
    const parsedList = JSON.parse(listJson.stdout)
    assert.equal(Object.keys(parsedList.modules).length, 1)
    assert.ok(parsedList.modules.auth)

    // inspect with --cwd BEFORE positional module name
    const inspectMod = await runCli(AGENT_TEAM_DEV_BIN, ['inspect', '--cwd', root, 'auth'])
    assert.equal(inspectMod.code, 0, inspectMod.stderr)
    assert.match(inspectMod.stdout, /Module: auth/)
    assert.match(inspectMod.stdout, /Exports \(2\):\s+VERSION, login/)

    // inspect missing module
    const missingMod = await runCli(AGENT_TEAM_DEV_BIN, ['inspect', 'ghost', '--cwd', root])
    assert.equal(missingMod.code, 0, missingMod.stderr)
    assert.match(missingMod.stdout, /Module "ghost" not found/)

    // scan --refresh picks up newly added module
    await mkdir(join(root, 'src', 'orders'), { recursive: true })
    await writeFile(join(root, 'src', 'orders', 'index.js'), 'export function createOrder() {}\n', 'utf8')
    const scanNoRefresh = await runCli(AGENT_TEAM_DEV_BIN, ['scan', '--cwd', root, '--json'])
    assert.equal(Object.keys(JSON.parse(scanNoRefresh.stdout).modules).length, 1)
    const scanRefresh = await runCli(AGENT_TEAM_DEV_BIN, ['scan', '--cwd', root, '--refresh', '--json'])
    assert.equal(Object.keys(JSON.parse(scanRefresh.stdout).modules).length, 2)

    // scan non-existent directory fails without creating it
    const bogusDir = join(root, 'nonexistent-target')
    const badScan = await runCli(AGENT_TEAM_DEV_BIN, ['scan', bogusDir])
    assert.equal(badScan.code, 1)
    assert.match(badScan.stderr, /Target directory does not exist/)
    assert.equal(await exists(bogusDir), false)
  })
})

test('agent-team-dev.mjs contracts, scaffold, stub, and validate subcommands against temp .agentteam fixtures', async () => {
  await withTempDir('atw-dev-contracts-', async (root) => {
    await seedNodeRepo(root)
    assert.equal((await runCli(AGENT_TEAM_DEV_BIN, ['scan', '--cwd', root])).code, 0)

    // Empty contracts list
    const emptyContracts = await runCli(AGENT_TEAM_DEV_BIN, ['contracts', '--cwd', root])
    assert.equal(emptyContracts.code, 0, emptyContracts.stderr)
    assert.match(emptyContracts.stdout, /No interface contracts found/)

    // Scaffold contract from module
    const scaffold = await runCli(AGENT_TEAM_DEV_BIN, ['scaffold', 'auth', '--id', 'auth-v1', '--cwd', root])
    assert.equal(scaffold.code, 0, scaffold.stderr)
    assert.match(scaffold.stdout, /Scaffolded contract "auth-v1"/)

    // List contracts (text + JSON)
    const listed = await runCli(AGENT_TEAM_DEV_BIN, ['contracts', '--cwd', root])
    assert.equal(listed.code, 0, listed.stderr)
    assert.match(listed.stdout, /Registered Interface Contracts \(1\):/)
    assert.match(listed.stdout, /auth-v1/)

    const listedJson = await runCli(AGENT_TEAM_DEV_BIN, ['contracts', '--cwd', root, '--json'])
    assert.equal(listedJson.code, 0, listedJson.stderr)
    assert.equal(JSON.parse(listedJson.stdout).length, 1)

    // Read single contract (flag before positional)
    const viewContract = await runCli(AGENT_TEAM_DEV_BIN, ['contract', '--cwd', root, 'auth-v1'])
    assert.equal(viewContract.code, 0, viewContract.stderr)
    assert.match(viewContract.stdout, /Contract: auth-v1/)

    // Missing / unknown contract exits 1
    assert.equal((await runCli(AGENT_TEAM_DEV_BIN, ['contract', '--cwd', root])).code, 1)
    assert.equal((await runCli(AGENT_TEAM_DEV_BIN, ['contract', 'nope', '--cwd', root])).code, 1)

    // Generate ESM stub to stdout and DTS stub to file
    const stubStdout = await runCli(AGENT_TEAM_DEV_BIN, ['stub', 'auth-v1', '--format', 'esm', '--cwd', root])
    assert.equal(stubStdout.code, 0, stubStdout.stderr)
    assert.match(stubStdout.stdout, /export/)

    const dtsPath = join(root, 'auth-v1.d.ts')
    const stubWrite = await runCli(AGENT_TEAM_DEV_BIN, ['stub', 'auth-v1', '--format', 'dts', '--write', dtsPath, '--cwd', root])
    assert.equal(stubWrite.code, 0, stubWrite.stderr)
    assert.equal(await exists(dtsPath), true)

    // Validate contract: passing and failing cases
    const validRes = await runCli(AGENT_TEAM_DEV_BIN, ['validate', 'auth-v1', '--entry', 'src/auth/index.js', '--cwd', root])
    assert.equal(validRes.code, 0, validRes.stderr)
    assert.match(validRes.stdout, /Contract "auth-v1" is SATISFIED/)

    const invalidRes = await runCli(AGENT_TEAM_DEV_BIN, ['validate', 'auth-v1', '--exports', 'onlyOther', '--cwd', root])
    assert.equal(invalidRes.code, 1)
    assert.match(invalidRes.stderr, /Contract "auth-v1" FAILED validation/)
  })
})
