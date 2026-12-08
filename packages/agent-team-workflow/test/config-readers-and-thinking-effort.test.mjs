import assert from 'node:assert/strict'
import test from 'node:test'

import {
  clampInt,
  readBool,
  readCommands,
  readHooks,
  readRoles,
  readString,
  readWorkflows,
  readWorktreeMode,
} from '../lib/config/readers.js'
import {
  BUDGET_DOWNGRADE_RATIO,
  computeBudgetPressure,
  mapTierToEffort,
} from '../lib/thinking-effort.js'

// ============================================================================
// lib/config/readers.js
// ============================================================================

test('clampInt: handles valid numbers, numeric strings, truncation, bounds, and invalid inputs', () => {
  assert.equal(clampInt(5, 10, 1, 20), 5)
  assert.equal(clampInt('12', 10, 1, 20), 12)
  assert.equal(clampInt(7.9, 10, 1, 20), 7)
  assert.equal(clampInt(-3.7, 10, -10, 10), -3)
  assert.equal(clampInt(1, 10, 1, 20), 1)
  assert.equal(clampInt(20, 10, 1, 20), 20)
  assert.equal(clampInt(0, 10, 1, 20), 1)
  assert.equal(clampInt(99, 10, 1, 20), 20)
  assert.equal(clampInt('-5', 10, 0, 10), 0)

  // Invalid / non-finite values fall back
  assert.equal(clampInt(null, 10, 1, 20), 10)
  assert.equal(clampInt(undefined, 10, 1, 20), 10)
  assert.equal(clampInt('', 10, 1, 20), 10)
  assert.equal(clampInt('abc', 10, 1, 20), 10)
  assert.equal(clampInt(Number.NaN, 10, 1, 20), 10)
  assert.equal(clampInt(Number.POSITIVE_INFINITY, 10, 1, 20), 10)
  assert.equal(clampInt(Number.NEGATIVE_INFINITY, 10, 1, 20), 10)
  assert.equal(clampInt({}, 10, 1, 20), 10)
})

test('readWorkflows: validates names, deep-clones objects, skips invalid/oversized/circular, and caps at 32', () => {
  assert.deepEqual(readWorkflows(null), {})
  assert.deepEqual(readWorkflows(undefined), {})
  assert.deepEqual(readWorkflows([]), {})
  assert.deepEqual(readWorkflows('wf'), {})

  const circular = {}
  circular.self = circular

  const big = { payload: 'x'.repeat(33 * 1024) }
  const source = {
    'valid-flow-1': { description: 'ok', steps: [1, 2] },
    '  trimmed-ok  ': { enabled: true },
    InvalidUpper: { ok: true },
    'bad_underscore': { ok: true },
    '-leading': { ok: true },
    'trailing-': { ok: true },
    'double--hyphen': { ok: true },
    ['a'.repeat(41)]: { ok: true },
    ['a'.repeat(40)]: { maxLenName: true },
    'null-val': null,
    'arr-val': [1, 2, 3],
    'prim-val': 'hello',
    'circular-val': circular,
    'oversized-val': big,
  }

  const result = readWorkflows(source)
  assert.deepEqual(Object.keys(result).sort(), ['a'.repeat(40), 'trimmed-ok', 'valid-flow-1'])
  assert.deepEqual(result['valid-flow-1'], { description: 'ok', steps: [1, 2] })

  // Deep clone check
  source['valid-flow-1'].steps.push(3)
  assert.deepEqual(result['valid-flow-1'].steps, [1, 2])

  // Cap at 32 entries
  const many = {}
  for (let i = 0; i < 40; i += 1) many[`flow-${i}`] = { i }
  const capped = readWorkflows(many)
  assert.equal(Object.keys(capped).length, 32)
})

test('readHooks: normalizes known events, validates fields, truncates strings, and caps at 8 per event', () => {
  const empty = { taskCreated: [], taskCompleted: [], teammateIdle: [] }
  assert.deepEqual(readHooks(null), empty)
  assert.deepEqual(readHooks(undefined), empty)
  assert.deepEqual(readHooks([]), empty)
  assert.deepEqual(readHooks('bad'), empty)

  const longCmd = 'c'.repeat(5000)
  const longCwd = 'd'.repeat(2000)
  const result = readHooks({
    unknownEvent: [{ command: 'echo ignored' }],
    taskCreated: 'not-an-array',
    taskCompleted: [
      null,
      {},
      { command: '   ' },
      { command: '  npm test  ', timeoutMs: 5000, cwd: '  /tmp/proj  ' },
      { command: 'echo float', timeoutMs: 12.5, cwd: '   ' },
      { command: longCmd, timeoutMs: '100', cwd: longCwd },
    ],
    teammateIdle: Array.from({ length: 12 }, (_, i) => ({ command: `echo ${i}` })),
  })

  assert.deepEqual(result.taskCreated, [])
  assert.equal(result.taskCompleted.length, 3)
  assert.deepEqual(result.taskCompleted[0], { command: 'npm test', timeoutMs: 5000, cwd: '/tmp/proj' })
  assert.deepEqual(result.taskCompleted[1], { command: 'echo float' })
  assert.equal(result.taskCompleted[2].command.length, 4000)
  assert.equal(result.taskCompleted[2].cwd.length, 1024)
  assert.equal(result.taskCompleted[2].timeoutMs, undefined)
  assert.equal(result.teammateIdle.length, 8)
  assert.equal(result.teammateIdle[7].command, 'echo 7')
})

test('readRoles: normalizes role definitions, clamps maxTokens, filters tool policies, and caps at 32 roles', () => {
  assert.deepEqual(readRoles(null), {})
  assert.deepEqual(readRoles(undefined), {})
  assert.deepEqual(readRoles([]), {})

  const tooManyTools = Array.from({ length: 80 }, (_, i) => `tool_${String.fromCharCode(97 + (i % 26))}_${'a'.repeat(Math.floor(i / 26) + 1)}`)
  const result = readRoles({
    '  Senior-Worker  ': {
      provider: '  anthropic  ',
      llmProvider: '  claude  ',
      model: '  sonnet-4  ',
      thinking: '  HIGH  ',
      maxTokens: '4096',
      prompt: '  Be careful  ',
      deny: ['git_push', 'git_push', 'team_flow:delete', 'INVALID!', 'bad-dash', 123, ''],
      allow: tooManyTools,
      readOnly: true,
    },
    'clamped-low': { maxTokens: 10, readOnly: 'true' },
    'clamped-high': { maxTokens: 9_999_999, thinking: 'unknown-tier' },
    'invalid-tokens': { maxTokens: 0, model: 'm1' },
    'empty-role': { thinking: 'bogus', maxTokens: -5, deny: ['BAD!'] },
    'bad_name': { model: 'ignored' },
    'null-role': null,
    'prim-role': 'nope',
  })

  assert.deepEqual(Object.keys(result).sort(), ['clamped-high', 'clamped-low', 'invalid-tokens', 'senior-worker'])
  assert.equal(result['senior-worker'].provider, 'anthropic')
  assert.equal(result['senior-worker'].llmProvider, 'claude')
  assert.equal(result['senior-worker'].model, 'sonnet-4')
  assert.equal(result['senior-worker'].thinking, 'high')
  assert.equal(result['senior-worker'].maxTokens, 4096)
  assert.equal(result['senior-worker'].prompt, 'Be careful')
  assert.deepEqual(result['senior-worker'].deny, ['git_push', 'team_flow:delete'])
  assert.equal(result['senior-worker'].allow.length, 64)
  assert.equal(result['senior-worker'].readOnly, true)

  assert.deepEqual(result['clamped-low'], { maxTokens: 256 })
  assert.deepEqual(result['clamped-high'], { maxTokens: 1_000_000 })
  assert.deepEqual(result['invalid-tokens'], { model: 'm1' })

  // Cap at 32 roles
  const many = {}
  for (let i = 0; i < 40; i += 1) many[`role-${i}`] = { model: `m-${i}` }
  assert.equal(Object.keys(readRoles(many)).length, 32)
})

test('readCommands: accepts string and object entries, clamps timeoutSeconds, filters invalid, and caps at 16', () => {
  assert.deepEqual(readCommands(null), [])
  assert.deepEqual(readCommands('npm test'), [])

  const result = readCommands([
    '  npm test  ',
    '   ',
    null,
    42,
    ['nested'],
    { command: '   ' },
    { command: '  node --test  ', timeoutSeconds: 45.8, allowedFailure: true },
    { command: 'fast', timeoutSeconds: 0.2, allowedFailure: 'true' },
    { command: 'slow', timeoutSeconds: 99999 },
    { command: 'neg', timeoutSeconds: -5 },
    { command: 'inf', timeoutSeconds: Number.POSITIVE_INFINITY },
  ])

  assert.deepEqual(result, [
    'npm test',
    { command: 'node --test', timeoutSeconds: 45, allowedFailure: true },
    { command: 'fast', timeoutSeconds: 1 },
    { command: 'slow', timeoutSeconds: 3600 },
    { command: 'neg' },
    { command: 'inf' },
  ])

  const many = Array.from({ length: 25 }, (_, i) => `cmd-${i}`)
  const capped = readCommands(many)
  assert.equal(capped.length, 16)
  assert.equal(capped[15], 'cmd-15')
})

test('readWorktreeMode: handles legacy booleans, valid modes, and invalid values', () => {
  assert.equal(readWorktreeMode(true), 'parallel')
  assert.equal(readWorktreeMode(false), 'off')
  assert.equal(readWorktreeMode(undefined), 'off')
  assert.equal(readWorktreeMode(null), 'off')
  assert.equal(readWorktreeMode('parallel'), 'parallel')
  assert.equal(readWorktreeMode('  SERIAL  '), 'serial')
  assert.equal(readWorktreeMode('Off'), 'off')
  assert.equal(readWorktreeMode('invalid'), 'off')
  assert.equal(readWorktreeMode(123), 'off')
  assert.equal(readWorktreeMode({}), 'off')
})

test('readBool: handles booleans, exact true/false strings, and fallback', () => {
  assert.equal(readBool(true, false), true)
  assert.equal(readBool(false, true), false)
  assert.equal(readBool('true', false), true)
  assert.equal(readBool('false', true), false)
  assert.equal(readBool('TRUE', false), false)
  assert.equal(readBool('1', false), false)
  assert.equal(readBool(1, false), false)
  assert.equal(readBool(0, true), true)
  assert.equal(readBool(null, true), true)
  assert.equal(readBool(undefined, false), false)
})

test('readString: trims, truncates to maxLength, and falls back on non-string or blank', () => {
  assert.equal(readString('  hello  ', 'fb'), 'hello')
  assert.equal(readString('   ', 'fb'), 'fb')
  assert.equal(readString('', 'fb'), 'fb')
  assert.equal(readString(null, 'fb'), 'fb')
  assert.equal(readString(undefined, 'fb'), 'fb')
  assert.equal(readString(123, 'fb'), 'fb')
  assert.equal(readString('abcdef', 'fb', 4), 'abcd')
  assert.equal(readString('a'.repeat(5000), 'fb').length, 4096)
})

// ============================================================================
// lib/thinking-effort.js
// ============================================================================

test('BUDGET_DOWNGRADE_RATIO is 0.8', () => {
  assert.equal(BUDGET_DOWNGRADE_RATIO, 0.8)
})

test('mapTierToEffort: inherit, unsupported-model, single-effort, and exact matches', () => {
  // inherit / null / undefined / empty
  assert.deepEqual(mapTierToEffort(null, { efforts: ['low', 'high'] }), {
    effort: undefined,
    preserveInherited: true,
    reason: 'inherit',
    supported: ['low', 'high'],
  })
  assert.deepEqual(mapTierToEffort('inherit', { efforts: [{ id: 'low' }, { id: 'high' }] }), {
    effort: undefined,
    preserveInherited: true,
    reason: 'inherit',
    supported: ['low', 'high'],
  })
  assert.deepEqual(mapTierToEffort('', null), {
    effort: undefined,
    preserveInherited: true,
    reason: 'inherit',
    supported: [],
  })

  // unsupported-model
  assert.deepEqual(mapTierToEffort('high', null), {
    effort: undefined,
    reason: 'unsupported-model',
    supported: [],
  })
  assert.deepEqual(mapTierToEffort('high', { efforts: ['', '   ', { id: '' }, 42] }), {
    effort: undefined,
    reason: 'unsupported-model',
    supported: [],
  })

  // single-effort (with duplicate entries deduplicated)
  assert.deepEqual(mapTierToEffort('max', { efforts: ['medium', { id: 'medium' }] }), {
    effort: 'medium',
    reason: 'single-effort',
    supported: ['medium'],
  })

  // exact match preserves original casing
  assert.deepEqual(mapTierToEffort('  HIGH  ', { efforts: ['Low', 'High'] }), {
    effort: 'High',
    reason: 'exact',
    supported: ['Low', 'High'],
  })
})

test('mapTierToEffort: semantic fallback mapping for off, low, medium (low/high bias), high, max, and unknown tiers', () => {
  // off -> none / minimal / low / supported[0]
  assert.equal(mapTierToEffort('off', { efforts: ['none', 'high'] }).effort, 'none')
  assert.equal(mapTierToEffort('off', { efforts: ['minimal', 'high'] }).effort, 'minimal')
  assert.equal(mapTierToEffort('off', { efforts: ['low', 'high'] }).effort, 'low')
  assert.equal(mapTierToEffort('off', { efforts: ['alpha', 'beta'] }).effort, 'alpha')

  // low -> minimal / activeEfforts[0] / supported[0]
  assert.equal(mapTierToEffort('low', { efforts: ['off', 'minimal', 'high'] }).effort, 'minimal')
  assert.equal(mapTierToEffort('low', { efforts: ['off', 'balanced', 'max'] }).effort, 'balanced')
  assert.equal(mapTierToEffort('low', { efforts: ['off', 'none'] }).effort, 'off')

  // medium -> mid / balanced / bias low vs bias high
  assert.equal(mapTierToEffort('medium', { efforts: ['low', 'mid', 'high'] }).effort, 'mid')
  assert.equal(mapTierToEffort('medium', { efforts: ['low', 'balanced', 'high'] }).effort, 'balanced')
  assert.equal(mapTierToEffort('medium', { efforts: ['low', 'high'] }).effort, 'low')
  assert.equal(mapTierToEffort('medium', { efforts: ['low', 'high'] }, { bias: 'high' }).effort, 'high')
  assert.equal(mapTierToEffort('medium', { efforts: ['off', 'tier1', 'tier2', 'tier3'] }).effort, 'tier1')
  assert.equal(mapTierToEffort('medium', { efforts: ['off', 'tier1', 'tier2', 'tier3'] }, { bias: 'high' }).effort, 'tier2')
  assert.equal(mapTierToEffort('medium', { efforts: ['off', 'none'] }, { bias: 'high' }).effort, 'off')

  // high -> xhigh / max / activeEfforts.at(-1) / supported.at(-1)
  assert.equal(mapTierToEffort('high', { efforts: ['low', 'xhigh', 'max'] }).effort, 'xhigh')
  assert.equal(mapTierToEffort('high', { efforts: ['low', 'max'] }).effort, 'max')
  assert.equal(mapTierToEffort('high', { efforts: ['off', 'tier1', 'tier2'] }).effort, 'tier2')
  assert.equal(mapTierToEffort('high', { efforts: ['off', 'none'] }).effort, 'none')

  // max -> xhigh / high / activeEfforts.at(-1) / supported.at(-1)
  assert.equal(mapTierToEffort('max', { efforts: ['low', 'high', 'xhigh'] }).effort, 'xhigh')
  assert.equal(mapTierToEffort('max', { efforts: ['low', 'high'] }).effort, 'high')
  assert.equal(mapTierToEffort('max', { efforts: ['off', 'tier1', 'tier2'] }).effort, 'tier2')
  assert.equal(mapTierToEffort('max', { efforts: ['off', 'none'] }).effort, 'none')

  // unknown tier -> unmapped
  const unmapped = mapTierToEffort('ultra', { efforts: ['low', 'high'] })
  assert.deepEqual(unmapped, { effort: undefined, reason: 'unmapped', supported: ['low', 'high'] })

  // Invariant: whenever effort !== undefined, supported.includes(effort)
  const effortSets = [
    ['off', 'low', 'medium', 'high', 'max'],
    ['none', 'minimal', 'balanced', 'xhigh'],
    ['off', 'none'],
    ['alpha', 'beta', 'gamma'],
  ]
  for (const efforts of effortSets) {
    for (const tier of ['off', 'low', 'medium', 'high', 'max', 'unknown']) {
      for (const bias of ['low', 'high']) {
        const res = mapTierToEffort(tier, { efforts }, { bias })
        if (res.effort !== undefined) {
          assert.ok(res.supported.includes(res.effort), `effort ${res.effort} not in ${res.supported}`)
        }
      }
    }
  }
})

test('computeBudgetPressure: handles missing/invalid inputs, totalTokens, telemetry totals, and 80% threshold', () => {
  // Missing/invalid budget or usage
  assert.deepEqual(computeBudgetPressure(null, { tokenBudgetPerRun: 1000 }), {
    active: false,
    ratio: 0,
    usedTokens: 0,
    budget: 0,
  })
  assert.deepEqual(computeBudgetPressure({ totalTokens: 900 }, { tokenBudgetPerRun: 0 }), {
    active: false,
    ratio: 0,
    usedTokens: 0,
    budget: 0,
  })
  assert.deepEqual(computeBudgetPressure({ totalTokens: 900 }, { tokenBudgetPerRun: -100 }), {
    active: false,
    ratio: 0,
    usedTokens: 0,
    budget: 0,
  })
  assert.deepEqual(computeBudgetPressure({ totalTokens: 900 }, null), {
    active: false,
    ratio: 0,
    usedTokens: 0,
    budget: 0,
  })

  // totalTokens shape across boundary
  const below = computeBudgetPressure({ totalTokens: 799 }, { tokenBudgetPerRun: 1000 })
  assert.equal(below.active, false)
  assert.equal(below.usedTokens, 799)
  assert.equal(below.budget, 1000)
  assert.equal(below.ratio, 0.799)

  const exact = computeBudgetPressure({ totalTokens: 800 }, { tokenBudgetPerRun: 1000 })
  assert.equal(exact.active, true)
  assert.equal(exact.ratio, 0.8)

  const over = computeBudgetPressure({ totalTokens: 1200 }, { tokenBudgetPerRun: 1000 })
  assert.equal(over.active, true)
  assert.equal(over.ratio, 1.2)

  // telemetry.js totals shape (with non-finite/missing keys ignored)
  const fromTotals = computeBudgetPressure(
    {
      totals: {
        uncachedInputTokens: 300,
        outputTokens: 200,
        cacheReadTokens: 250,
        cacheWriteTokens: 50,
        ignored: 9999,
      },
    },
    { tokenBudgetPerRun: 1000 },
  )
  assert.deepEqual(fromTotals, { active: true, ratio: 0.8, usedTokens: 800, budget: 1000 })

  const partialTotals = computeBudgetPressure(
    { totals: { uncachedInputTokens: 100, outputTokens: Number.NaN } },
    { tokenBudgetPerRun: 1000 },
  )
  assert.deepEqual(partialTotals, { active: false, ratio: 0.1, usedTokens: 100, budget: 1000 })

  // totalTokens takes precedence over totals when both present
  const precedence = computeBudgetPressure(
    { totalTokens: 500, totals: { uncachedInputTokens: 900 } },
    { tokenBudgetPerRun: 1000 },
  )
  assert.deepEqual(precedence, { active: false, ratio: 0.5, usedTokens: 500, budget: 1000 })

  // Empty usage object
  assert.deepEqual(computeBudgetPressure({}, { tokenBudgetPerRun: 1000 }), {
    active: false,
    ratio: 0,
    usedTokens: 0,
    budget: 1000,
  })
})
