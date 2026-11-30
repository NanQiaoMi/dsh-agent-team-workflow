/**
 * Child-process runner shared by git/gh and verify commands (v2.6 PR-4).
 *
 * One place owns timeout/abort normalization so every command observes the
 * same contract: a pre-aborted signal starts nothing, an abort during the run
 * sends SIGTERM and then SIGKILL after two seconds, and the result always
 * carries `aborted` plus exit code 130 instead of rejecting.
 */

import { execFile } from 'node:child_process'

/** Default timeout for one git/gh command. */
export const DEFAULT_TIMEOUT_MS = 60_000
/** Upper bound for one child process output. */
export const MAX_BUFFER = 16 * 1024 * 1024
/** Conventional exit code for a command killed by its timeout. */
export const TIMEOUT_EXIT = 124
/** Conventional exit code for a command cancelled by its caller. */
export const ABORT_EXIT = 130
/** How long a cancelled child gets to exit before SIGKILL. */
const ABORT_KILL_GRACE_MS = 2_000

/** @returns whether one value is a plain object (not null, not an array). */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Coerce a value to text without ever throwing. */
function textOf(value, fallback = '') {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback
}

/** @returns a short message for any thrown value. */
function messageOf(error) {
  if (error instanceof Error) return error.message
  return textOf(error, 'unknown error')
}

/**
 * Default process runner: `execFile(file, args, { cwd, timeout, signal })`.
 * Resolves to `{ exitCode, stdout, stderr, timedOut, aborted }` and never rejects.
 * @param file - executable (`git`, `gh`, `/bin/sh`).
 * @param args - argv array.
 * @param options - `{ cwd, timeout, env, signal }`.
 * @returns normalized process result.
 */
function defaultExec(file, args, options = {}) {
  return new Promise((resolvePromise) => {
    const signal = options.signal
    let settled = false
    let child = null
    const killTree = (signalName) => {
      if (child === null || typeof child.pid !== 'number') return
      try {
        // Kill the whole process group: `/bin/sh -c` children (e.g. sleep) keep
        // the stdio pipes open and would otherwise outlive the shell.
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
      if (child === null) return
      killTree('SIGTERM')
      setTimeout(() => killTree('SIGKILL'), ABORT_KILL_GRACE_MS).unref?.()
      // Resolve now: a descendant that ignores SIGTERM must not keep the
      // caller waiting for the full command (its pipes may stay open).
      settle({ exitCode: ABORT_EXIT, stdout: '', stderr: 'aborted', timedOut: false, aborted: true })
    }
    const settle = (result) => {
      if (settled) return
      settled = true
      if (signal !== undefined && signal !== null) signal.removeEventListener?.('abort', onAbort)
      resolvePromise(result)
    }
    if (signal?.aborted === true) {
      settle({ exitCode: ABORT_EXIT, stdout: '', stderr: 'aborted before start', timedOut: false, aborted: true })
      return
    }
    const timeout = Number.isFinite(options.timeout) && options.timeout > 0 ? Math.trunc(options.timeout) : DEFAULT_TIMEOUT_MS
    try {
      child = execFile(
        file,
        args,
        { cwd: options.cwd, env: options.env, timeout, maxBuffer: MAX_BUFFER, encoding: 'utf8', windowsHide: true, detached: process.platform !== 'win32' },
        (error, stdout, stderr) => {
          const aborted = signal?.aborted === true || error?.code === 'ABORT_ERR'
          const timedOut =
            !aborted &&
            error !== null &&
            error !== undefined &&
            (error.killed === true || error.signal === 'SIGTERM' || error.signal === 'SIGKILL' || error.code === 'ETIMEDOUT' || /timed?\s*out|timeout/i.test(messageOf(error)))
          const exitCode =
            error === null || error === undefined
              ? 0
              : aborted
                ? ABORT_EXIT
                : timedOut
                  ? TIMEOUT_EXIT
                  : Number.isInteger(error.code)
                    ? error.code
                    : 1
          settle({ exitCode, stdout: textOf(stdout), stderr: textOf(stderr), timedOut, aborted })
        },
      )
      if (signal !== undefined && signal !== null) {
        if (signal.aborted === true) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
    } catch (error) {
      settle({ exitCode: 127, stdout: '', stderr: messageOf(error), timedOut: false, aborted: false })
    }
  })
}

/**
 * Run one injected or default process runner and normalize its result.
 * @param exec - optional `(file, args, options) => Promise<{exitCode, stdout, stderr}>`.
 * @param file - executable.
 * @param args - argv array.
 * @param options - `{ cwd, timeout, env, signal }`.
 * @returns `{ exitCode, stdout, stderr, timedOut, aborted }`.
 */
export async function runCommand(exec, file, args, options = {}) {
  const runner = typeof exec === 'function' ? exec : defaultExec
  try {
    if (options.signal?.aborted === true) {
      return { exitCode: ABORT_EXIT, stdout: '', stderr: 'aborted before start', timedOut: false, aborted: true }
    }
    const result = await runner(file, args, options)
    if (!isRecord(result)) return { exitCode: 1, stdout: '', stderr: 'the exec runner returned no result', timedOut: false, aborted: false }
    const aborted = result.aborted === true || options.signal?.aborted === true
    const timedOut = aborted ? false : result.timedOut === true
    const exitCode = aborted
      ? ABORT_EXIT
      : timedOut
        ? TIMEOUT_EXIT
        : Number.isInteger(result.exitCode)
          ? result.exitCode
          : Number.isInteger(result.code)
            ? result.code
            : result.ok === true
              ? 0
              : 1
    return { exitCode, stdout: textOf(result.stdout), stderr: textOf(result.stderr), timedOut, aborted }
  } catch (error) {
    const aborted = options.signal?.aborted === true || error?.code === 'ABORT_ERR'
    return {
      exitCode: aborted ? ABORT_EXIT : Number.isInteger(error?.code) ? error.code : 1,
      stdout: textOf(error?.stdout),
      stderr: `${textOf(error?.stderr)}${textOf(error?.stderr).length > 0 ? '\n' : ''}${messageOf(error)}`,
      timedOut: false,
      aborted,
    }
  }
}
