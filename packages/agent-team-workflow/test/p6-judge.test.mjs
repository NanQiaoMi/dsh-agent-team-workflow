/**
 * P6 hidden acceptance judge: TAP parsing, baseline diffing, grading a
 * committed ref and a working tree, out-of-scope writes and run-ref choice.
 * Uses the real fixture files and hidden tests from docs/evidence/live-p6.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { JUDGE_ALLOWED_FILES, diffTrees, judgeRun, listTree, parseTap, teamRunRef } from '../bin/p6-judge.mjs'

const execFileAsync = promisify(execFile)
const EVIDENCE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'evidence', 'live-p6')
const NOW = '2026-12-05T12:00:00.000Z'

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' })
  return stdout.trim()
}

async function withTemp(fn) {
  const root = await mkdtemp(join(tmpdir(), 'atw-p6-judge-'))
  try {
    return await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/** A fixture repo with the real start files, committed on main. */
async function initFixture(dir) {
  await cp(join(EVIDENCE, 'fixture', 'files'), dir, { recursive: true })
  await git(dir, ['init', '-q', '-b', 'main'])
  await git(dir, ['config', 'user.email', 'p6-judge@example.test'])
  await git(dir, ['config', 'user.name', 'P6 Judge Test'])
  await git(dir, ['config', 'commit.gpgsign', 'false'])
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-q', '-m', 'start'])
}

/** Apply a complete, in-scope solution to the working tree. */
async function solve(dir) {
  const normalize = join(dir, 'src', 'normalize.js')
  const source = await readFile(normalize, 'utf8')
  await writeFile(normalize, source.replace('return sum / values.length', 'return values.length === 0 ? 0 : sum / values.length'))
  await writeFile(
    join(dir, 'src', 'summarize.js'),
    'export function summarizeCounts(keys) {\n  const out = {}\n  for (const key of keys) out[key] = (out[key] ?? 0) + 1\n  return out\n}\n',
  )
  await writeFile(
    join(dir, 'test', 'summarize.test.mjs'),
    "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { summarizeCounts } from '../src/summarize.js'\n" +
      "test('counts', () => assert.deepEqual(summarizeCounts(['a', 'b', 'a']), { a: 2, b: 1 }))\n",
  )
  await appendFile(join(dir, 'test', 'normalize.test.mjs'), "\ntest('empty', () => assert.equal(average([]), 0))\n")
  await appendFile(join(dir, 'README.md'), '\n## API\n\n- average\n- normalizeCounts\n- summarizeCounts\n')
}

test('parseTap reads top-level results, handles CRLF and treats SKIP/TODO as not passed', () => {
  const tap = [
    'TAP version 13',
    '# Subtest: a',
    'ok 1 - a',
    '    not ok 1 - nested failure',
    'not ok 2 - b',
    'ok 3 - c # SKIP not ready',
    '1..3',
  ].join('\r\n')
  assert.deepEqual(parseTap(tap), [
    { name: 'a', ok: true },
    { name: 'b', ok: false },
    { name: 'c', ok: false },
  ])
})

test('diffTrees lists added, modified and deleted files and ignores run machinery', async () => {
  await withTemp(async (root) => {
    const before = join(root, 'before')
    const after = join(root, 'after')
    await mkdir(join(before, 'src'), { recursive: true })
    await mkdir(join(after, 'src'), { recursive: true })
    await mkdir(join(after, '.agentteam'), { recursive: true })
    await writeFile(join(before, 'src', 'same.js'), 'x')
    await writeFile(join(after, 'src', 'same.js'), 'x')
    await writeFile(join(before, 'src', 'gone.js'), 'x')
    await writeFile(join(before, 'README.md'), 'a')
    await writeFile(join(after, 'README.md'), 'b')
    await writeFile(join(after, 'src', 'new.js'), 'x')
    await writeFile(join(after, '.agentteam', 'state.json'), '{}')
    assert.deepEqual(await diffTrees(before, after), [
      { path: 'README.md', change: 'modified' },
      { path: 'src/gone.js', change: 'deleted' },
      { path: 'src/new.js', change: 'added' },
    ])
  })
})

test('the untouched fixture fails the hidden cases but passes its own tests', async () => {
  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    await initFixture(fixture)
    const record = await judgeRun({ fixture, ref: 'main', evidence: EVIDENCE, now: NOW })
    assert.equal(record.judgedAt, NOW)
    assert.deepEqual(record.source, { kind: 'ref', ref: 'main' })
    assert.equal(record.projectTests.passed, true)
    assert.equal(record.acceptance.total, 8)
    assert.deepEqual(record.acceptance.failed, [
      'average([]) is 0',
      "summarizeCounts(['a','b','a']) is {a:2,b:1}",
      'README has an API section naming all three functions',
      'normalize tests cover average([])',
      'summarize tests exist',
    ])
    assert.deepEqual(record.changedFiles, [])
    assert.equal(record.passed, false)
  })
})

test('a committed solution on a run branch passes; the working tree is not touched', async () => {
  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    await initFixture(fixture)
    await git(fixture, ['checkout', '-q', '-b', 'agentteam/run-1'])
    await solve(fixture)
    await git(fixture, ['add', '-A'])
    await git(fixture, ['commit', '-q', '-m', 'solve'])
    await git(fixture, ['checkout', '-q', 'main'])
    const record = await judgeRun({ fixture, ref: 'agentteam/run-1', evidence: EVIDENCE, now: NOW })
    assert.equal(record.passed, true, JSON.stringify(record.acceptance.failed))
    assert.equal(record.acceptance.failed.length, 0)
    assert.deepEqual(
      record.changedFiles.map((entry) => entry.path),
      [...JUDGE_ALLOWED_FILES],
    )
    assert.equal(await git(fixture, ['status', '--porcelain']), '')
  })
})

test('a working-tree solution passes; an out-of-scope file fails the run', async () => {
  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    await initFixture(fixture)
    await solve(fixture)
    await mkdir(join(fixture, 'node_modules', 'x'), { recursive: true })
    await writeFile(join(fixture, 'node_modules', 'x', 'index.js'), '')
    const clean = await judgeRun({ fixture, workingTree: true, evidence: EVIDENCE, now: NOW })
    assert.equal(clean.passed, true)
    assert.deepEqual(clean.source, { kind: 'working-tree' })
    await writeFile(join(fixture, 'notes.txt'), 'scratch')
    const dirty = await judgeRun({ fixture, workingTree: true, evidence: EVIDENCE, now: NOW })
    assert.deepEqual(dirty.outOfScope, ['notes.txt'])
    assert.equal(dirty.acceptance.failed.length, 0)
    assert.equal(dirty.passed, false)
  })
})

test('judgeRun needs exactly one source', async () => {
  await assert.rejects(judgeRun({ fixture: '/nonexistent', evidence: EVIDENCE }), /exactly one/)
  await assert.rejects(judgeRun({ fixture: '/nonexistent', ref: 'main', workingTree: true, evidence: EVIDENCE }), /exactly one/)
})

test('teamRunRef prefers the run branch, falls back to the gate commit, else null', async () => {
  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    await initFixture(fixture)
    const head = await git(fixture, ['rev-parse', 'HEAD'])
    await git(fixture, ['branch', 'agentteam/run-1'])
    assert.equal(await teamRunRef({ git: { branch: 'agentteam/run-1' }, integrationGate: { runSha: head } }, fixture), 'agentteam/run-1')
    assert.equal(await teamRunRef({ git: { branch: 'agentteam/gone' }, integrationGate: { runSha: head } }, fixture), head)
    assert.equal(await teamRunRef({ git: { branch: 'agentteam/gone' } }, fixture), null)
    assert.equal(await teamRunRef({}, fixture), null)
  })
})

test('symlinks are detected and rejected in diffTrees and judgeRun (working-tree and committed ref)', async () => {
  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    await initFixture(fixture)
    await solve(fixture)
    // Out-of-scope broken symlink in working tree must be caught without crashing.
    await symlink('/nonexistent/secret-target', join(fixture, 'leak.link'))
    assert.ok((await listTree(fixture)).includes('leak.link'))
    const wtDiff = await diffTrees(join(EVIDENCE, 'fixture', 'files'), fixture)
    assert.ok(wtDiff.some((entry) => entry.path === 'leak.link' && entry.change === 'symlink'))
    const wtResult = await judgeRun({ fixture, workingTree: true, evidence: EVIDENCE, now: NOW })
    assert.equal(wtResult.passed, false)
    assert.ok(wtResult.outOfScope.includes('leak.link'))
    await rm(join(fixture, 'leak.link'))

    // Even replacing an allowed path (README.md) with a committed symlink must fail scope checks.
    await git(fixture, ['checkout', '-q', '-b', 'agentteam/symlink-run'])
    await rm(join(fixture, 'README.md'))
    await symlink('/nonexistent/readme-target', join(fixture, 'README.md'))
    await git(fixture, ['add', '-A'])
    await git(fixture, ['commit', '-q', '-m', 'symlink readme'])
    await git(fixture, ['checkout', '-q', 'main'])
    const refResult = await judgeRun({ fixture, ref: 'agentteam/symlink-run', evidence: EVIDENCE, now: NOW })
    assert.equal(refResult.passed, false)
    assert.ok(refResult.changedFiles.some((entry) => entry.path === 'README.md' && entry.change === 'symlink'))
    assert.ok(refResult.outOfScope.includes('README.md'))
  })
})

test('leading-dash git refs are rejected before invoking git', async () => {
  const seenCalls = []
  const spyExec = async (file, args) => {
    seenCalls.push([file, args])
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  await assert.rejects(
    judgeRun({ fixture: '/nonexistent', ref: '--output=/tmp/pwn', evidence: EVIDENCE }, { exec: spyExec }),
    /invalid git ref/,
  )
  await assert.rejects(
    judgeRun({ fixture: '/nonexistent', ref: '-n', evidence: EVIDENCE }, { exec: spyExec }),
    /invalid git ref/,
  )
  assert.deepEqual(seenCalls, [])

  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    await initFixture(fixture)
    const head = await git(fixture, ['rev-parse', 'HEAD'])
    // Leading-dash branch is skipped without invoking git, falling back to safe runSha.
    const ref = await teamRunRef({ git: { branch: '--exec=evil' }, integrationGate: { runSha: head } }, fixture)
    assert.equal(ref, head)
    assert.equal(await teamRunRef({ git: { branch: '--exec=evil' }, integrationGate: { runSha: '-v' } }, fixture, spyExec), null)
    assert.deepEqual(seenCalls, [])
  })
})

test('.DS_Store files are ignored in listTree, diffTrees and judgeRun', async () => {
  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    await initFixture(fixture)
    await solve(fixture)
    await writeFile(join(fixture, '.DS_Store'), 'mac-meta')
    await writeFile(join(fixture, 'src', '.DS_Store'), 'mac-meta')
    const tree = await listTree(fixture)
    assert.equal(tree.some((entry) => entry.endsWith('.DS_Store')), false)
    const result = await judgeRun({ fixture, workingTree: true, evidence: EVIDENCE, now: NOW })
    assert.equal(result.passed, true, JSON.stringify(result.outOfScope))
    assert.deepEqual(result.outOfScope, [])
  })
})

test('runNodeTests passes a minimal environment without host secrets or NODE_OPTIONS', async () => {
  await withTemp(async (root) => {
    const fixture = join(root, 'fixture')
    await initFixture(fixture)
    await solve(fixture)
    const prevSecret = process.env.P6_TEST_SECRET_TOKEN
    const prevNodeOpts = process.env.NODE_OPTIONS
    process.env.P6_TEST_SECRET_TOKEN = 'super-secret-value'
    process.env.NODE_OPTIONS = '--max-old-space-size=4096'
    const capturedEnvs = []
    try {
      await judgeRun(
        { fixture, workingTree: true, evidence: EVIDENCE, now: NOW },
        {
          exec: async (file, args, options) => {
            if (file === process.execPath) capturedEnvs.push(options.env)
            return { exitCode: 0, stdout: 'TAP version 13\nok 1 - stub\n1..1\n', stderr: '' }
          },
        },
      )
    } finally {
      if (prevSecret === undefined) delete process.env.P6_TEST_SECRET_TOKEN
      else process.env.P6_TEST_SECRET_TOKEN = prevSecret
      if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS
      else process.env.NODE_OPTIONS = prevNodeOpts
    }
    assert.equal(capturedEnvs.length, 2)
    for (const env of capturedEnvs) {
      assert.equal(env.P6_TEST_SECRET_TOKEN, undefined)
      assert.equal(env.NODE_OPTIONS, undefined)
      assert.equal(env.NODE_TEST_CONTEXT, undefined)
      for (const key of Object.keys(env)) {
        assert.ok(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'].includes(key), `unexpected env key ${key}`)
      }
    }
  })
})
