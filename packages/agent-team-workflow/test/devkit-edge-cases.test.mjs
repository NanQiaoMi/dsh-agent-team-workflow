/**
 * Focused unit tests for `lib/devkit.js` barrel parity and submodule edge cases
 * (ADR-053): scanner, lookup/read-only summary, contract registry, scaffolding,
 * and path/symlink safety.
 */

import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'

import * as Devkit from '../lib/devkit.js'
import * as ContractStubs from '../lib/contract-stubs.js'
import * as Contracts from '../lib/devkit/contracts.js'
import * as Lookup from '../lib/devkit/lookup.js'
import * as Scanner from '../lib/devkit/scanner.js'

const EXPECTED_BARREL_EXPORTS = [
  'devkitDir',
  'ensureDevkit',
  'extractExports',
  'generateContractStub',
  'listContracts',
  'lookupStructure',
  'publishContract',
  'readContract',
  'readDevkitSummaryReadOnly',
  'scaffoldContract',
  'scanCodebase',
  'validateContract',
  'validateItemHandoff',
]

test('lib/devkit.js barrel preserves exact public exports and submodule identities', () => {
  assert.deepEqual(Object.keys(Devkit).sort(), EXPECTED_BARREL_EXPORTS)
  assert.equal(Devkit.devkitDir, Scanner.devkitDir)
  assert.equal(Devkit.extractExports, Scanner.extractExports)
  assert.equal(Devkit.scanCodebase, Scanner.scanCodebase)
  assert.equal(Devkit.ensureDevkit, Scanner.ensureDevkit)
  assert.equal(Devkit.lookupStructure, Lookup.lookupStructure)
  assert.equal(Devkit.readDevkitSummaryReadOnly, Lookup.readDevkitSummaryReadOnly)
  assert.equal(Devkit.listContracts, Contracts.listContracts)
  assert.equal(Devkit.readContract, Contracts.readContract)
  assert.equal(Devkit.publishContract, Contracts.publishContract)
  assert.equal(Devkit.scaffoldContract, Contracts.scaffoldContract)
  assert.equal(Devkit.validateItemHandoff, Contracts.validateItemHandoff)
  assert.equal(Devkit.validateContract, ContractStubs.validateContract)
  assert.equal(Devkit.generateContractStub, ContractStubs.generateContractStub)
})

test('extractExports ignores comments, handles non-strings, generators, var, and multiline blocks', () => {
  assert.deepEqual(Devkit.extractExports(''), [])
  assert.deepEqual(Devkit.extractExports(null), [])
  assert.deepEqual(Devkit.extractExports(undefined), [])
  assert.deepEqual(Devkit.extractExports(42), [])

  const source = `
    // export function lineCommented() {}
    /*
      export const BLOCK_COMMENTED = 1
      export class IgnoredClass {}
    */
    export function* genSync() {}
    export async function* genAsync() {}
    export var legacyVar = true
    export {
      first,
      second as aliasedSecond,
    }
  `
  assert.deepEqual(Devkit.extractExports(source), [
    'aliasedSecond',
    'first',
    'genAsync',
    'genSync',
    'legacyVar',
  ])
})

test('scanCodebase handles non-Node projects, missing package.json, and malformed package.json', async () => {
  const missingRoot = await mkdtemp(join(tmpdir(), 'devkit-non-node-'))
  const brokenRoot = await mkdtemp(join(tmpdir(), 'devkit-malformed-pkg-'))
  try {
    // Non-Node workspace with no language manifest (e.g. bare .py file, no package.json / pyproject.toml)
    await mkdir(join(missingRoot, 'cmd'), { recursive: true })
    await writeFile(join(missingRoot, 'main.py'), 'def main():\n  pass\n', 'utf8')
    const nonNode = await Devkit.scanCodebase(missingRoot)
    assert.equal(nonNode.project, basename(missingRoot))
    assert.equal(nonNode.runtime.type, 'unknown')
    assert.equal(nonNode.runtime.module, null)
    assert.equal(nonNode.runtime.testRunner, null)
    assert.deepEqual(nonNode.commands, {})
    assert.deepEqual(nonNode.modules, {})

    // Malformed package.json at root
    await writeFile(join(brokenRoot, 'package.json'), '{not valid json', 'utf8')
    await writeFile(join(brokenRoot, 'main.js'), 'export const boot = () => {}\n', 'utf8')
    const broken = await Devkit.scanCodebase(brokenRoot)
    assert.equal(broken.project, basename(brokenRoot))
    assert.equal(broken.runtime.module, 'commonjs')
    assert.equal(broken.runtime.testRunner, 'node --test')
    assert.equal(broken.modules.root.entry, 'main.js')
    assert.deepEqual(broken.modules.root.exports, ['boot'])
  } finally {
    await rm(missingRoot, { recursive: true, force: true })
    await rm(brokenRoot, { recursive: true, force: true })
  }
})

test('scanCodebase discovers test runner, modular src/lib/modules, and monorepo packages/*', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devkit-monorepo-'))
  try {
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'mono-root',
        type: 'module',
        scripts: { lint: 'eslint .' },
        dependencies: { 'root-dep': '^1.0.0' },
      }),
      'utf8',
    )
    // Modular src/* and lib/* (duplicate folder name 'shared' -> src wins)
    await mkdir(join(root, 'src', 'shared'), { recursive: true })
    await writeFile(join(root, 'src', 'shared', 'index.ts'), 'export function fromSrc() {}\n', 'utf8')
    await mkdir(join(root, 'lib', 'shared'), { recursive: true })
    await writeFile(join(root, 'lib', 'shared', 'index.js'), 'export function fromLib() {}\n', 'utf8')
    await mkdir(join(root, 'modules', 'auth'), { recursive: true })
    await writeFile(join(root, 'modules', 'auth', 'auth.mjs'), 'export const login = () => {}\n', 'utf8')
    await mkdir(join(root, 'test', 'auth'), { recursive: true })
    await writeFile(join(root, 'test', 'auth', 'login.spec.ts'), '// spec\n', 'utf8')

    // Monorepo packages/* (valid scoped pkg + pkg with malformed package.json)
    await mkdir(join(root, 'packages', 'core', 'lib'), { recursive: true })
    await mkdir(join(root, 'packages', 'core', 'test', 'node_modules'), { recursive: true })
    await writeFile(
      join(root, 'packages', 'core', 'package.json'),
      JSON.stringify({ name: '@mono/core', dependencies: { 'dep-a': '1.0.0' } }),
      'utf8',
    )
    await writeFile(join(root, 'packages', 'core', 'lib', 'index.js'), 'export function coreInit() {}\n', 'utf8')
    await writeFile(join(root, 'packages', 'core', 'test', 'core.test.mjs'), '// test\n', 'utf8')
    await writeFile(join(root, 'packages', 'core', 'test', 'node_modules', 'ignored.test.js'), '// skip\n', 'utf8')

    await mkdir(join(root, 'packages', 'broken', 'src'), { recursive: true })
    await writeFile(join(root, 'packages', 'broken', 'package.json'), '{corrupt', 'utf8')
    await writeFile(join(root, 'packages', 'broken', 'src', 'index.js'), 'export const brokenVal = 1\n', 'utf8')

    const manifest = await Devkit.scanCodebase(root)
    // No scripts.test -> falls back to 'node --test'
    assert.equal(manifest.runtime.testRunner, 'node --test')
    assert.equal(manifest.commands.lint.command, 'eslint .')

    // src/shared wins over lib/shared
    assert.equal(manifest.modules.shared.path, 'src/shared')
    assert.equal(manifest.modules.shared.entry, 'src/shared/index.ts')
    assert.deepEqual(manifest.modules.shared.exports, ['fromSrc'])

    // modules/auth discovered via <name>.mjs and test/auth/*.spec.ts
    assert.equal(manifest.modules.auth.entry, 'modules/auth/auth.mjs')
    assert.deepEqual(manifest.modules.auth.exports, ['login'])
    assert.deepEqual(manifest.modules.auth.tests, ['test/auth/login.spec.ts'])

    // Monorepo @mono/core skips node_modules inside test/
    assert.equal(manifest.modules['@mono/core'].entry, 'packages/core/lib/index.js')
    assert.deepEqual(manifest.modules['@mono/core'].exports, ['coreInit'])
    assert.deepEqual(manifest.modules['@mono/core'].tests, ['packages/core/test/core.test.mjs'])
    assert.deepEqual(manifest.modules['@mono/core'].dependencies, ['dep-a'])

    // Malformed sub-package package.json falls back to directory name
    assert.equal(manifest.modules.broken.entry, 'packages/broken/src/index.js')
    assert.deepEqual(manifest.modules.broken.exports, ['brokenVal'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('scanCodebase safely skips symlink directory loops without recursing infinitely', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devkit-symlink-'))
  try {
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'sym-test', type: 'module' }), 'utf8')
    await writeFile(join(root, 'index.js'), 'export const ok = 1\n', 'utf8')
    await mkdir(join(root, 'test', 'nested'), { recursive: true })
    await writeFile(join(root, 'test', 'nested', 'real.test.mjs'), '// real test\n', 'utf8')
    // Create a self-referential directory symlink inside test/ and inside src/
    await symlink(join(root, 'test'), join(root, 'test', 'nested', 'loop'), 'dir')
    await mkdir(join(root, 'src'), { recursive: true })
    await symlink(root, join(root, 'src', 'root-link'), 'dir')

    const manifest = await Devkit.scanCodebase(root)
    assert.deepEqual(manifest.modules.root.tests, ['test/nested/real.test.mjs'])
    assert.equal(manifest.modules['root-link'], undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ensureDevkit caches manifest, refreshes on demand, recovers corrupt manifest, and preserves custom templates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devkit-ensure-edge-'))
  try {
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'v1-app' }), 'utf8')
    const first = await Devkit.ensureDevkit(root)
    assert.equal(first.manifest.project, 'v1-app')

    // Customize task-archetypes.json; subsequent ensureDevkit must not overwrite it
    const archetypesPath = join(first.devkitPath, 'templates', 'task-archetypes.json')
    await writeFile(archetypesPath, JSON.stringify({ archetypes: { custom: { steps: ['a'] } } }), 'utf8')

    // Change package.json without refresh: cached manifest is preserved
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'v2-app' }), 'utf8')
    const cached = await Devkit.ensureDevkit(root)
    assert.equal(cached.manifest.project, 'v1-app')

    // Explicit refresh updates manifest while keeping custom archetypes
    const refreshed = await Devkit.ensureDevkit(root, { refresh: true })
    assert.equal(refreshed.manifest.project, 'v2-app')
    const savedArchetypes = JSON.parse(await readFile(archetypesPath, 'utf8'))
    assert.ok(savedArchetypes.archetypes.custom)

    // Corrupt manifest.json -> auto-recovered by re-scan
    await writeFile(join(first.devkitPath, 'manifest.json'), '{broken-json', 'utf8')
    const recovered = await Devkit.ensureDevkit(root)
    assert.equal(recovered.manifest.project, 'v2-app')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('lookupStructure handles scoped module suffix matching, contracts, symbol alias, and corrupt archetypes fallback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devkit-lookup-edge-'))
  try {
    await mkdir(join(root, 'packages', 'core'), { recursive: true })
    await writeFile(join(root, 'packages', 'core', 'package.json'), JSON.stringify({ name: '@acme/core' }), 'utf8')
    await writeFile(join(root, 'packages', 'core', 'index.js'), 'export function runCore() {}\n', 'utf8')

    await Devkit.publishContract(root, {
      $id: 'core-api',
      title: 'Core API',
      methods: { runCore: {} },
    })

    // Unscoped query 'core' matches '@acme/core'
    const modByShort = await Devkit.lookupStructure(root, { module: 'core' })
    assert.equal(modByShort.found, true)
    assert.equal(modByShort.module, '@acme/core')

    // Contracts action
    const contractsRes = await Devkit.lookupStructure(root, { action: 'contracts' })
    assert.equal(contractsRes.found, true)
    assert.equal(contractsRes.contracts.length, 1)
    assert.equal(contractsRes.contracts[0].id, 'core-api')

    // Search action via `symbol` alias
    const searchRes = await Devkit.lookupStructure(root, { action: 'search', symbol: 'runCore' })
    assert.equal(searchRes.found, true)
    assert.equal(searchRes.matches[0].module, '@acme/core')

    // Corrupt task-archetypes.json falls back cleanly to bundled defaults
    await writeFile(join(Devkit.devkitDir(root), 'templates', 'task-archetypes.json'), 'not-json', 'utf8')
    const tplRes = await Devkit.lookupStructure(root, { action: 'templates' })
    assert.equal(tplRes.found, true)
    assert.ok(tplRes.archetypes.module_interface)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readDevkitSummaryReadOnly never creates .agentteam/devkit, handles malformed manifest, and invalidates cache on change', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devkit-readonly-'))
  try {
    // 1. Clean repo: returns found: false and creates nothing
    const empty = await Devkit.readDevkitSummaryReadOnly(root)
    assert.equal(empty.found, false)
    assert.equal(empty.project, null)
    assert.deepEqual(empty.modules, {})
    assert.deepEqual(empty.contracts, [])
    await assert.rejects(access(join(root, '.agentteam', 'devkit')), /ENOENT/)

    // 2. Malformed manifest.json + valid contract -> still returns found: true with contracts
    const dir = Devkit.devkitDir(root)
    await mkdir(join(dir, 'contracts'), { recursive: true })
    await writeFile(join(dir, 'manifest.json'), '{bad', 'utf8')
    await Devkit.publishContract(root, { $id: 'only-contract', methods: { ping: {} } })
    const onlyContract = await Devkit.readDevkitSummaryReadOnly(root)
    assert.equal(onlyContract.found, true)
    assert.equal(onlyContract.project, null)
    assert.equal(onlyContract.contracts.length, 1)

    // 3. Valid manifest with a non-object module entry -> invalidates cache and skips bad entry
    const manifestPath = join(dir, 'manifest.json')
    await writeFile(
      manifestPath,
      JSON.stringify({
        project: 'ro-app',
        runtime: { type: 'node', module: 'esm', testRunner: 'npm test' },
        modules: {
          good: { path: '.', entry: 'index.js', exports: ['a', 'b'], tests: ['test/a.test.js'] },
          corrupt: null,
        },
      }),
      'utf8',
    )
    // Bump mtime to guarantee stat fingerprint changes even on coarse filesystems
    const future = new Date(Date.now() + 5000)
    await utimes(manifestPath, future, future)

    const valid = await Devkit.readDevkitSummaryReadOnly(root)
    assert.equal(valid.found, true)
    assert.equal(valid.project, 'ro-app')
    assert.deepEqual(Object.keys(valid.modules), ['good'])
    assert.equal(valid.modules.good.exportsCount, 2)
    assert.equal(valid.modules.good.testsCount, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('contract registry sanitizes IDs, rejects invalid definitions, and skips corrupt/non-JSON files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devkit-registry-edge-'))
  try {
    // Missing contracts dir -> empty array
    assert.deepEqual(await Devkit.listContracts(root), [])
    assert.equal(await Devkit.readContract(root, 'missing'), null)

    // Invalid publishContract inputs
    await assert.rejects(() => Devkit.publishContract(root, null), /Contract must be an object/)
    await assert.rejects(() => Devkit.publishContract(root, { methods: {} }), /must have an "\$id" or "id" field/)
    await assert.rejects(() => Devkit.publishContract(root, { $id: 'x' }), /must specify a "methods" object/)

    // Path traversal characters in contract ID stay inside contracts/
    const pub = await Devkit.publishContract(root, {
      id: '../../escape/api',
      methods: { run: {} },
    })
    assert.equal(dirname(pub.path), join(Devkit.devkitDir(root), 'contracts'))
    const readBack = await Devkit.readContract(root, '../../escape/api')
    assert.equal(readBack.id, '../../escape/api')

    // Non-JSON and malformed JSON files in contracts/ are ignored by listContracts
    const contractsDir = join(Devkit.devkitDir(root), 'contracts')
    await writeFile(join(contractsDir, 'README.md'), '# ignore me', 'utf8')
    await writeFile(join(contractsDir, 'corrupt.json'), '{not-json', 'utf8')
    const listed = await Devkit.listContracts(root)
    assert.equal(listed.length, 1)
    assert.equal(listed[0].id, '../../escape/api')
    assert.equal(await Devkit.readContract(root, 'corrupt'), null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('scaffoldContract supports module resolution, arrow/rest/TS params, and descriptive error paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devkit-scaffold-edge-'))
  try {
    await mkdir(join(root, 'packages', 'billing'), { recursive: true })
    await writeFile(join(root, 'packages', 'billing', 'package.json'), JSON.stringify({ name: '@acme/billing' }), 'utf8')
    await writeFile(
      join(root, 'packages', 'billing', 'index.js'),
      `
      export const charge = async (userId = 'u1', /* note */ ...extra) => ({ userId, extra })
      export function refund(txId, flag = false) { return { txId, flag } }
      `,
      'utf8',
    )
    await writeFile(join(root, 'empty.js'), 'const internalOnly = 1\n', 'utf8')

    // Scaffold by manifest module name -> derives sanitized contractId
    const res = await Devkit.scaffoldContract(root, { module: '@acme/billing' })
    assert.equal(res.ok, true)
    assert.equal(res.contractId, 'acme-billing-contract')
    assert.deepEqual(res.methods, ['charge', 'refund'])

    const saved = await Devkit.readContract(root, 'acme-billing-contract')
    assert.deepEqual(Object.keys(saved.methods.charge.input.properties), ['userId', 'extra'])
    assert.deepEqual(Object.keys(saved.methods.refund.input.properties), ['txId', 'flag'])

    // Error paths
    await assert.rejects(() => Devkit.scaffoldContract(root, {}), /requires either "entry".*or "module"/)
    await assert.rejects(() => Devkit.scaffoldContract(root, { module: 'does-not-exist' }), /not found or has no entry/)
    await assert.rejects(() => Devkit.scaffoldContract(root, { entry: 'missing.js' }), /Failed to read source entry/)
    await assert.rejects(() => Devkit.scaffoldContract(root, { entry: 'empty.js' }), /No exported symbols found/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('validateItemHandoff skips empty packets, merges entry+exports, and blocks entry path traversal', async () => {
  const outer = await mkdtemp(join(tmpdir(), 'devkit-handoff-outer-'))
  const root = join(outer, 'workspace')
  try {
    await mkdir(root, { recursive: true })
    // Place a secret file outside workspace root
    await writeFile(join(outer, 'outside.js'), 'export function secretFn() {}\n', 'utf8')

    await Devkit.publishContract(root, {
      $id: 'sec-contract',
      methods: { secretFn: {}, localFn: {} },
    })

    // Skipped cases
    assert.deepEqual(await Devkit.validateItemHandoff(root, null), {
      ok: true,
      skipped: true,
      reason: 'no handoff packet',
    })
    assert.deepEqual(await Devkit.validateItemHandoff(root, { entry: 'index.js' }), {
      ok: true,
      skipped: true,
      reason: 'no contract id specified',
    })

    // Path traversal entry '../outside.js' must not be read
    const traversal = await Devkit.validateItemHandoff(root, {
      contractId: 'sec-contract',
      entry: '../outside.js',
    })
    assert.equal(traversal.ok, false)
    assert.equal(traversal.entryExists, false)
    assert.deepEqual(traversal.actualExports, [])
    assert.deepEqual(traversal.missing, ['secretFn', 'localFn'])

    // Missing in-workspace entry still validates explicit exports
    const missingEntry = await Devkit.validateItemHandoff(root, {
      contractId: 'sec-contract',
      entry: 'does-not-exist.js',
      exports: ['secretFn', 'localFn'],
    })
    assert.equal(missingEntry.ok, true)
    assert.equal(missingEntry.entryExists, false)

    // Union of in-workspace entry exports + explicit exports array
    await writeFile(join(root, 'impl.js'), 'export function localFn() {}\n', 'utf8')
    const merged = await Devkit.validateItemHandoff(root, {
      contractId: 'sec-contract',
      entry: 'impl.js',
      exports: ['secretFn'],
    })
    assert.equal(merged.ok, true)
    assert.equal(merged.entryExists, true)
    assert.deepEqual(merged.missing, [])
  } finally {
    await rm(outer, { recursive: true, force: true })
  }
})
