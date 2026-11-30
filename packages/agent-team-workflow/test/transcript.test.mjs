/**
 * Offline tests for the teammate transcript projection (docs/21).
 *
 * The summarizer is pure and defensive: these tests pin the message shapes the
 * Host actually emits (user/message, assistant/message with text and tool-call
 * blocks, tool/result) and prove unknown shapes degrade to "no line".
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { summarizeTranscript } from '../lib/transcript.js'

const EVENTS = [
  { seq: 1, type: 'session' },
  { seq: 2, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '请实现 quote 模块' }] } },
  { seq: 3, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '好的，先看契约。' }, { type: 'tool-call', name: 'read', arguments: { path: 'quote.mjs' } }] } } },
  { seq: 4, type: 'tool/result', data: { message: { source: { callId: 'c1' }, content: [{ type: 'text', text: 'file contents' }] } } },
  { seq: 5, type: 'system/message', data: { message: { content: [{ type: 'text', text: '系统提示' }] } } },
  { seq: 6, type: 'llm/request-header', data: { anything: true } },
  { seq: 7, type: 'assistant/message', data: { message: { content: [] } } },
]

test('it projects the real message events into roles and text', () => {
  const result = summarizeTranscript(EVENTS)
  assert.deepEqual(result.messages.map((entry) => entry.role), ['user', 'assistant', 'tool', 'system'])
  assert.match(result.messages[1].text, /好的/)
  assert.match(result.messages[1].text, /\[tool\] read \{"path":"quote\.mjs"\}/)
  assert.equal(result.truncated, false)
  assert.equal(result.totalEvents, EVENTS.length)
  assert.equal(result.lastSeq, 7, 'lastSeq reports the tail event sequence')
})

test('it caps the tail and marks truncation', () => {
  const many = []
  for (let index = 0; index < 60; index += 1) {
    many.push({ seq: index, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `m${index}` }] } } })
  }
  const result = summarizeTranscript(many, { limit: 5 })
  assert.equal(result.messages.length, 5)
  assert.equal(result.messages.at(-1).text, 'm59')
  assert.equal(result.truncated, true)
})

test('unknown, empty and malformed events never throw', () => {
  const result = summarizeTranscript([
    null,
    'nope',
    { type: 'user/message', data: null },
    { type: 'assistant/message', data: { message: { content: 'not-an-array' } } },
    { type: 'tool/result', data: { message: { content: [{ type: 'image' }] } } },
    { type: 'weird/type', data: {} },
  ])
  assert.deepEqual(result.messages.map((entry) => entry.text), ['[image]'])
})

test('it clamps very long text blocks', () => {
  const result = summarizeTranscript(
    [{ type: 'user/message', data: { content: [{ type: 'text', text: 'x'.repeat(5000) }] } }],
    { textLimit: 100 },
  )
  assert.equal(result.messages[0].text.length, 101)
  assert.match(result.messages[0].text, /…$/)
})

test('a 10,000-event transcript projects the tail in O(limit)', () => {
  const events = []
  for (let index = 0; index < 10_000; index += 1) {
    events.push(
      index % 3 === 0
        ? { seq: index, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: `u${index}` }] } }
        : { seq: index, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `a${index}` }] } } },
    )
  }
  const baseline = events
    .map((event) => ({
      seq: event.seq,
      role: event.type === 'user/message' ? 'user' : 'assistant',
      text: event.type === 'user/message' ? event.data.content[0].text : event.data.message.content[0].text,
    }))
    .slice(-40)

  const samples = []
  let result = null
  for (let round = 0; round < 15; round += 1) {
    const started = performance.now()
    result = summarizeTranscript(events, { limit: 40 })
    samples.push(performance.now() - started)
  }
  samples.sort((left, right) => left - right)
  const median = samples[Math.floor(samples.length / 2)]

  assert.deepEqual(result.messages, baseline, 'the tail must equal a full forward projection')
  assert.equal(result.messages.length, 40)
  assert.equal(result.truncated, true)
  assert.equal(result.totalEvents, 10_000)
  assert.equal(result.lastSeq, 9_999)
  assert.ok(median < 2, `tail-scan median ${median.toFixed(3)}ms should stay under the 2ms budget`)
})
