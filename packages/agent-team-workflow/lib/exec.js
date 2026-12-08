/**
 * Child-process runner shared by git/gh and verify commands (v2.6 PR-4).
 *
 * One place owns timeout/abort normalization so every command observes the
 * same contract: a pre-aborted signal starts nothing, an abort during the run
 * sends SIGTERM and then SIGKILL after two seconds, and the result always
 * carries `aborted` plus exit code 130 instead of rejecting.
 */

import { execFile, spawn } from 'node:child_process'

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

/** @returns whether any process in `pid`'s POSIX process group is still alive. */
function isProcessGroupAlive(pid) {
  if (typeof pid !== 'number' || pid <= 0 || process.platform === 'win32') return false
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    // EPERM means the group exists even if we lack permission; ESRCH means gone.
    return error?.code === 'EPERM'
  }
}

/**
 * Default process runner with explicit process-group timeout and abort handling.
 *
 * On POSIX, spawns with `detached: true` via `spawn()` so the child leads its
 * own process group (`PGID === child.pid`); `execFile()` silently drops
 * `detached`, which would leave grandchildren orphaned on timeout. On Windows,
 * falls back to `execFile()` with `windowsHide: true`.
 *
 * Resolves to `{ exitCode, stdout, stderr, timedOut, aborted }` and never rejects.
 * @param file - executable (`git`, `gh`, `/bin/sh`).
 * @param args - argv array.
 * @param options - `{ cwd, timeout, env, signal, killGraceMs }`.
 * @returns normalized process result.
 */
function defaultExec(file, args, options = {}) {
  return new Promise((resolvePromise) => {
    const signal = options.signal
    let settled = false
    let didTimeout = false
    let didAbort = false
    let childExited = false
    let maxBufferExceeded = false
    let child = null
    let timeoutTimer = null
    let killGraceTimer = null
    let forceSettleTimer = null
    const stdoutChunks = []
    const stderrChunks = []
    let stdoutBytes = 0
    let stderrBytes = 0

    const clearTimer = (ref) => {
      if (ref !== null) clearTimeout(ref)
      return null
    }

    const outText = () => (stdoutChunks.length > 0 ? Buffer.concat(stdoutChunks).toString('utf8') : '')
    const errText = () => (stderrChunks.length > 0 ? Buffer.concat(stderrChunks).toString('utf8') : '')

    const killTree = (signalName) => {
      if (child === null || typeof child.pid !== 'number') return
      if (process.platform === 'win32') {
        try {
          child.kill(signalName)
        } catch {
          /* already gone */
        }
        return
      }
      try {
        // Kill the whole process group: `/bin/sh -c` children (e.g. sleep,
        // pytest) keep stdio pipes open and would otherwise outlive the shell.
        process.kill(-child.pid, signalName)
      } catch (error) {
        if (error?.code === 'ESRCH' && childExited) return
        try {
          child.kill(signalName)
        } catch {
          /* already gone */
        }
      }
    }

    const destroyStreams = () => {
      try { child?.stdout?.destroy() } catch {}
      try { child?.stderr?.destroy() } catch {}
    }

    const settle = (result, { keepKillGrace = false } = {}) => {
      if (settled) return
      settled = true
      timeoutTimer = clearTimer(timeoutTimer)
      forceSettleTimer = clearTimer(forceSettleTimer)
      if (!keepKillGrace) killGraceTimer = clearTimer(killGraceTimer)
      if (signal !== undefined && signal !== null) signal.removeEventListener?.('abort', onAbort)
      resolvePromise(result)
    }

    const killGraceMs = Number.isFinite(options.killGraceMs) && options.killGraceMs > 0
      ? Math.trunc(options.killGraceMs)
      : ABORT_KILL_GRACE_MS

    const scheduleSigkillFallback = (onAfterKill = null) => {
      if (killGraceTimer !== null) return
      killGraceTimer = setTimeout(() => {
        killGraceTimer = null
        killTree('SIGKILL')
        if (typeof onAfterKill === 'function') onAfterKill()
      }, killGraceMs)
      killGraceTimer.unref?.()
    }

    const onAbort = () => {
      if (didAbort || child === null) return
      didAbort = true
      timeoutTimer = clearTimer(timeoutTimer)
      killTree('SIGTERM')
      scheduleSigkillFallback(() => destroyStreams())
      // Resolve now: a descendant that ignores SIGTERM must not keep the
      // caller waiting for the full command (its pipes may stay open).
      settle(
        { exitCode: ABORT_EXIT, stdout: outText(), stderr: errText() || 'aborted', timedOut: false, aborted: true },
        { keepKillGrace: true },
      )
    }

    const onTimeout = () => {
      timeoutTimer = null
      if (settled || didAbort || didTimeout || child === null) return
      didTimeout = true
      killTree('SIGTERM')
      scheduleSigkillFallback(() => {
        if (settled) return
        // Give close/callback a brief tick to deliver buffered output once
        // SIGKILL closes the pipes, then force-settle if a non-group process
        // still holds a pipe descriptor open.
        forceSettleTimer = setTimeout(() => {
          forceSettleTimer = null
          destroyStreams()
          settle({ exitCode: TIMEOUT_EXIT, stdout: outText(), stderr: errText() || 'timed out', timedOut: true, aborted: false })
        }, 100)
        forceSettleTimer.unref?.()
      })
    }

    if (signal?.aborted === true) {
      settle({ exitCode: ABORT_EXIT, stdout: '', stderr: 'aborted before start', timedOut: false, aborted: true })
      return
    }

    const timeout = Number.isFinite(options.timeout) && options.timeout > 0 ? Math.trunc(options.timeout) : DEFAULT_TIMEOUT_MS
    try {
      if (process.platform === 'win32') {
        child = execFile(
          file,
          args,
          { cwd: options.cwd, env: options.env, maxBuffer: MAX_BUFFER, encoding: 'utf8', windowsHide: true },
          (error, stdout, stderr) => {
            childExited = true
            timeoutTimer = clearTimer(timeoutTimer)
            killGraceTimer = clearTimer(killGraceTimer)
            const aborted = didAbort || signal?.aborted === true || error?.code === 'ABORT_ERR'
            const timedOut =
              !aborted &&
              (didTimeout ||
                (error !== null &&
                  error !== undefined &&
                  (error.code === 'ETIMEDOUT' || /timed?\s*out|timeout/i.test(messageOf(error)))))
            const exitCode =
              aborted
                ? ABORT_EXIT
                : timedOut
                  ? TIMEOUT_EXIT
                  : error === null || error === undefined
                    ? 0
                    : Number.isInteger(error.code)
                      ? error.code
                      : 1
            settle({ exitCode, stdout: textOf(stdout), stderr: textOf(stderr), timedOut, aborted })
          },
        )
      } else {
        child = spawn(file, args, {
          cwd: options.cwd,
          env: options.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          detached: true,
        })
        const appendChunk = (chunks, getBytes, setBytes, chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          const used = getBytes()
          if (used + buf.length > MAX_BUFFER) {
            const room = Math.max(0, MAX_BUFFER - used)
            if (room > 0) chunks.push(buf.subarray(0, room))
            setBytes(MAX_BUFFER)
            if (!maxBufferExceeded) {
              maxBufferExceeded = true
              killTree('SIGTERM')
              scheduleSigkillFallback(() => destroyStreams())
            }
            return
          }
          chunks.push(buf)
          setBytes(used + buf.length)
        }
        child.stdout?.on('data', (chunk) => appendChunk(stdoutChunks, () => stdoutBytes, (n) => { stdoutBytes = n }, chunk))
        child.stderr?.on('data', (chunk) => appendChunk(stderrChunks, () => stderrBytes, (n) => { stderrBytes = n }, chunk))
        child.once('error', (error) => {
          childExited = true
          timeoutTimer = clearTimer(timeoutTimer)
          killGraceTimer = clearTimer(killGraceTimer)
          const aborted = didAbort || signal?.aborted === true || error?.code === 'ABORT_ERR'
          const exitCode = aborted ? ABORT_EXIT : Number.isInteger(error?.code) ? error.code : 1
          settle({ exitCode, stdout: outText(), stderr: errText() || messageOf(error), timedOut: false, aborted })
        })
        child.once('close', (code) => {
          childExited = true
          timeoutTimer = clearTimer(timeoutTimer)
          const groupAlive = (didTimeout || didAbort) && isProcessGroupAlive(child?.pid)
          if (!groupAlive) killGraceTimer = clearTimer(killGraceTimer)
          const aborted = didAbort || signal?.aborted === true
          const timedOut = !aborted && didTimeout
          const exitCode =
            aborted
              ? ABORT_EXIT
              : timedOut
                ? TIMEOUT_EXIT
                : maxBufferExceeded
                  ? 1
                  : Number.isInteger(code)
                    ? code
                    : 1
          const stderr = maxBufferExceeded && errText().length === 0 ? 'maxBuffer length exceeded' : errText()
          settle(
            { exitCode, stdout: outText(), stderr, timedOut, aborted },
            { keepKillGrace: groupAlive },
          )
        })
      }
      child.once?.('exit', () => {
        childExited = true
      })
      timeoutTimer = setTimeout(onTimeout, timeout)
      timeoutTimer.unref?.()
      if (signal !== undefined && signal !== null) {
        if (signal.aborted === true) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
    } catch (error) {
      timeoutTimer = clearTimer(timeoutTimer)
      killGraceTimer = clearTimer(killGraceTimer)
      forceSettleTimer = clearTimer(forceSettleTimer)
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
