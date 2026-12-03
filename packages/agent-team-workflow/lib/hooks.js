/**
 * Team lifecycle hooks (workflow v1.4).
 *
 * The official Claude Code agent teams expose shell hooks that can block a
 * task from being created or completed. This module implements the same
 * contract for this plugin's own lifecycle: every handler is a shell command,
 * receives the event as JSON on stdin, and exits with code 2 to veto the
 * action. The module is total: a malformed handler or a crashing command is
 * reported as data, never as an exception.
 */

import { execFile } from 'node:child_process'

/** Default per-hook timeout; a slow hook must not hang the workflow. */
const DEFAULT_TIMEOUT_MS = 60_000

/** Maximum timeout a configuration may request. */
const MAX_TIMEOUT_MS = 600_000

/** Event names the plugin knows how to fire. */
export const HOOK_EVENTS = Object.freeze(['taskCreated', 'taskCompleted', 'teammateIdle'])

/**
 * Run one handler's command with the event JSON on stdin.
 * A cancelled signal starts nothing and kills a running hook (SIGTERM, then
 * SIGKILL after two seconds) so an abort cannot hold the turn open.
 * @returns `{ command, exitCode, blocked, output, aborted? }`.
 */
function runOne(handler, payload, context) {
  const command = typeof handler?.command === 'string' ? handler.command.trim() : ''
  const signal = context?.signal ?? null
  if (signal?.aborted === true) {
    return Promise.resolve({ command, exitCode: 130, blocked: false, output: 'aborted before start', aborted: true })
  }
  const timeoutMs = Number.isInteger(handler?.timeoutMs) ? Math.min(Math.max(handler.timeoutMs, 1_000), MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS
  const cwd = typeof handler?.cwd === 'string' && handler.cwd.trim().length > 0 ? handler.cwd.trim() : context.cwd
  return new Promise((resolve) => {
    let settled = false
    const settle = (result) => {
      if (settled) return
      settled = true
      if (signal !== null) signal.removeEventListener?.('abort', onAbort)
      resolve(result)
    }
    const child = execFile('/bin/sh', ['-lc', command], { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024, env: context.env, detached: process.platform !== 'win32' }, (error, stdout, stderr) => {
      const aborted = signal?.aborted === true
      const exitCode = aborted ? 130 : typeof error?.code === 'number' ? error.code : error === null ? 0 : 1
      const output = `${String(stdout ?? '')}${stderr === undefined || stderr === null ? '' : String(stderr)}`.trim()
      settle({ command, exitCode, blocked: exitCode === 2, output: output.slice(-4000), ...(aborted ? { aborted: true } : {}) })
    })
    const killTree = (signalName) => {
      if (typeof child.pid !== 'number') return
      try {
        // Kill the whole process group so a hook's own children cannot keep
        // the stdio pipes open after the shell exits.
        if (process.platform === 'win32') child.kill(signalName)
        else process.kill(-child.pid, signalName)
      } catch {
        try {
          child.kill(signalName)
        } catch {
          /* already gone */
        }
      }
    }
    const onAbort = () => {
      killTree('SIGTERM')
      setTimeout(() => killTree('SIGKILL'), 2_000).unref?.()
      // Resolve immediately; a hook's surviving child must not hold the turn.
      settle({ command, exitCode: 130, blocked: false, output: 'aborted', aborted: true })
    }
    if (signal !== null) signal.addEventListener('abort', onAbort, { once: true })
    // A hook may exit without reading stdin (`exit 2` is the common veto).
    // The write then fails asynchronously with EPIPE on the stdin stream;
    // without a listener that is an uncaught exception in the host. The exit
    // code is still the result, so the stream error is deliberately ignored.
    child.stdin?.on('error', () => {})
    try {
      child.stdin?.end(`${JSON.stringify(payload)}\n`)
    } catch {
      /* the command may exit before reading stdin; that is still a result */
    }
  })
}

/**
 * Fire every handler configured for one event.
 *
 * Handlers run in configuration order; a handler that exits 2 vetoes the
 * action, so later handlers do not run. A handler that fails for another
 * reason is reported but does not veto (it matches the shell-hook contract
 * where only exit code 2 blocks).
 * @param options - `{ handlers, event, payload, cwd, env, signal }`.
 * @returns `{ blocked, aborted?, results }`.
 */
export async function fireHooks(options) {
  const handlers = Array.isArray(options?.handlers) ? options.handlers : []
  const signal = options?.signal ?? null
  const results = []
  for (const handler of handlers) {
    if (signal?.aborted === true) {
      return { blocked: false, aborted: true, results }
    }
    const result = await runOne(handler, { event: options.event, ...options.payload }, { cwd: options.cwd, env: options.env, signal })
    results.push(result)
    if (result.aborted === true) return { blocked: false, aborted: true, results }
    if (result.blocked) return { blocked: true, results }
  }
  return { blocked: false, results }
}
