/**
 * Structured failure diagnostics (v2.6 PR-7, `structuredFailureDiagnostics`).
 *
 * A blind `slice(-2000)` of a test log usually keeps the final "1 test failed"
 * summary and loses the assertion that explains it. This module keeps the
 * lines that carry the failure — runner-specific headers, stack frames,
 * compiler errors, conflict markers — plus a short tail, within the same
 * character budget. Zero dependencies; total on any input.
 */

/** Lines that identify a failure in common runners (Node, Jest, Vitest, Pytest, Go). */
const SIGNAL_PATTERNS = [
  /^\s*not ok\b/i, // node:test / TAP
  /^\s*✕/, // vitest
  /^\s*×/, // vitest
  /^\s*●/, // jest
  /^\s*FAIL\b/, // jest / go test / pytest header
  /^--- FAIL:/, // go test
  /^FAILED\s/, // pytest
  /^\s*E\s{2,}\S/, // pytest error section
  /^E\s+[A-Z]\w*(Error|Exception):/, // pytest assertion tail
  /^panic:/, // go
  /^\s*(AssertionError|TypeError|SyntaxError|ReferenceError|RangeError|Error)\b/,
  /uncaughtException|UnhandledPromiseRejection/,
  /\bexpected\b.*\breceived\b/i,
  /^\s+at\s+.+:\d+:\d+/, // stack frame with position
  /^[^\s:]+\.(?:[cm]?[jt]sx?|py|go|rs|java):\d+/, // file:line header
  /^\s*<<<<<<<|^\s*=======|^\s*>>>>>>>/, // merge conflict markers
  /^CONFLICT\b/, // git
  /^error TS\d+/, // tsc
  /^\s*[\w./-]+\.(?:[cm]?[jt]sx?|py|go|rs|java):\d+:\d+\s*[-:]/, // eslint/compiler file:line:col
]

/** Context lines kept on each side of a signal. */
const CONTEXT = 2
/** Maximum distinct signal groups (keeps the budget bounded). */
const MAX_SIGNALS = 14
/** Maximum characters of one kept line (minified bundles can be huge). */
const LINE_LIMIT = 320
/** Maximum number of tail lines appended after the signals. */
const TAIL_LINES = 12

/** @returns whether one line looks like a failure signal. */
function isSignal(line) {
  if (line.length === 0) return false
  for (const pattern of SIGNAL_PATTERNS) {
    if (pattern.test(line)) return true
  }
  return false
}

/** @returns 1-based `{ start, end }` pairs for conflict marker blocks. */
export function conflictBlocks(lines) {
  const blocks = []
  let open = null
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (/^\s*<<<<<<<(\s|$)/.test(line)) {
      if (open === null) open = index + 1
    } else if (/^\s*>>>>>>>(\s|$)/.test(line) && open !== null) {
      blocks.push({ start: open, end: index + 1 })
      open = null
    }
  }
  if (open !== null) blocks.push({ start: open, end: lines.length })
  return blocks
}

/** @returns a bounded line (long minified lines are clipped). */
function clipLine(line) {
  return line.length > LINE_LIMIT ? `${line.slice(0, LINE_LIMIT - 1)}…` : line
}

/**
 * Keep the diagnostic core of a failed command's output.
 *
 * @param output - combined stdout/stderr of the failed command.
 * @param options.max - character budget (default 2000, matching `OUTPUT_TAIL`).
 * @returns at most `max` characters, preserving signal lines and a short tail.
 */
export function diagnoseFailureOutput(output, { max = 2_000 } = {}) {
  const limit = Number.isFinite(max) && max > 0 ? Math.trunc(max) : 2_000
  const text = String(output ?? '').replace(/\r\n/g, '\n').trim()
  if (text.length === 0) return ''
  if (text.length <= limit) return text

  const lines = text.split('\n').map(clipLine)
  const picked = new Map() // index -> true, insertion order irrelevant
  const groups = []

  for (let index = 0; index < lines.length && groups.length < MAX_SIGNALS; index += 1) {
    if (!isSignal(lines[index])) continue
    groups.push(index)
    const from = Math.max(0, index - CONTEXT)
    const to = Math.min(lines.length - 1, index + CONTEXT)
    for (let cursor = from; cursor <= to; cursor += 1) picked.set(cursor, true)
  }

  // The tail carries the runner's verdict line ("N tests failed") even when it
  // is not formatted like an error.
  for (let index = Math.max(0, lines.length - TAIL_LINES); index < lines.length; index += 1) {
    picked.set(index, true)
  }

  const blocks = conflictBlocks(lines)
  const note = blocks.length > 0
    ? `conflict markers at line${blocks.length === 1 ? '' : 's'} ${blocks.map((block) => `${block.start}-${block.end}`).join(', ')}`
    : ''

  const selected = [...picked.keys()].sort((left, right) => left - right)
  const body = []
  let previous = null
  for (const index of selected) {
    if (previous !== null && index > previous + 1) body.push('…')
    body.push(lines[index])
    previous = index
  }
  let result = body.join('\n')

  const header = note.length > 0 ? `${note}\n` : ''
  const room = limit - header.length
  if (result.length > room) {
    // Keep both ends: the first signal explains the cause, the tail shows the
    // verdict. A middle ellipsis preserves the fact that content was dropped.
    const headRoom = Math.max(0, Math.floor(room * 0.6) - 2)
    const tailRoom = Math.max(0, room - headRoom - 2)
    result = `${result.slice(0, headRoom)}\n…\n${result.slice(result.length - tailRoom)}`
  }
  return `${header}${result}`.slice(0, limit)
}
