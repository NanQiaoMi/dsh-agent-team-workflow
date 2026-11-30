/**
 * PR-7: structured failure diagnostics.
 *
 * A blind tail of a long test log keeps the runner's verdict line and throws
 * away the assertion. These tests pin that, for the five runners the project
 * supports, the line naming the failure survives a 20 KB log inside a 2 KB
 * budget — and that the budget is never exceeded.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { conflictBlocks, diagnoseFailureOutput } from '../lib/verify-diagnostics.js'

/** `count` filler lines that look like ordinary passing test output. */
function filler(count, prefix = 'ok 1 - passing test') {
  return Array.from({ length: count }, (_, index) => `${prefix} ${index}`)
}

function padTo(text, bytes) {
  const lines = [text]
  let size = text.length
  let index = 0
  while (size < bytes) {
    const line = `# noise ${index} ${'x'.repeat(60)}`
    lines.push(line)
    size += line.length + 1
    index += 1
  }
  return lines.join('\n')
}

test('node:test failure keeps "not ok" and the assertion inside a 20KB log', () => {
  const output = [
    ...filler(300, 'ok 1 - a passing test with a much longer description that pads the log'),
    'not ok 7 - worker brief includes scope map',
    '  ---',
    '  error: |-',
    "    AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
    "    + actual - expected",
    '    + 0',
    '    - 1',
    '  code: ERR_ASSERTION',
    '...',
    ...filler(300, 'ok 99 - a later passing test that also pads the log out'),
    '# tests 500',
    '# pass 499',
    '# fail 1',
  ].join('\n')
  assert.ok(output.length > 20_000)
  const diagnosed = diagnoseFailureOutput(output, { max: 2_000 })
  assert.ok(diagnosed.length <= 2_000)
  assert.match(diagnosed, /not ok 7/)
  assert.match(diagnosed, /AssertionError/)
  assert.match(diagnosed, /# fail 1/)
})

test('jest failure keeps the ● header and the received/expected lines', () => {
  const output = padTo([
    'PASS src/a.test.js',
    'FAIL src/b.test.js',
    '  ● board renders the member roster',
    '',
    '    expect(received).toBe(expected)',
    '',
    '    Expected: 3',
    '    Received: 2',
    '',
    '      at Object.<anonymous> (src/b.test.js:12:19)',
    'Tests:       1 failed, 1 passed, 2 total',
  ].join('\n'), 20_000)
  const diagnosed = diagnoseFailureOutput(output, { max: 2_000 })
  assert.ok(diagnosed.length <= 2_000)
  assert.match(diagnosed, /FAIL src\/b\.test\.js/)
  assert.match(diagnosed, /● board renders/)
  assert.match(diagnosed, /Received: 2/)
  assert.match(diagnosed, /b\.test\.js:12:19/)
})

test('vitest failure keeps the ✕ line and the file:line', () => {
  const output = padTo([
    ' ✓ test/ok.test.ts (3 tests)',
    ' ❯ test/bad.test.ts (2 tests | 1 failed)',
    '   × rejects an empty plan',
    '     → expected true to be false',
    '      ❯ test/bad.test.ts:8:5',
    ' Test Files  1 failed',
  ].join('\n'), 20_000)
  const diagnosed = diagnoseFailureOutput(output, { max: 2_000 })
  assert.ok(diagnosed.length <= 2_000)
  assert.match(diagnosed, /× rejects an empty plan/)
  assert.match(diagnosed, /bad\.test\.ts:8:5/)
})

test('pytest failure keeps FAILED and the E-lines inside a long capture', () => {
  const output = padTo([
    'test_ok.py::test_one PASSED',
    '=================================== FAILURES ===================================',
    '_________________________________ test_two _____________________________________',
    'def test_two():',
    '>       assert add(1, 1) == 3',
    'E       assert 2 == 3',
    'E        +  where 2 = add(1, 1)',
    'FAILED test_bad.py::test_two - assert 2 == 3',
    '1 failed, 1 passed',
  ].join('\n'), 20_000)
  const diagnosed = diagnoseFailureOutput(output, { max: 2_000 })
  assert.ok(diagnosed.length <= 2_000)
  assert.match(diagnosed, /FAILED test_bad\.py::test_two/)
  assert.match(diagnosed, /assert 2 == 3/)
})

test('go test failure keeps --- FAIL: and the panic line', () => {
  const output = padTo([
    '--- PASS: TestOne (0.00s)',
    '--- FAIL: TestTwo (0.01s)',
    '    main_test.go:14: got 2, want 3',
    'panic: runtime error: index out of range [3] with length 3',
  ].join('\n'), 20_000)
  const diagnosed = diagnoseFailureOutput(output, { max: 2_000 })
  assert.ok(diagnosed.length <= 2_000)
  assert.match(diagnosed, /--- FAIL: TestTwo/)
  assert.match(diagnosed, /panic: runtime error/)
})

test('merge conflict output keeps the markers and reports the block lines', () => {
  const output = [
    ...filler(100, 'Auto-merging src/index.js'),
    'CONFLICT (content): Merge conflict in src/index.js',
    '<<<<<<< HEAD',
    'const a = 1',
    '=======',
    'const a = 2',
    '>>>>>>> feat/other',
    ...filler(100, 'Removing src/old.js'),
  ].join('\n')
  const diagnosed = diagnoseFailureOutput(output, { max: 2_000 })
  assert.ok(diagnosed.length <= 2_000)
  assert.match(diagnosed, /CONFLICT \(content\)/)
  assert.match(diagnosed, /<<<<<<< HEAD/)
  assert.match(diagnosed, />>>>>>> feat\/other/)
  assert.match(diagnosed, /conflict markers at line 102-106/)

  const lines = ['a', '<<<<<<< HEAD', 'b', '=======', 'c', '>>>>>>> x', 'd']
  assert.deepEqual(conflictBlocks(lines), [{ start: 2, end: 6 }])
})

test('short output is returned verbatim and empty input yields empty', () => {
  assert.equal(diagnoseFailureOutput('all good', { max: 2_000 }), 'all good')
  assert.equal(diagnoseFailureOutput('', { max: 2_000 }), '')
  assert.equal(diagnoseFailureOutput(null, { max: 2_000 }), '')
})

test('a minified single-line failure is clipped, never over budget', () => {
  const output = `${'x'.repeat(30_000)}Error: boom`
  const diagnosed = diagnoseFailureOutput(output, { max: 1_000 })
  assert.ok(diagnosed.length <= 1_000)
})

test('output without any signal keeps a bounded tail', () => {
  const output = filler(1_000, 'plain line').join('\n')
  const diagnosed = diagnoseFailureOutput(output, { max: 800 })
  assert.ok(diagnosed.length <= 800)
  assert.match(diagnosed, /plain line 999/)
})
