#!/usr/bin/env node
/**
 * Archive one real P6 live run into the layout in docs/evidence/live-p6.
 *
 * The operator runs this after a real DSH run finishes. It finds the newest
 * `.agentteam/teams/<team>/state.json` under the fixture, refuses to overwrite an
 * existing label, copies the state into both the summarizer input directory
 * and the per-run archive, and derives `meta.json` from the state, git and the
 * CLI arguments. Nothing is invented: a value the sources do not record stays
 * null.
 *
 * Usage:
 *   node bin/p6-capture.mjs --arm <a|b|c|d|e|f> --label <arm-seq> --fixture <fixture repo path>
 *     [--evidence <dir>] [--dsh-version <s>] [--model <s>] [--thinking <s>]
 *     [--notes <s>] [--failed <reason>] [--dry-run]
 */

import { constants as fsConstants } from 'node:fs'
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { runCommand } from '../lib/exec.js'
import { collectStateFiles } from '../lib/run-history.js'
import { usageCoverage } from '../lib/telemetry.js'
import { normalizeVerifyCommands } from '../lib/verify-command.js'
import { isLeadQuiescent } from '../lib/workflow/constants.js'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

/** Repository root, three levels above `packages/agent-team-workflow/bin`. */
export const DEFAULT_REPO_ROOT = resolve(MODULE_DIR, '..', '..', '..')

/** The fixture's documented P6 start commit (README §2). */
export const FIXTURE_START_COMMIT = '17ee30aadfae202c4509c03dffff789edee39b58'

/** Overlay file names, relative to the evidence root. */
export const ARM_OVERLAYS = Object.freeze({
  a: 'arm-a-baseline.yml',
  b: 'arm-b-default.yml',
  c: 'arm-c-aggressive.yml',
  d: 'arm-d-no-early.yml',
  e: 'arm-e-no-autoapprove.yml',
  f: 'arm-f-no-fanout.yml',
})

/**
 * The three P3 review switches each arm sets (README §1, §7). d/e/f are the
 * P7 leave-one-out arms: arm C with exactly one switch turned back off.
 */
export const ARM_SWITCHES = Object.freeze({
  a: Object.freeze({ earlyDownstreamStart: false, autoApproveLowRisk: false, reviewerFanout: 1 }),
  b: Object.freeze({ earlyDownstreamStart: false, autoApproveLowRisk: false, reviewerFanout: 1 }),
  c: Object.freeze({ earlyDownstreamStart: true, autoApproveLowRisk: true, reviewerFanout: 2 }),
  d: Object.freeze({ earlyDownstreamStart: false, autoApproveLowRisk: true, reviewerFanout: 2 }),
  e: Object.freeze({ earlyDownstreamStart: true, autoApproveLowRisk: false, reviewerFanout: 2 }),
  f: Object.freeze({ earlyDownstreamStart: true, autoApproveLowRisk: true, reviewerFanout: 1 }),
})

/** Arm labels used by the summarizer hint. */
const ARM_NAMES = Object.freeze({
  a: 'A 基线',
  b: 'B 默认',
  c: 'C 激进',
  d: 'D 去提前开工',
  e: 'E 去自动通过',
  f: 'F 去双审查者',
})

const USAGE =
  'usage: node bin/p6-capture.mjs --arm <a|b|c|d|e|f> --label <arm-seq, e.g. b-3 or b-3b> --fixture <fixture repo path> ' +
  '[--evidence <dir>] [--dsh-version <s>] [--model <s>] [--thinking <s>] [--notes <s>] [--failed <reason>] [--dry-run]'

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value, fallback = '') {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback
}

/** @returns the timestamp in ISO form, or null when the source is not a valid date. */
function isoOrNull(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
}

/** @returns whether a path exists; rethrows errors other than ENOENT. */
async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

/** Keep a state-provided name safe for one path segment. */
function safeSegment(value, fallback) {
  const safe = textOf(value)
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^\.+$/, '')
  return safe.length > 0 ? safe : fallback
}

/**
 * Parse and validate the CLI, without touching the filesystem.
 * The fixture's existence is checked by `captureRun`.
 * @param argv - arguments after the script path.
 * @param options - `{ cwd, repoRoot }` for resolving paths and the default evidence dir.
 * @returns normalized options with absolute paths, `seq` and `overlay`.
 */
export function parseCaptureArgs(argv, { cwd = process.cwd(), repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const resolvedRepoRoot = resolve(repoRoot)
  const options = {
    arm: null,
    label: null,
    fixture: null,
    evidence: resolve(resolvedRepoRoot, 'docs', 'evidence', 'live-p6'),
    dshVersion: null,
    model: null,
    thinking: null,
    notes: null,
    failed: null,
    dryRun: false,
    repoRoot: resolvedRepoRoot,
    seq: null,
    overlay: null,
  }
  let index = 0
  const nextValue = (flag) => {
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value\n${USAGE}`)
    index += 1
    return value
  }
  for (; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--arm') options.arm = nextValue(arg)
    else if (arg === '--label') options.label = nextValue(arg)
    else if (arg === '--fixture') options.fixture = resolve(cwd, nextValue(arg))
    else if (arg === '--evidence') options.evidence = resolve(cwd, nextValue(arg))
    else if (arg === '--dsh-version') options.dshVersion = nextValue(arg) || null
    else if (arg === '--model') options.model = nextValue(arg) || null
    else if (arg === '--thinking') options.thinking = nextValue(arg) || null
    else if (arg === '--notes') options.notes = nextValue(arg) || null
    else if (arg === '--failed') {
      const reason = nextValue(arg).trim()
      if (reason.length === 0) throw new Error(`--failed needs a non-empty reason\n${USAGE}`)
      options.failed = reason
    } else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--help' || arg === '-h') throw new Error(USAGE)
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}\n${USAGE}`)
    else throw new Error(`unexpected argument ${arg}\n${USAGE}`)
  }
  if (options.arm === null) throw new Error(`--arm is required\n${USAGE}`)
  if (!Object.hasOwn(ARM_OVERLAYS, options.arm)) throw new Error(`--arm must be one of a, b, c, d, e or f (got "${options.arm}")\n${USAGE}`)
  if (options.label === null) throw new Error(`--label is required\n${USAGE}`)
  const match = /^([a-f])-([0-9]+[a-z]?)$/.exec(options.label)
  if (match === null) throw new Error(`--label must match ^[a-f]-\\d+[a-z]?$ (e.g. b-3 or b-3b)\n${USAGE}`)
  if (match[1] !== options.arm) throw new Error(`--label prefix "${match[1]}-" does not match --arm "${options.arm}"\n${USAGE}`)
  if (options.fixture === null) throw new Error(`--fixture is required\n${USAGE}`)
  options.seq = match[2]
  options.overlay = `overlays/${ARM_OVERLAYS[options.arm]}`
  return options
}

/** @returns one routing field shared by every recorded member, or null. */
function routingValue(state, key) {
  if (!isRecord(state?.usage?.routing)) return null
  const values = [
    ...new Set(
      Object.values(state.usage.routing)
        .map((entry) => (isRecord(entry) ? entry[key] : null))
        .filter((value) => typeof value === 'string' && value.length > 0),
    ),
  ]
  return values.length === 1 ? values[0] : null
}

/** @returns one string setting recorded in the run, or null. */
function stateSetting(state, key) {
  const value = state?.settings?.[key]
  return typeof value === 'string' ? value : null
}

/** @returns the normalized verify command strings recorded in the run, or null. */
function verifyCommandsOf(state) {
  const raw = state?.settings?.gitVerifyCommands
  if (!Array.isArray(raw)) return null
  return normalizeVerifyCommands(raw).map((entry) => entry.command)
}

/**
 * Build the README §4 meta record from the state, git and CLI values.
 * Every unknown value stays null; `checks` is the only extra key.
 */
export function buildMeta({ options, state, commit = null, fixtureHead = null, checks = [], now = new Date().toISOString() }) {
  const coverage = usageCoverage(state)
  return {
    label: options.label,
    arm: options.arm,
    overlay: options.overlay ?? `overlays/${ARM_OVERLAYS[options.arm]}`,
    commit: commit ?? null,
    date: now,
    startedAt: isoOrNull(state?.createdAt),
    endedAt: isoOrNull(state?.finalizedAt),
    phase: textOf(state?.phase, '') || null,
    runId: textOf(state?.runId, '') || null,
    dshVersion: options.dshVersion ?? null,
    node: process.version,
    os: process.platform,
    provider: routingValue(state, 'provider'),
    model: options.model ?? routingValue(state, 'model'),
    thinking: options.thinking ?? null,
    fixtureHead: fixtureHead ?? null,
    itemCount: Array.isArray(state?.items) ? state.items.length : null,
    reviewDepth: stateSetting(state, 'defaultReviewDepth'),
    worktreeMode: stateSetting(state, 'worktreeIsolation'),
    verifyCommands: verifyCommandsOf(state),
    usageCoverageComplete: coverage === null ? null : coverage.complete,
    notes: options.notes ?? null,
    checks,
  }
}

function itemById(state, itemId) {
  if (!Array.isArray(state?.items)) return null
  return state.items.find((item) => isRecord(item) && item.id === itemId) ?? null
}

function uniqueStrings(values) {
  return [...new Set(values.filter((value) => typeof value === 'string' && value.length > 0))]
}

/**
 * Whether one item was approved by the low-risk host path.
 * @returns true/false, or null when the item is not on the board.
 */
function autoApprovedObservation(state, itemId) {
  const item = itemById(state, itemId)
  if (item === null) return null
  if (isRecord(item.report?.autoApproved)) return true
  if (item.approvedBy === 'host:low-risk') return true
  const events = Array.isArray(state?.events) ? state.events : []
  return events.some(
    (event) =>
      event?.type === 'item/auto-approved' &&
      typeof event.detail === 'string' &&
      (event.detail === itemId || event.detail.startsWith(`${itemId}:`)),
  )
}

/**
 * Reviewers recorded for one item. Submitted/pending review records win;
 * otherwise the plan-time assignment (`item.reviewers`) is used.
 * @returns a comma-joined name list, or null when nothing is recorded.
 */
function reviewerObservation(state, itemId) {
  const item = itemById(state, itemId)
  if (item === null) return null
  const reviews = Array.isArray(item.reviews) ? item.reviews : []
  const fromReviews = uniqueStrings(
    reviews
      .filter((review) => isRecord(review) && (review.status === 'submitted' || review.status === 'pending'))
      .map((review) => review.reviewer),
  )
  if (fromReviews.length > 0) return fromReviews.join(', ')
  const declared = uniqueStrings(Array.isArray(item.reviewers) ? item.reviewers : [])
  return declared.length > 0 ? declared.join(', ') : null
}

/** @returns the item's start/provisioning time, or null when not recorded. */
function itemStartMs(state, item) {
  const stamp = Date.parse(item?.git?.worktreeCreatedAt ?? '')
  if (Number.isFinite(stamp)) return stamp
  for (const event of Array.isArray(state?.events) ? state.events : []) {
    if (event?.type !== 'git/worktree' || typeof event.detail !== 'string') continue
    if (event.detail !== item.id && !event.detail.startsWith(`${item.id} `)) continue
    const at = Date.parse(event.at ?? '')
    if (Number.isFinite(at)) return at
  }
  return null
}

/**
 * Whether one item started before every upstream item was approved.
 * `git.earlyStartFrom` is the direct provisioning signal; otherwise the
 * worktree/start timestamps are compared with the upstream `approvedAt`s.
 * @returns true/false, or null when the state cannot decide it.
 */
function earlyStartObservation(state, itemId) {
  const item = itemById(state, itemId)
  if (item === null) return null
  const earlyFrom = Array.isArray(item.git?.earlyStartFrom)
    ? item.git.earlyStartFrom.filter((entry) => typeof entry === 'string' && entry.length > 0)
    : []
  if (earlyFrom.length > 0) return true
  const blockers = Array.isArray(item.blockedBy)
    ? item.blockedBy.filter((entry) => typeof entry === 'string' && entry.length > 0)
    : []
  if (blockers.length === 0) return null
  const start = itemStartMs(state, item)
  if (start === null) return null
  const approvals = []
  for (const blocker of blockers) {
    const approvedAt = Date.parse(itemById(state, blocker)?.approvedAt ?? '')
    if (!Number.isFinite(approvedAt)) return null
    approvals.push(approvedAt)
  }
  // "before both were approved" = before the later approval completed.
  return start < Math.max(...approvals)
}

/** @returns the run's quiescence setting when recorded, else null. */
function leadQuiescenceObservation(state) {
  if (!isRecord(state?.settings)) return null
  return isLeadQuiescent(state.settings)
}

/**
 * Whether any submitted review cited a hostVerified snapshot. This is an
 * informational signal for the b/c arms, not a pass/fail gate.
 * @returns true/false, or null when the run has no submitted review.
 */
function reviewReuseObservation(state) {
  const submitted = []
  for (const item of Array.isArray(state?.items) ? state.items : []) {
    for (const review of Array.isArray(item?.reviews) ? item.reviews : []) {
      if (review?.status === 'submitted') submitted.push(review)
    }
  }
  if (submitted.length === 0) return null
  return submitted.some(
    (review) =>
      Array.isArray(review.evidenceChecked) &&
      review.evidenceChecked.some((entry) => typeof entry === 'string' && /hostVerified\b|host[- ]verified/i.test(entry)),
  )
}

/**
 * Derive the switch-effect checks from the state's items/events.
 * A check whose signal is absent has `observed: null, ok: null`.
 * @param state - persisted run state.
 * @param arm - one of `ARM_SWITCHES`' keys.
 * @returns `[{ name, expected, observed, ok }]`.
 */
export function buildChecks(state, arm) {
  const switches = ARM_SWITCHES[arm] ?? ARM_SWITCHES.a
  const expectAuto = switches.autoApproveLowRisk
  const expectEarly = switches.earlyDownstreamStart
  const expectedFixReviewer = switches.reviewerFanout >= 2 ? 'reviewer-2' : 'reviewer'
  const autoObserved = autoApprovedObservation(state, 'docs-api')
  const fixObserved = reviewerObservation(state, 'fix-normalize')
  const addObserved = reviewerObservation(state, 'add-summarize')
  const earlyObserved = earlyStartObservation(state, 'docs-api')
  const coverage = usageCoverage(state)
  return [
    {
      name: 'autoApproveLowRisk/docs-api',
      expected: expectAuto,
      observed: autoObserved,
      ok: autoObserved === null ? null : autoObserved === expectAuto,
    },
    {
      name: 'reviewerFanout/fix-normalize',
      expected: expectedFixReviewer,
      observed: fixObserved,
      ok: fixObserved === null ? null : fixObserved === expectedFixReviewer,
    },
    {
      name: 'reviewerFanout/add-summarize',
      expected: 'reviewer',
      observed: addObserved,
      ok: addObserved === null ? null : addObserved === 'reviewer',
    },
    {
      name: 'earlyDownstreamStart/docs-api',
      expected: expectEarly,
      observed: earlyObserved,
      ok: earlyObserved === null ? null : earlyObserved === expectEarly,
    },
    {
      name: 'usageCoverageComplete',
      expected: true,
      observed: coverage === null ? null : coverage.complete,
      ok: coverage === null ? null : coverage.complete === true,
    },
    { name: 'info/leadQuiescence', expected: null, observed: leadQuiescenceObservation(state), ok: null },
    { name: 'info/reviewReuseHostVerify', expected: null, observed: reviewReuseObservation(state), ok: null },
  ]
}

/** @returns the newest `state.json` under `<fixture>/.agentteam/teams`, by mtime. */
async function newestStateFile(fixture) {
  const root = join(fixture, '.agentteam', 'teams')
  const files = await collectStateFiles(root)
  let best = null
  for (const file of files) {
    const info = await stat(file).catch(() => null)
    if (info === null) continue
    if (best === null || info.mtimeMs > best.mtimeMs || (info.mtimeMs === best.mtimeMs && file > best.file)) {
      best = { file, mtimeMs: info.mtimeMs }
    }
  }
  if (best === null) throw new Error(`no state.json found under ${root}`)
  return best.file
}

/** @returns this repo's HEAD, or null with a warning. */
async function readGitHead(repoRoot, exec, warnings) {
  const result = await runCommand(exec, 'git', ['rev-parse', 'HEAD'], { cwd: repoRoot, timeout: 15_000 })
  if (result.exitCode === 0 && result.stdout.trim().length > 0) return result.stdout.trim()
  warnings.push(`could not read git HEAD in ${repoRoot}: ${result.stderr.trim() || `git exit ${result.exitCode}`}`)
  return null
}

/**
 * The fixture HEAD moves during a run, so record the documented start commit
 * only while it is still an ancestor of the current HEAD.
 * @returns the full start commit, or null with a warning.
 */
async function resolveFixtureHead(fixture, exec, warnings) {
  const result = await runCommand(exec, 'git', ['merge-base', '--is-ancestor', FIXTURE_START_COMMIT, 'HEAD'], {
    cwd: fixture,
    timeout: 15_000,
  })
  if (result.exitCode === 0) return FIXTURE_START_COMMIT
  if (result.exitCode === 1) {
    warnings.push(`fixture HEAD does not descend from ${FIXTURE_START_COMMIT.slice(0, 7)}; meta.fixtureHead is null`)
    return null
  }
  warnings.push(
    `could not check whether ${FIXTURE_START_COMMIT.slice(0, 7)} is an ancestor of fixture HEAD: ` +
      `${result.stderr.trim() || `git exit ${result.exitCode}`}; meta.fixtureHead is null`,
  )
  return null
}

function failedMarkdown({ options, state, statePath, now }) {
  return [
    `# FAILED run: ${options.label}`,
    '',
    `- arm: ${options.arm}`,
    `- reason: ${options.failed}`,
    `- archivedAt: ${now}`,
    `- sourceState: ${statePath}`,
    `- phase: ${textOf(state?.phase, '') || 'unknown'}`,
    `- runId: ${textOf(state?.runId, '') || 'unknown'}`,
    '',
    'This sample was archived with `--failed`; it is not a finalized sample and must not be counted as one.',
    '',
  ].join('\n')
}

/**
 * Archive one run. Throws on validation/preflight errors; a failed
 * switch-effect check only produces a warning, never a refusal.
 * @param options - output of `parseCaptureArgs`.
 * @param context - `{ exec, now }` injection points for tests.
 * @returns `{ dryRun, statePath, teamId, state, checks, meta, warnings, files, armDir, runDir }`.
 */
export async function captureRun(options, { exec = null, now = () => new Date().toISOString() } = {}) {
  const warnings = []
  const fixtureInfo = await stat(options.fixture).catch(() => null)
  if (fixtureInfo === null || !fixtureInfo.isDirectory()) {
    throw new Error(`fixture not found or not a directory: ${options.fixture}`)
  }

  const statePath = await newestStateFile(options.fixture)
  let state
  try {
    state = JSON.parse(await readFile(statePath, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read ${statePath}: ${error?.message ?? String(error)}`)
  }
  if (!isRecord(state)) throw new Error(`${statePath} does not contain a workflow state object`)

  const teamDir = dirname(statePath)
  const teamId =
    typeof state.teamId === 'string' && state.teamId.length > 0 ? state.teamId : basename(teamDir)
  const armDir = join(options.evidence, options.arm, options.seq)
  const runDir = join(options.evidence, 'runs', options.label)
  for (const existing of [armDir, runDir]) {
    if (await pathExists(existing)) {
      throw new Error(`refusing to overwrite: ${existing} already exists; choose a new label (for example ${options.seq}b)`)
    }
  }

  if (options.failed === null && state.phase !== 'finalized') {
    throw new Error(
      `run ${state.runId ?? '(no runId)'} is in phase ${JSON.stringify(state.phase ?? null)}, not "finalized"; ` +
        'archive a broken or non-finalized run with --failed <reason>',
    )
  }
  if (options.failed === null && (typeof state.runId !== 'string' || state.runId.length === 0)) {
    warnings.push('state has no runId; the summarizer will skip this sample')
  }

  const overlaySrc = join(options.evidence, 'overlays', ARM_OVERLAYS[options.arm])
  const taskSrc = join(options.evidence, 'task.txt')
  for (const required of [overlaySrc, taskSrc]) {
    const info = await stat(required).catch(() => null)
    if (info === null || !info.isFile()) throw new Error(`missing archive input: ${required}`)
  }
  const reportSrc = join(teamDir, 'report.md')
  const hasReport = await pathExists(reportSrc)

  const commit = await readGitHead(options.repoRoot, exec, warnings)
  const fixtureHead = await resolveFixtureHead(options.fixture, exec, warnings)
  const nowIso = now()
  const checks = buildChecks(state, options.arm)
  const meta = buildMeta({ options, state, commit, fixtureHead, checks, now: nowIso })

  const armStatePath = join(armDir, '.agentteam', 'teams', safeSegment(teamId, 'team'), 'state.json')
  const runStatePath = join(runDir, 'state.json')
  const runOverlayPath = join(runDir, 'overlay.yml')
  const runTaskPath = join(runDir, 'task.txt')
  const runReportPath = hasReport ? join(runDir, 'report.md') : null
  const metaPath = join(runDir, 'meta.json')
  const failedPath = options.failed === null ? null : join(runDir, 'FAILED.md')
  const files = [
    armStatePath,
    runStatePath,
    runOverlayPath,
    runTaskPath,
    ...(runReportPath === null ? [] : [runReportPath]),
    metaPath,
    ...(failedPath === null ? [] : [failedPath]),
  ]

  if (options.dryRun) {
    return { dryRun: true, statePath, teamId, state, checks, meta, warnings, files, armDir, runDir }
  }

  const exclusiveCopy = (source, target) => copyFile(source, target, fsConstants.COPYFILE_EXCL)
  await mkdir(dirname(armStatePath), { recursive: true })
  await exclusiveCopy(statePath, armStatePath)
  await mkdir(runDir, { recursive: true })
  await exclusiveCopy(statePath, runStatePath)
  await exclusiveCopy(overlaySrc, runOverlayPath)
  await exclusiveCopy(taskSrc, runTaskPath)
  if (runReportPath !== null) await exclusiveCopy(reportSrc, runReportPath)
  await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
  if (failedPath !== null) {
    await writeFile(failedPath, failedMarkdown({ options, state, statePath, now: nowIso }), { encoding: 'utf8', flag: 'wx' })
  }
  return { dryRun: false, statePath, teamId, state, checks, meta, warnings, files, armDir, runDir }
}

function show(value) {
  if (value === null || value === undefined) return 'n/a'
  return typeof value === 'string' ? JSON.stringify(value) : String(value)
}

function printChecks(checks) {
  console.log('switch-effect checks:')
  for (const check of checks) {
    const status = check.ok === true ? 'PASS' : check.ok === false ? 'WARN' : 'info'
    console.log(
      `  ${status.padEnd(4)} ${check.name.padEnd(38)} expected=${show(check.expected)} observed=${show(check.observed)}`,
    )
  }
}

function summarizerHint(options) {
  const pair = options.arm === 'a' || options.arm === 'b' ? ['a', 'b'] : options.arm === 'c' ? ['b', 'c'] : ['c', options.arm]
  const packageRoot = resolve(options.repoRoot, 'packages', 'agent-team-workflow')
  const base = relative(packageRoot, options.evidence).split(sep).join('/') || '.'
  const dir = (arm) => (base === '.' ? arm : `${base}/${arm}`)
  return (
    `node bench/summarize-ab-runs.mjs --before ${dir(pair[0])} --after ${dir(pair[1])} ` +
    `--before-label "${ARM_NAMES[pair[0]]}" --after-label "${ARM_NAMES[pair[1]]}" ` +
    `--out ${base === '.' ? '' : `${base}/`}ab-summary-${pair[0]}-vs-${pair[1]}.md`
  )
}

async function main(argv) {
  const options = parseCaptureArgs(argv)
  const result = await captureRun(options)
  console.log(`${result.dryRun ? 'dry run' : 'archived'} ${options.label} (arm ${options.arm})`)
  console.log(`  runId: ${result.meta.runId ?? 'n/a'}`)
  console.log(`  phase: ${result.meta.phase ?? 'n/a'}`)
  console.log(`  source: ${result.statePath}`)
  console.log(`  arm state: ${result.files[0]}`)
  console.log(`  run dir: ${result.runDir}`)
  printChecks(result.checks)
  for (const warning of result.warnings) console.warn(`warning: ${warning}`)
  const failedChecks = result.checks.filter((check) => check.ok === false)
  if (failedChecks.length > 0) {
    console.warn(`warning: ${failedChecks.length} switch-effect check(s) did not match; the archive was kept, review meta.checks`)
  }
  if (result.dryRun) {
    console.log('would write:')
    for (const file of result.files) console.log(`  ${file}`)
    console.log('dry run: nothing was written')
  }
  console.log(`next (from packages/agent-team-workflow): ${summarizerHint(options)}`)
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (invokedDirectly) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error?.message ?? String(error))
    process.exitCode = 1
  })
}
