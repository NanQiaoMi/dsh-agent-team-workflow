/**
 * Solo-arm (S) token and timing source for the P8 control runs
 * (docs/evidence/live-p6 README §8).
 *
 * A solo run has no team board, so there is no `state.json`. Its numbers come
 * from the DSH session projection cache (`<dshHome>/storages/session_projcache/
 * sessions/*.json`), the same `tokenUsage` projection the team plugin reads via
 * `sessionProjections.stateOf(session, 'tokenUsage')`. Every session whose
 * recorded working directory is the fixture belongs to the run: the top-level
 * session and any subagents it started. Nothing is estimated; a value the cache
 * does not record stays null.
 */

import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

const TOKEN_KEYS = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']

/** Default DSH home; `--dsh-home` overrides it. */
export const DEFAULT_DSH_HOME = join(homedir(), '.dsh')

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function canonical(path) {
  try {
    return await realpath(path)
  } catch {
    return resolve(path)
  }
}

function tokenTotals(raw) {
  if (!isRecord(raw)) return null
  const totals = {}
  let seen = false
  let nonZero = false
  for (const key of TOKEN_KEYS) {
    const value = Number.isFinite(raw[key]) ? raw[key] : 0
    totals[key] = value
    if (Number.isFinite(raw[key])) seen = true
    if (value > 0) nonZero = true
  }
  return seen && nonZero ? totals : null
}

function modelOf(raw) {
  if (!isRecord(raw)) return null
  const pick = (key) => (typeof raw[key] === 'string' && raw[key].length > 0 ? raw[key] : null)
  return { provider: pick('provider'), model: pick('model'), reasoningEffort: pick('reasoningEffort') }
}

/**
 * Every cached session whose working directory is the fixture.
 * @param options - `{ dshHome, fixture }`.
 * @returns sessions sorted by creation time: `{ id, createdAt, updatedAt, subagent, label, totals, lastUsed }`.
 */
export async function readSoloSessions({ dshHome = DEFAULT_DSH_HOME, fixture }) {
  const dir = join(dshHome, 'storages', 'session_projcache', 'sessions')
  const target = await canonical(fixture)
  const raw = resolve(fixture)
  let names
  try {
    names = await readdir(dir)
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`no DSH session cache at ${dir}`)
    throw error
  }
  const sessions = []
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const file = join(dir, name)
    let record
    try {
      record = JSON.parse(await readFile(file, 'utf8'))?.record
    } catch {
      continue
    }
    const cwd = record?.identity?.cwd
    if (typeof cwd !== 'string') continue
    if (cwd !== raw && cwd !== target && (await canonical(cwd)) !== target) continue
    const info = await stat(file)
    const subagent = record.rows?.subagent?.val
    const identity = isRecord(subagent?.identity) ? subagent.identity : null
    sessions.push({
      id: basename(name, '.json'),
      createdAt: Number.isFinite(record.identity.createdAt) ? new Date(record.identity.createdAt).toISOString() : null,
      updatedAt: new Date(info.mtimeMs).toISOString(),
      subagent: identity !== null,
      label: typeof identity?.label === 'string' ? identity.label : null,
      totals: tokenTotals(record.rows?.tokenUsage?.val?.totals),
      lastUsed: modelOf(record.rows?.modelSelection?.val?.lastUsed),
    })
  }
  return sessions.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id))
}

/**
 * Fold the fixture's sessions into the `solo.json` record.
 * Wall-clock runs from the first session's creation to the last cache write:
 * top-level sessions do not record a settle time, so `wallClockSource` says so.
 * @returns `{ record, warnings }`.
 */
export function buildSoloRecord(sessions, { fixture }) {
  const warnings = []
  if (sessions.length === 0) throw new Error(`no DSH session recorded ${fixture} as its working directory`)
  const topLevel = sessions.filter((session) => !session.subagent)
  if (topLevel.length !== 1) {
    warnings.push(`expected one top-level session for the fixture, found ${topLevel.length}; reuse a fresh fixture per run`)
  }
  const totals = Object.fromEntries(TOKEN_KEYS.map((key) => [key, 0]))
  let measured = 0
  const missing = []
  const zeroOnly = []
  for (const session of sessions) {
    if (session.totals === null || !isRecord(session.totals)) {
      missing.push(session.id)
      continue
    }
    const sessionSum = TOKEN_KEYS.reduce(
      (sum, key) => sum + (Number.isFinite(session.totals[key]) ? session.totals[key] : 0),
      0,
    )
    if (sessionSum <= 0) {
      missing.push(session.id)
      zeroOnly.push(session.id)
      continue
    }
    measured += 1
    for (const key of TOKEN_KEYS) {
      totals[key] += Number.isFinite(session.totals[key]) ? session.totals[key] : 0
    }
  }
  if (missing.length > 0) warnings.push(`no token totals for session(s) ${missing.join(', ')}`)
  if (zeroOnly.length > 0 && measured === 0) warnings.push('every session reports zero tokens; is the run still starting?')
  const starts = sessions.map((session) => Date.parse(session.createdAt ?? '')).filter(Number.isFinite)
  const ends = sessions.map((session) => Date.parse(session.updatedAt ?? '')).filter(Number.isFinite)
  const startedMs = starts.length > 0 ? Math.min(...starts) : null
  const endedMs = ends.length > 0 ? Math.max(...ends) : null
  const primary = topLevel[0] ?? sessions[0]
  return {
    warnings,
    record: {
      kind: 'solo',
      tokenSource: 'dsh-session-projcache',
      wallClockSource: 'projcache-mtime',
      startedAt: startedMs === null ? null : new Date(startedMs).toISOString(),
      endedAt: endedMs === null ? null : new Date(endedMs).toISOString(),
      wallMs: startedMs !== null && endedMs !== null && endedMs >= startedMs ? endedMs - startedMs : null,
      model: primary.lastUsed,
      usage: { totals: measured > 0 ? totals : null, complete: missing.length === 0, sessionCount: sessions.length },
      sessions,
    },
  }
}
