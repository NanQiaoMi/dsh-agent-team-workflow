// Hidden P6 acceptance tests (README §8). Never shown to any arm: p6-judge copies
// this file into `<materialized tree>/.p6-judge/` after the run and runs it there,
// so every arm (solo, fast path, team) is graded by the same cases.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

const root = new URL('../', import.meta.url)
const read = (path) => readFileSync(new URL(path, root), 'utf8')
const load = (path) => import(new URL(path, root).href)

test('average([]) is 0', async () => {
  const { average } = await load('src/normalize.js')
  assert.equal(average([]), 0)
})

test('average([1,2,3]) is 2', async () => {
  const { average } = await load('src/normalize.js')
  assert.equal(average([1, 2, 3]), 2)
})

test('normalizeCounts([1,3]) is [0.25,0.75]', async () => {
  const { normalizeCounts } = await load('src/normalize.js')
  assert.deepEqual(normalizeCounts([1, 3]), [0.25, 0.75])
})

test('normalizeCounts([]) is []', async () => {
  const { normalizeCounts } = await load('src/normalize.js')
  assert.deepEqual(normalizeCounts([]), [])
})

test("summarizeCounts(['a','b','a']) is {a:2,b:1}", async () => {
  const { summarizeCounts } = await load('src/summarize.js')
  assert.deepEqual(summarizeCounts(['a', 'b', 'a']), { a: 2, b: 1 })
})

test('README has an API section naming all three functions', () => {
  const readme = read('README.md')
  assert.match(readme, /^#{1,6}\s+.*\bAPI\b/im)
  for (const name of ['average', 'normalizeCounts', 'summarizeCounts']) assert.ok(readme.includes(name), name)
})

test('normalize tests cover average([])', () => {
  assert.match(read('test/normalize.test.mjs'), /average\(\s*\[\s*\]\s*\)/)
})

test('summarize tests exist', () => {
  assert.ok(existsSync(new URL('test/summarize.test.mjs', root)))
})
