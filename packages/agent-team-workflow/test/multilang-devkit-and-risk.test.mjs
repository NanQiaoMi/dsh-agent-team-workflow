/**
 * Multi-language devkit scanning, workspace quick-map, review-policy risk
 * classification, and contract handoff path-boundary tests (v2.9 Track V1).
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'

import { ensureDevkit, publishContract, scanCodebase, validateItemHandoff } from '../lib/devkit.js'
import { detectProjectRuntime } from '../lib/devkit/scanner.js'
import { renderWorkerBrief } from '../lib/protocol.js'
import { classifyDiffRisk } from '../lib/review-policy.js'
import { buildWorkspaceQuickMap, WORKSPACE_MAP_BUDGET } from '../lib/workspace-map.js'

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('scanCodebase detects Python projects with pytest, unittest, or null testRunner', async () => {
  // 1. pyproject.toml with [tool.pytest.ini_options] + src-layout + tests/
  await withTempDir('atw-py-pytest-', async (root) => {
    await writeFile(
      join(root, 'pyproject.toml'),
      '[project]\nname = "demo-py"\n\n[tool.pytest.ini_options]\naddopts = "-q"\n',
      'utf8',
    )
    await mkdir(join(root, 'src', 'demo_py'), { recursive: true })
    await mkdir(join(root, 'tests'), { recursive: true })
    await writeFile(join(root, 'src', 'demo_py', '__init__.py'), 'VERSION = "0.1"\n', 'utf8')
    await writeFile(join(root, 'tests', 'test_core.py'), 'def test_ok(): assert True\n', 'utf8')
    await writeFile(join(root, 'tests', 'helpers_test.py'), 'def test_helper(): assert True\n', 'utf8')

    const manifest = await scanCodebase(root)
    assert.equal(manifest.project, 'demo-py')
    assert.equal(manifest.runtime.type, 'python')
    assert.equal(manifest.runtime.module, null)
    assert.equal(manifest.runtime.testRunner, 'pytest')
    assert.equal(manifest.commands.test.command, 'pytest')
    assert.equal(manifest.modules.demo_py.entry, 'src/demo_py/__init__.py')
    assert.deepEqual(manifest.modules.demo_py.tests, ['tests/helpers_test.py', 'tests/test_core.py'])
  })

  // 2. pytest.ini + flat-layout package
  await withTempDir('atw-py-flat-', async (root) => {
    await writeFile(join(root, 'pytest.ini'), '[pytest]\ntestpaths = tests\n', 'utf8')
    await mkdir(join(root, 'mylib'), { recursive: true })
    await mkdir(join(root, 'tests'), { recursive: true })
    await writeFile(join(root, 'mylib', '__init__.py'), '', 'utf8')
    await writeFile(join(root, 'tests', 'test_mylib.py'), 'def test_x(): pass\n', 'utf8')

    const manifest = await scanCodebase(root)
    assert.equal(manifest.runtime.type, 'python')
    assert.equal(manifest.runtime.testRunner, 'pytest')
    assert.equal(manifest.modules.mylib.entry, 'mylib/__init__.py')
    assert.deepEqual(manifest.modules.mylib.tests, ['tests/test_mylib.py'])
  })

  // 3. setup.cfg with metadata + [tool:pytest]
  await withTempDir('atw-py-setupcfg-', async (root) => {
    await writeFile(join(root, 'setup.cfg'), '[metadata]\nname = cfg-pkg\n\n[tool:pytest]\nminversion = 7.0\n', 'utf8')
    const manifest = await scanCodebase(root)
    assert.equal(manifest.project, 'cfg-pkg')
    assert.equal(manifest.runtime.type, 'python')
    assert.equal(manifest.runtime.testRunner, 'pytest')
  })

  // 4. tox.ini indicating python -m unittest
  await withTempDir('atw-py-unittest-', async (root) => {
    await writeFile(join(root, 'tox.ini'), '[testenv]\ncommands = python -m unittest discover\n', 'utf8')
    const manifest = await scanCodebase(root)
    assert.equal(manifest.runtime.type, 'python')
    assert.equal(manifest.runtime.testRunner, 'python -m unittest')
  })

  // 5. setup.py with test_suite -> unittest
  await withTempDir('atw-py-setuppy-ut-', async (root) => {
    await writeFile(join(root, 'setup.py'), 'from setuptools import setup\nsetup(name="x", test_suite="tests")\n', 'utf8')
    const manifest = await scanCodebase(root)
    assert.equal(manifest.runtime.type, 'python')
    assert.equal(manifest.runtime.testRunner, 'python -m unittest')
  })

  // 6. Bare pyproject.toml without pytest/unittest (comment mentioning pytest must be ignored)
  await withTempDir('atw-py-bare-', async (root) => {
    await writeFile(join(root, 'pyproject.toml'), '[project]\nname = "bare-py"\n# maybe pytest later\n', 'utf8')
    const manifest = await scanCodebase(root)
    assert.equal(manifest.project, 'bare-py')
    assert.equal(manifest.runtime.type, 'python')
    assert.equal(manifest.runtime.testRunner, null)
    assert.deepEqual(manifest.commands, {})
  })

  // 7. pyproject.toml + tests/conftest.py -> pytest
  await withTempDir('atw-py-conftest-', async (root) => {
    await writeFile(join(root, 'pyproject.toml'), '[project]\nname = "conf-py"\n', 'utf8')
    await mkdir(join(root, 'tests'), { recursive: true })
    await writeFile(join(root, 'tests', 'conftest.py'), 'import pytest\n', 'utf8')
    const manifest = await scanCodebase(root)
    assert.equal(manifest.runtime.type, 'python')
    assert.equal(manifest.runtime.testRunner, 'pytest')
  })
})

test('scanCodebase detects Go projects, packages, and colocated *_test.go files', async () => {
  await withTempDir('atw-go-', async (root) => {
    await writeFile(join(root, 'go.mod'), 'module example.com/gdemo\n\ngo 1.22\n', 'utf8')
    await writeFile(join(root, 'main.go'), 'package main\nfunc main() {}\n', 'utf8')
    await writeFile(join(root, 'main_test.go'), 'package main\n', 'utf8')
    await mkdir(join(root, 'pkg', 'math'), { recursive: true })
    await writeFile(join(root, 'pkg', 'math', 'math.go'), 'package math\n', 'utf8')
    await writeFile(join(root, 'pkg', 'math', 'math_test.go'), 'package math\n', 'utf8')
    await mkdir(join(root, 'internal', 'cache'), { recursive: true })
    await writeFile(join(root, 'internal', 'cache', 'store.go'), 'package cache\n', 'utf8')

    const manifest = await scanCodebase(root)
    assert.equal(manifest.project, 'example.com/gdemo')
    assert.equal(manifest.runtime.type, 'go')
    assert.equal(manifest.runtime.module, null)
    assert.equal(manifest.runtime.testRunner, 'go test ./...')
    assert.equal(manifest.commands.test.command, 'go test ./...')
    assert.equal(manifest.modules.root.entry, 'main.go')
    assert.deepEqual(manifest.modules.root.tests, ['main_test.go'])
    assert.equal(manifest.modules.math.entry, 'pkg/math/math.go')
    assert.deepEqual(manifest.modules.math.tests, ['pkg/math/math_test.go'])
    assert.equal(manifest.modules.cache.entry, 'internal/cache/store.go')
  })
})

test('scanCodebase detects Rust crates, workspace members, and tests/*.rs', async () => {
  await withTempDir('atw-rust-', async (root) => {
    await writeFile(join(root, 'Cargo.toml'), '[package]\nname = "oxide"\nversion = "0.1.0"\n', 'utf8')
    await mkdir(join(root, 'src'), { recursive: true })
    await mkdir(join(root, 'tests'), { recursive: true })
    await writeFile(join(root, 'src', 'lib.rs'), 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n', 'utf8')
    await writeFile(join(root, 'tests', 'integration.rs'), '#[test]\nfn it_works() {}\n', 'utf8')
    await mkdir(join(root, 'crates', 'core', 'src'), { recursive: true })
    await mkdir(join(root, 'crates', 'core', 'tests'), { recursive: true })
    await writeFile(join(root, 'crates', 'core', 'Cargo.toml'), '[package]\nname = "oxide-core"\n', 'utf8')
    await writeFile(join(root, 'crates', 'core', 'src', 'lib.rs'), 'pub fn core() {}\n', 'utf8')
    await writeFile(join(root, 'crates', 'core', 'tests', 'core_api.rs'), '#[test]\nfn api() {}\n', 'utf8')

    const manifest = await scanCodebase(root)
    assert.equal(manifest.project, 'oxide')
    assert.equal(manifest.runtime.type, 'rust')
    assert.equal(manifest.runtime.module, null)
    assert.equal(manifest.runtime.testRunner, 'cargo test')
    assert.equal(manifest.commands.test.command, 'cargo test')
    assert.equal(manifest.modules.root.entry, 'src/lib.rs')
    assert.deepEqual(manifest.modules.root.tests, ['tests/integration.rs'])
    assert.equal(manifest.modules['oxide-core'].entry, 'crates/core/src/lib.rs')
    assert.deepEqual(manifest.modules['oxide-core'].tests, ['crates/core/tests/core_api.rs'])
  })
})

test('scanCodebase preserves Node behavior and reports unknown with null testRunner when no manifest exists', async () => {
  // Node with scripts.test and also a helper pyproject.toml -> Node wins
  await withTempDir('atw-mixed-node-', async (root) => {
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'node-primary', type: 'module', scripts: { test: 'node --test' } }),
      'utf8',
    )
    await writeFile(join(root, 'pyproject.toml'), '[project]\nname = "helper"\n', 'utf8')
    const manifest = await scanCodebase(root)
    assert.equal(manifest.project, 'node-primary')
    assert.equal(manifest.runtime.type, 'node')
    assert.equal(manifest.runtime.module, 'esm')
    assert.equal(manifest.runtime.testRunner, 'npm test')
  })

  // Unknown repo (no package.json, pyproject.toml, go.mod, Cargo.toml)
  await withTempDir('atw-unknown-', async (root) => {
    await writeFile(join(root, 'README.md'), '# hello\n', 'utf8')
    const manifest = await scanCodebase(root)
    assert.equal(manifest.project, basename(root))
    assert.equal(manifest.runtime.type, 'unknown')
    assert.equal(manifest.runtime.module, null)
    assert.equal(manifest.runtime.testRunner, null)
    assert.deepEqual(manifest.commands, {})

    const detected = await detectProjectRuntime(root)
    assert.deepEqual(detected.runtime, { type: 'unknown', module: null, testRunner: null })
  })
})

test('buildWorkspaceQuickMap emits multi-language test runners and omits Test line when testRunner is null', async () => {
  // Python with pytest (no devkit manifest yet)
  await withTempDir('atw-ws-py-pytest-', async (cwd) => {
    await writeFile(join(cwd, 'pytest.ini'), '[pytest]\n', 'utf8')
    await mkdir(join(cwd, 'pkg', '__pycache__'), { recursive: true })
    await writeFile(join(cwd, 'pkg', 'app.py'), 'def run(): pass\n', 'utf8')
    await writeFile(join(cwd, 'pkg', '__pycache__', 'app.py'), '', 'utf8')

    const map = await buildWorkspaceQuickMap({ cwd, item: { writeScopes: ['pkg/'] } })
    assert.ok(map.length <= WORKSPACE_MAP_BUDGET)
    assert.match(map, /Files: pkg\/app\.py/)
    assert.match(map, /^Test: pytest$/m)
    assert.doesNotMatch(map, /node --test/)
    assert.doesNotMatch(map, /__pycache__/)
  })

  // Python without pytest/unittest -> omits Test line both before and after ensureDevkit
  await withTempDir('atw-ws-py-none-', async (cwd) => {
    await writeFile(join(cwd, 'pyproject.toml'), '[project]\nname = "no-runner"\n', 'utf8')
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'core.py'), 'x = 1\n', 'utf8')

    const mapBefore = await buildWorkspaceQuickMap({ cwd, item: { writeScopes: ['src/'] } })
    assert.match(mapBefore, /Files: src\/core\.py/)
    assert.doesNotMatch(mapBefore, /Test:/)
    assert.doesNotMatch(mapBefore, /node --test/)

    await ensureDevkit(cwd, { refresh: true })
    const mapAfter = await buildWorkspaceQuickMap({ cwd, item: { writeScopes: ['src/'] } })
    assert.doesNotMatch(mapAfter, /Test:/)
    assert.doesNotMatch(mapAfter, /node --test/)
  })

  // Go repo
  await withTempDir('atw-ws-go-', async (cwd) => {
    await writeFile(join(cwd, 'go.mod'), 'module example.com/app\n', 'utf8')
    await mkdir(join(cwd, 'pkg'), { recursive: true })
    await writeFile(join(cwd, 'pkg', 'srv.go'), 'package pkg\n', 'utf8')

    const map = await buildWorkspaceQuickMap({ cwd, item: { writeScopes: ['pkg/'] } })
    assert.match(map, /Files: pkg\/srv\.go/)
    assert.match(map, /^Test: go test \.\/\.\.\.$/m)
    assert.doesNotMatch(map, /node --test/)
  })

  // Rust repo
  await withTempDir('atw-ws-rust-', async (cwd) => {
    await writeFile(join(cwd, 'Cargo.toml'), '[package]\nname = "rs"\n', 'utf8')
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'lib.rs'), 'pub fn f() {}\n', 'utf8')

    const map = await buildWorkspaceQuickMap({ cwd, item: { writeScopes: ['src/'] } })
    assert.match(map, /Files: src\/lib\.rs/)
    assert.match(map, /^Test: cargo test$/m)
    assert.doesNotMatch(map, /node --test/)
  })

  // Unknown repo (no manifest) -> omits Test line and never emits node --test
  await withTempDir('atw-ws-unknown-', async (cwd) => {
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'script.py'), 'print(1)\n', 'utf8')

    const map = await buildWorkspaceQuickMap({ cwd, item: { writeScopes: ['src/'] } })
    assert.match(map, /Files: src\/script\.py/)
    assert.doesNotMatch(map, /Test:/)
    assert.doesNotMatch(map, /node --test/)

    const brief = renderWorkerBrief(
      { objective: 'demo', acceptanceCriteria: ['ok'], constraints: [] },
      {
        id: 'W1',
        subject: 'task',
        owner: 'impl',
        role: 'implementer',
        status: 'pending',
        blockedBy: [],
        definitionOfDone: ['done'],
        writeScopes: ['src/'],
        taskId: null,
        evidenceOptional: false,
        git: {},
      },
      [],
      'fresh',
      { workspaceMap: map },
    ).prompt
    assert.ok(Buffer.byteLength(brief) < 4600)
    assert.doesNotMatch(brief, /Test: node --test/)
  })
})

test('classifyDiffRisk covers Python, Go, and Rust build configs and test files without altering JS/TS risk', () => {
  const highRiskBuildFiles = [
    'pyproject.toml',
    'services/api/pyproject.toml',
    'setup.py',
    'setup.cfg',
    'requirements.txt',
    'requirements-dev.txt',
    'reqs/requirements_test.txt',
    'go.mod',
    'go.sum',
    'Cargo.toml',
    'Cargo.lock',
    'crates/core/Cargo.toml',
  ]
  for (const file of highRiskBuildFiles) {
    const risk = classifyDiffRisk({ files: [file], diff: `+++ b/${file}\n+dep = "1.0"\n` })
    assert.equal(risk.depth, 'deep', `${file} must trigger deep review`)
    assert.ok(risk.highRiskFiles.includes(file), `${file} must be listed in highRiskFiles`)
    assert.notEqual(risk.profile, 'docs', `${file} must not be classified as docs profile`)
  }

  const testOnlyFiles = [
    'test_parser.py',
    'pkg/test_math.py',
    'pkg/math_test.py',
    'pkg/math/math_test.go',
    'tests/integration.rs',
    'src/parser_test.rs',
  ]
  for (const file of testOnlyFiles) {
    const risk = classifyDiffRisk({ files: [file], diff: `+++ b/${file}\n+assert True\n` })
    assert.equal(risk.depth, 'light', `${file} should be light review`)
    assert.equal(risk.profile, 'tests', `${file} should use tests profile`)
    assert.deepEqual(risk.highRiskFiles, [])
  }

  // Regular source files stay standard / code
  for (const file of ['src/app.py', 'pkg/math/math.go', 'src/lib.rs']) {
    const risk = classifyDiffRisk({ files: [file], diff: `+++ b/${file}\n+code\n` })
    assert.equal(risk.depth, 'standard', `${file} should be standard review`)
    assert.equal(risk.profile, 'code', `${file} should use code profile`)
  }

  // Docs remain light / docs (including .txt that is not requirements*.txt)
  for (const file of ['docs/guide.rst', 'README.md', 'docs/notes.txt']) {
    const risk = classifyDiffRisk({ files: [file], diff: `+++ b/${file}\n+doc line\n` })
    assert.equal(risk.depth, 'light')
    assert.equal(risk.profile, 'docs')
  }

  // Existing JS/TS behavior preserved
  assert.equal(classifyDiffRisk({ files: ['package.json'] }).depth, 'deep')
  assert.equal(classifyDiffRisk({ files: ['src/auth/guard.js'] }).profile, 'security')
  const jsTest = classifyDiffRisk({ files: ['src/calc.test.ts'], diff: '+++ b/src/calc.test.ts\n+ok\n' })
  assert.equal(jsTest.depth, 'light')
  assert.equal(jsTest.profile, 'tests')
})

test('validateItemHandoff rejects sibling-prefix escapes and symlink escapes, while allowing dotdot-prefixed filenames inside cwd', async () => {
  await withTempDir('atw-handoff-boundary-', async (outer) => {
    const repo = join(outer, 'repo')
    const siblingEvil = join(outer, 'repo-evil')
    await mkdir(repo, { recursive: true })
    await mkdir(siblingEvil, { recursive: true })

    await writeFile(join(siblingEvil, 'secret.js'), 'export function stolen() {}\n', 'utf8')
    await writeFile(join(repo, '..legit.js'), 'export function stolen() {}\n', 'utf8')
    await symlink(join(siblingEvil, 'secret.js'), join(repo, 'link-escape.js'))

    await publishContract(repo, {
      $id: 'boundary-contract',
      methods: { stolen: {} },
    })

    // 1. Relative sibling-prefix escape: ../repo-evil/secret.js starts with `/.../repo` as a raw string!
    const relEscape = await validateItemHandoff(repo, {
      contractId: 'boundary-contract',
      entry: '../repo-evil/secret.js',
    })
    assert.equal(relEscape.ok, false)
    assert.equal(relEscape.entryExists, false)
    assert.deepEqual(relEscape.actualExports, [])

    // 2. Absolute sibling-prefix escape
    const absEscape = await validateItemHandoff(repo, {
      contractId: 'boundary-contract',
      entry: join(siblingEvil, 'secret.js'),
    })
    assert.equal(absEscape.ok, false)
    assert.equal(absEscape.entryExists, false)
    assert.deepEqual(absEscape.actualExports, [])

    // 3. Symlink inside repo pointing to sibling-evil
    const symEscape = await validateItemHandoff(repo, {
      contractId: 'boundary-contract',
      entry: 'link-escape.js',
    })
    assert.equal(symEscape.ok, false)
    assert.equal(symEscape.entryExists, false)
    assert.deepEqual(symEscape.actualExports, [])

    // 4. Legitimate in-workspace file whose name begins with `..`
    const legit = await validateItemHandoff(repo, {
      contractId: 'boundary-contract',
      entry: '..legit.js',
    })
    assert.equal(legit.ok, true)
    assert.equal(legit.entryExists, true)
    assert.deepEqual(legit.missing, [])
  })
})

test('concurrent publishContract and ensureDevkit writes do not collide on temp files', async () => {
  await withTempDir('atw-devkit-concurrent-', async (root) => {
    await writeFile(join(root, 'pyproject.toml'), '[project]\nname = "conc"\n', 'utf8')
    const ops = []
    for (let i = 0; i < 12; i += 1) {
      ops.push(
        publishContract(root, {
          $id: 'shared-contract',
          version: `1.0.${i}`,
          methods: { ping: {} },
        }),
      )
      ops.push(ensureDevkit(root, { refresh: true }))
    }
    const results = await Promise.all(ops)
    assert.equal(results.length, 24)
  })
})
