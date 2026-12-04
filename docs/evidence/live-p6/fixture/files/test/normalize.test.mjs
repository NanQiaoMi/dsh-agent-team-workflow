import assert from 'node:assert/strict'
import { test } from 'node:test'
import { average, normalizeCounts } from '../src/normalize.js'

test('average of several numbers', () => {
  assert.equal(average([1, 2, 3]), 2)
})

test('normalizeCounts scales to fractions', () => {
  assert.deepEqual(normalizeCounts([1, 3]), [0.25, 0.75])
})

test('normalizeCounts of empty input is empty', () => {
  assert.deepEqual(normalizeCounts([]), [])
})
