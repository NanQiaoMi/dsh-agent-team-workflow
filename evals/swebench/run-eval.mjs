#!/usr/bin/env node

/**
 * Automated SWE-bench Verified runner for DSH headless (Arm S) and headless-team (Arm C / C+ / P).
 * Zero external dependencies.
 */

import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFile)
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_ROOT = path.resolve(__dirname, '../..')

export const DEFAULT_MAX_UNTRACKED_FILE_BYTES = 1024 * 1024 // 1 MiB per untracked file

export const EXCLUDED_ARTIFACT_DIRS = Object.freeze([
  '.agentteam',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.tox',
  'build',
  'dist',
  'node_modules',
])

const EXCLUDED_ARTIFACT_DIR_SET = new Set(EXCLUDED_ARTIFACT_DIRS)

export const PATCH_EXCLUDE_PATHSPECS = Object.freeze([
  ...EXCLUDED_ARTIFACT_DIRS.flatMap((dir) => [
    `:(exclude)${dir}`,
    `:(glob,exclude)**/${dir}`,
    `:(glob,exclude)**/${dir}/**`,
  ]),
  ':(glob,exclude)*.pyc',
  ':(glob,exclude)**/*.pyc',
  ':(glob,exclude)*.egg-info',
  ':(glob,exclude)*.egg-info/**',
  ':(glob,exclude)**/*.egg-info',
  ':(glob,exclude)**/*.egg-info/**',
])

const APPROVING_VERDICTS = new Set(['approve', 'approve_with_nits'])
const ERROR_FINAL_REASONS = new Set(['error', 'aborted', 'timeout', 'cancelled', 'canceled', 'failed'])
const VALID_ARMS = ['s', 'c', 'c2', 'p']

export function normalizeArmId(raw) {
  const normalized = String(raw ?? '').trim().toLowerCase()
  if (normalized === 'c+' || normalized === 'c-plus') return 'c2'
  return normalized
}

export function isTeamArm(arm) {
  return arm === 'c' || arm === 'c2' || arm === 'p'
}

const USAGE_TEXT = `Usage: node evals/swebench/run-eval.mjs [options]
  --subset <path>        Subset JSON (default: evals/swebench/subset-v1.json)
  --arms <s,c[,c2,p]>    Comma-separated arms (default: s,c; aliases: c+, c-plus)
  --only <instance_id>   Run only this instance_id
  --limit <n>            Max tasks from subset to run
  --tier <1|2>           Filter by tier
  --interleave           Alternate arms per task (default)
  --no-interleave        Run all tasks for arm 1, then arm 2
  --timeout-min <n>      Hard timeout per run in minutes (default: 20)
  --resume               Skip (arm, instance_id) with existing meta.json
  --out-dir <path>       Output directory (default: evals/swebench/results/latest)
  --workdir-root <path>  Temp repo/workdir root (default: /tmp/dsh-swebench-workdirs)
  --dry-run              Print planned runs without executing dsh`

export function parseArgs(argv) {
  const args = {
    subset: path.join(__dirname, 'subset-v1.json'),
    arms: ['s', 'c'],
    only: null,
    limit: null,
    tier: null,
    interleave: true,
    timeoutMin: 20,
    resume: false,
    outDir: path.join(__dirname, 'results/latest'),
    workdirRoot: '/tmp/dsh-swebench-workdirs',
    dryRun: false,
    help: false,
  }
  const takeValue = (idx, flag) => {
    if (idx + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`)
    }
    const next = argv[idx + 1]
    if (flag !== '--timeout-min' && flag !== '--limit' && flag !== '--tier' && next.startsWith('-')) {
      throw new Error(`Missing value for ${flag}`)
    }
    return next
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--subset') { args.subset = path.resolve(takeValue(i, a)); i += 1 }
    else if (a === '--arms') {
      args.arms = takeValue(i, a).split(',').map((s) => normalizeArmId(s)).filter(Boolean)
      i += 1
    }
    else if (a === '--only') { args.only = takeValue(i, a); i += 1 }
    else if (a === '--limit') { args.limit = Number(takeValue(i, a)); i += 1 }
    else if (a === '--tier') { args.tier = Number(takeValue(i, a)); i += 1 }
    else if (a === '--interleave') args.interleave = true
    else if (a === '--no-interleave') args.interleave = false
    else if (a === '--timeout-min') { args.timeoutMin = Number(takeValue(i, a)); i += 1 }
    else if (a === '--resume') args.resume = true
    else if (a === '--out-dir') { args.outDir = path.resolve(takeValue(i, a)); i += 1 }
    else if (a === '--workdir-root') { args.workdirRoot = path.resolve(takeValue(i, a)); i += 1 }
    else if (a === '--dry-run') args.dryRun = true
    else if (a === '--help' || a === '-h') { args.help = true }
    else {
      throw new Error(`Unknown argument: ${a}`)
    }
  }
  if (args.help) return args
  if (args.arms.length === 0) {
    throw new Error(`At least one arm must be specified via --arms (valid: ${VALID_ARMS.join(', ')})`)
  }
  for (const arm of args.arms) {
    if (!VALID_ARMS.includes(arm)) {
      throw new Error(`Invalid arm "${arm}". Valid arms: ${VALID_ARMS.join(', ')}`)
    }
  }
  if (!Number.isFinite(args.timeoutMin) || args.timeoutMin <= 0) {
    throw new Error(`Invalid --timeout-min "${args.timeoutMin}". Must be a positive finite number.`)
  }
  if (args.limit !== null && (!Number.isInteger(args.limit) || args.limit <= 0)) {
    throw new Error(`Invalid --limit "${args.limit}". Must be a positive integer.`)
  }
  if (args.tier !== null && args.tier !== 1 && args.tier !== 2) {
    throw new Error(`Invalid --tier "${args.tier}". Must be 1 or 2.`)
  }
  return args
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

export function parseOverlayYaml(yamlText) {
  const result = {
    provider: null,
    model: null,
    fastPath: null,
    hostVerifyOnReport: null,
    autoDiscoverVerifyCommands: null,
    persistLiveUsage: null,
    activeStallTimeoutSeconds: null,
    lazySpawnTimeoutSeconds: null,
    gitVerifyCommands: [],
  }
  const lines = String(yamlText ?? '').split(/\r?\n/)
  let currentId = null
  let inVerifyCommandsList = false
  let verifyCommandsIndent = -1

  for (const rawLine of lines) {
    const strippedComment = rawLine.replace(/#.*$/, '')
    if (!strippedComment.trim()) continue

    const indent = strippedComment.search(/\S/)
    const trimmed = strippedComment.trim()

    if (inVerifyCommandsList) {
      if (indent > verifyCommandsIndent && trimmed.startsWith('- ')) {
        const val = unquoteYamlScalar(trimmed.slice(2))
        if (val) result.gitVerifyCommands.push(val)
        continue
      }
      if (indent <= verifyCommandsIndent) {
        inVerifyCommandsList = false
      }
    }

    const idMatch = trimmed.match(/^-\s*id:\s*(\S+)/)
    if (idMatch) {
      currentId = unquoteYamlScalar(idMatch[1])
      continue
    }
    const inlineIdMatch = trimmed.match(/^-\s*\{\s*id:\s*([^,\s}]+)/)
    if (inlineIdMatch) {
      currentId = unquoteYamlScalar(inlineIdMatch[1])
      continue
    }

    const kvMatch = trimmed.match(/^([A-Za-z0-9_]+):\s*(.*)$/)
    if (!kvMatch) continue
    const [, key, rawVal] = kvMatch
    const val = rawVal.trim()

    if (currentId === 'agent-default-model') {
      if (key === 'provider' && val) result.provider = unquoteYamlScalar(val)
      else if (key === 'model' && val) result.model = unquoteYamlScalar(val)
    } else if (currentId === 'agent-team-workflow') {
      const scalar = unquoteYamlScalar(val)
      if (key === 'fastPath') {
        if (scalar === 'true') result.fastPath = true
        else if (scalar === 'false') result.fastPath = false
      } else if (key === 'hostVerifyOnReport') {
        if (scalar === 'true') result.hostVerifyOnReport = true
        else if (scalar === 'false') result.hostVerifyOnReport = false
      } else if (key === 'autoDiscoverVerifyCommands') {
        if (scalar === 'true') result.autoDiscoverVerifyCommands = true
        else if (scalar === 'false') result.autoDiscoverVerifyCommands = false
      } else if (key === 'persistLiveUsage') {
        if (scalar === 'true') result.persistLiveUsage = true
        else if (scalar === 'false') result.persistLiveUsage = false
      } else if (key === 'activeStallTimeoutSeconds') {
        if (scalar !== '' && Number.isFinite(Number(scalar))) {
          result.activeStallTimeoutSeconds = Number(scalar)
        }
      } else if (key === 'lazySpawnTimeoutSeconds') {
        if (scalar !== '' && Number.isFinite(Number(scalar))) {
          result.lazySpawnTimeoutSeconds = Number(scalar)
        }
      } else if (key === 'gitVerifyCommands') {
        result.gitVerifyCommands = []
        if (val === '' || val === null) {
          inVerifyCommandsList = true
          verifyCommandsIndent = indent
        } else if (val.startsWith('[') && val.endsWith(']')) {
          const inner = val.slice(1, -1).trim()
          if (inner.length > 0) {
            result.gitVerifyCommands = inner
              .split(',')
              .map((item) => unquoteYamlScalar(item))
              .filter(Boolean)
          }
        }
      }
    }
  }
  return result
}

export function overlayPathForArm(arm) {
  const id = normalizeArmId(arm)
  const overlayFile = !isTeamArm(id)
    ? 'arm-s-solo.yml'
    : id === 'p'
      ? 'arm-p-fastpath.yml'
      : id === 'c2'
        ? 'arm-c-plus.yml'
        : 'arm-c-default.yml'
  return path.join(__dirname, 'overlays', overlayFile)
}

export async function validateArmOverlays(arms, { overlayPaths = {} } = {}) {
  const infoByArm = {}
  for (const rawArm of arms) {
    const arm = normalizeArmId(rawArm)
    const overlayPath = overlayPaths[arm] ?? overlayPaths[rawArm] ?? overlayPathForArm(arm)
    if (!fsSync.existsSync(overlayPath)) {
      throw new Error(`Missing overlay file for arm "${arm}": ${overlayPath}`)
    }
    const yamlText = await fs.readFile(overlayPath, 'utf8')
    const parsed = parseOverlayYaml(yamlText)
    if (isTeamArm(arm) && parsed.fastPath === true) {
      if (
        parsed.hostVerifyOnReport === false ||
        (parsed.gitVerifyCommands.length === 0 && parsed.autoDiscoverVerifyCommands !== true)
      ) {
        throw new Error(
          `Arm "${arm}" (${path.basename(overlayPath)}) has fastPath: true with ` +
            `gitVerifyCommands=[${parsed.gitVerifyCommands.join(', ')}], ` +
            `autoDiscoverVerifyCommands=${parsed.autoDiscoverVerifyCommands}, and ` +
            `hostVerifyOnReport=${parsed.hostVerifyOnReport}. ` +
            `team_flow_plan hard-throws when fastPath is enabled without host verification commands. ` +
            `Configure non-empty gitVerifyCommands or set autoDiscoverVerifyCommands: true (and hostVerifyOnReport: true) in ${overlayPath} before running --arms ${arm}.`,
        )
      }
    }
    infoByArm[arm] = {
      overlayPath,
      overlayFile: `overlays/${path.basename(overlayPath)}`,
      ...parsed,
    }
  }
  return infoByArm
}

async function git(args, { cwd, env } = {}) {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd,
    env: env ?? process.env,
    maxBuffer: 64 * 1024 * 1024,
  })
  return { stdout, stderr }
}

async function ensureMirror(repo, workdirRoot) {
  const mirrorsDir = path.join(workdirRoot, '_repos')
  await fs.mkdir(mirrorsDir, { recursive: true })
  const mirrorDir = path.join(mirrorsDir, `${repo.replace(/\//g, '__')}.git`)
  if (!fsSync.existsSync(mirrorDir)) {
    const url = `https://github.com/${repo}.git`
    let lastErr = null
    for (let attempt = 1; attempt <= 3; attempt++) {
      console.log(`[mirror] cloning ${url} -> ${mirrorDir} (attempt ${attempt}/3)`)
      await fs.rm(mirrorDir, { recursive: true, force: true })
      try {
        await git([
          '-c',
          'http.version=HTTP/1.1',
          '-c',
          'http.postBuffer=524288000',
          'clone',
          '--mirror',
          url,
          mirrorDir,
        ])
        return mirrorDir
      } catch (err) {
        lastErr = err
        console.error(`[mirror] attempt ${attempt} failed: ${err.message}`)
      }
    }
    throw lastErr
  }
  return mirrorDir
}

function extractTreeFromMirror(mirrorDir, taskWorkdir, baseCommit) {
  return new Promise((resolve, reject) => {
    const gitProc = spawn('git', ['archive', '--format=tar', `${baseCommit}^{tree}`], {
      cwd: mirrorDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const tarProc = spawn('tar', ['-xf', '-', '-C', taskWorkdir], {
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    let gitStderr = ''
    let tarStderr = ''
    gitProc.stderr.on('data', (chunk) => { gitStderr += chunk.toString('utf8') })
    tarProc.stderr.on('data', (chunk) => { tarStderr += chunk.toString('utf8') })

    tarProc.stdin.on('error', () => {})
    gitProc.stdout.pipe(tarProc.stdin)

    let gitDone = false
    let tarDone = false
    let gitCode = null
    let tarCode = null
    let spawnErr = null
    let settled = false

    const finish = () => {
      if (settled) return
      if (spawnErr) {
        settled = true
        reject(spawnErr)
        return
      }
      if (!gitDone || !tarDone) return
      settled = true
      if (gitCode !== 0) {
        reject(new Error(`git archive failed for ${baseCommit} (exit ${gitCode}): ${gitStderr.trim()}`))
        return
      }
      if (tarCode !== 0) {
        reject(new Error(`tar extract failed for ${baseCommit} (exit ${tarCode}): ${tarStderr.trim()}`))
        return
      }
      resolve()
    }

    gitProc.on('error', (err) => {
      spawnErr = spawnErr ?? err
      gitDone = true
      try { tarProc.kill() } catch {}
      finish()
    })
    tarProc.on('error', (err) => {
      spawnErr = spawnErr ?? err
      tarDone = true
      try { gitProc.kill() } catch {}
      finish()
    })
    gitProc.on('close', (code) => {
      gitCode = code
      gitDone = true
      finish()
    })
    tarProc.on('close', (code) => {
      tarCode = code
      tarDone = true
      finish()
    })
  })
}

/**
 * Leak-proof workdir materialization: extracts ONLY the baseCommit tree from
 * mirrorDir via `git archive` and initializes a fresh single-commit git repo
 * with no remotes, tags, or post-baseCommit history.
 * @returns {Promise<string>} The initial commit SHA inside taskWorkdir (diff base).
 */
export async function prepareWorkdir(mirrorDir, taskWorkdir, baseCommit) {
  await fs.rm(taskWorkdir, { recursive: true, force: true })
  await fs.mkdir(taskWorkdir, { recursive: true })
  await git(['rev-parse', '--verify', `${baseCommit}^{tree}`], { cwd: mirrorDir })
  await extractTreeFromMirror(mirrorDir, taskWorkdir, baseCommit)
  await git(['init', '-q', '-b', 'main'], { cwd: taskWorkdir })
  await git(['config', 'user.name', 'DSH Eval'], { cwd: taskWorkdir })
  await git(['config', 'user.email', 'eval@local'], { cwd: taskWorkdir })
  await git(['config', 'commit.gpgsign', 'false'], { cwd: taskWorkdir })
  await git(['config', 'core.hooksPath', '/dev/null'], { cwd: taskWorkdir })
  await git(['add', '-A', '-f'], { cwd: taskWorkdir })
  await git(
    ['commit', '-q', '--allow-empty', '-m', `Base snapshot (${String(baseCommit).slice(0, 12)})`],
    { cwd: taskWorkdir },
  )
  const { stdout } = await git(['rev-parse', 'HEAD'], { cwd: taskWorkdir })
  return stdout.trim()
}

function buildPrompt(task, arm) {
  if (!isTeamArm(normalizeArmId(arm))) {
    return [
      `You are solving a real repository issue (${task.instance_id} in ${task.repo}).`,
      `Fix the bug or implement the requested change directly in the current working tree.`,
      ``,
      `Constraints:`,
      `- Make minimal, clean, well-tested changes to the repository.`,
      `- Run relevant existing unit tests (or targeted pytest/unittest commands) if available in the environment to verify your fix.`,
      `- Do NOT access external networks or look up solutions online.`,
      `- Leave your final edits in the repository (modified or newly created files).`,
      ``,
      `Problem Statement:`,
      task.problem_statement,
    ].join('\n')
  }

  return [
    `You are the Agent Team Lead solving a real repository issue (${task.instance_id} in ${task.repo}).`,
    `Coordinate your team using the Agent Team Workflow (start with team_flow_plan) and drive the workflow until the run reaches finalized.`,
    ``,
    `Constraints:`,
    `- Work inside this repository; if parallel git worktrees are enabled, ensure approved changes are merged into the run branch cleanly.`,
    `- Keep changes minimal, clean, and verified with targeted local tests where the environment supports them.`,
    `- Do NOT access external networks or look up solutions online.`,
    ``,
    `Problem Statement:`,
    task.problem_statement,
  ].join('\n')
}

export function dshArgsForArm(arm, overlayPath = overlayPathForArm(arm)) {
  if (!isTeamArm(normalizeArmId(arm))) {
    return ['--profile', 'headless', '--patch', overlayPath, '--approval-policy', 'never', '--json', '-']
  }
  return ['--profile', 'headless-team', '--patch', overlayPath, '--approval-policy', 'never', '--json', '-']
}

function finishStream(stream) {
  return new Promise((resolve) => {
    if (stream.writableFinished || stream.destroyed || stream.closed) {
      resolve()
      return
    }
    const done = () => {
      stream.off('finish', done)
      stream.off('close', done)
      stream.off('error', done)
      resolve()
    }
    stream.once('finish', done)
    stream.once('close', done)
    stream.once('error', done)
    stream.end()
  })
}

function runDsh({ arm, overlayPath, cwd, prompt, timeoutMs, eventsPath, stderrPath }) {
  return new Promise((resolve) => {
    const args = dshArgsForArm(arm, overlayPath)
    const outStream = fsSync.createWriteStream(eventsPath, { encoding: 'utf8' })
    const errStream = fsSync.createWriteStream(stderrPath, { encoding: 'utf8' })
    const startedAt = new Date()
    let timedOut = false
    let killTimer = null
    let settled = false

    const child = spawn('dsh', args, {
      cwd,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    })

    child.stdout.pipe(outStream)
    child.stderr.pipe(errStream)
    child.stdin.on('error', () => {})

    const timeoutHandle = setTimeout(() => {
      timedOut = true
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {}
      killTimer = setTimeout(() => {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {}
      }, 5000)
    }, timeoutMs)

    const finalize = async (exitCode, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutHandle)
      if (killTimer) clearTimeout(killTimer)
      const endedAt = new Date()
      await Promise.all([finishStream(outStream), finishStream(errStream)])
      resolve({
        exitCode,
        signal,
        timedOut,
        startedAt: startedAt.toISOString(),
        endedAt: endedAt.toISOString(),
        durationSec: Number(((endedAt - startedAt) / 1000).toFixed(2)),
      })
    }

    child.on('error', (err) => {
      errStream.write(`\n[spawn error] ${err.message}\n`)
      void finalize(-1, null)
    })

    child.on('close', (code, signal) => {
      void finalize(code, signal)
    })

    child.stdin.write(prompt)
    child.stdin.end()
  })
}

async function findLatestTeamState(taskWorkdir) {
  const teamsDir = path.join(taskWorkdir, '.agentteam', 'teams')
  if (!fsSync.existsSync(teamsDir)) return null
  const entries = await fs.readdir(teamsDir, { withFileTypes: true })
  let best = null
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const sp = path.join(teamsDir, e.name, 'state.json')
    if (!fsSync.existsSync(sp)) continue
    const st = await fs.stat(sp)
    if (!best || st.mtimeMs > best.mtimeMs) {
      best = { path: sp, mtimeMs: st.mtimeMs }
    }
  }
  return best ? best.path : null
}

export function isExcludedArtifactPath(relPath) {
  const normalized = String(relPath ?? '').replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length === 0) return false
  for (const seg of parts) {
    if (EXCLUDED_ARTIFACT_DIR_SET.has(seg)) return true
    if (seg.endsWith('.egg-info')) return true
  }
  const base = parts[parts.length - 1]
  if (base.endsWith('.pyc')) return true
  return false
}

async function isBinaryFile(absPath) {
  let handle = null
  try {
    handle = await fs.open(absPath, 'r')
    const buf = Buffer.allocUnsafe(8192)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    return buf.subarray(0, bytesRead).includes(0)
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

export async function extractPatch(
  taskWorkdir,
  baseRef,
  stateObj,
  { maxUntrackedFileBytes = DEFAULT_MAX_UNTRACKED_FILE_BYTES } = {},
) {
  const runBranch = stateObj?.git?.branch
  if (typeof runBranch === 'string' && runBranch.length > 0) {
    try {
      await git(['rev-parse', '--verify', runBranch], { cwd: taskWorkdir })
      const { stdout } = await git(
        ['diff', baseRef, runBranch, '--', '.', ...PATCH_EXCLUDE_PATHSPECS],
        { cwd: taskWorkdir },
      )
      if (stdout.trim().length > 0) {
        return { patch: stdout, source: `branch:${runBranch}` }
      }
    } catch {
      // Fall back to working tree diff
    }
  }

  // Fallback: stage tracked edits + vetted untracked text files into a disposable temp index
  const tmpIndex = path.join(os.tmpdir(), `dsh-eval-idx-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`)
  const baseIndex = path.join(taskWorkdir, '.git', 'index')
  try {
    if (fsSync.existsSync(baseIndex)) {
      await fs.copyFile(baseIndex, tmpIndex)
    }
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex }
    await git(['add', '-u', '--', '.', ...PATCH_EXCLUDE_PATHSPECS], { cwd: taskWorkdir, env })

    const { stdout: untrackedRaw } = await git(
      ['ls-files', '--others', '--exclude-standard', '-z', '--', '.', ...PATCH_EXCLUDE_PATHSPECS],
      { cwd: taskWorkdir, env },
    )
    const candidates = untrackedRaw.split('\0').filter(Boolean)
    const safeUntracked = []
    for (const relPath of candidates) {
      if (isExcludedArtifactPath(relPath)) continue
      const absPath = path.join(taskWorkdir, relPath)
      let st
      try {
        st = await fs.lstat(absPath)
      } catch {
        continue
      }
      if (!st.isFile()) continue
      if (st.size > maxUntrackedFileBytes) continue
      try {
        if (await isBinaryFile(absPath)) continue
      } catch {
        continue
      }
      safeUntracked.push(relPath)
    }

    const BATCH_SIZE = 200
    for (let i = 0; i < safeUntracked.length; i += BATCH_SIZE) {
      const batch = safeUntracked.slice(i, i + BATCH_SIZE)
      await git(['add', '--', ...batch], { cwd: taskWorkdir, env })
    }

    const { stdout } = await git(
      ['diff', '--cached', baseRef, '--', '.', ...PATCH_EXCLUDE_PATHSPECS],
      { cwd: taskWorkdir, env },
    )
    return { patch: stdout, source: 'workdir' }
  } finally {
    await fs.rm(tmpIndex, { force: true }).catch(() => {})
  }
}

function extractUsageTuple(u) {
  if (!u || typeof u !== 'object') return null
  const uncachedInput = Number(u.input_tokens ?? u.inputTokens ?? u.prompt_tokens ?? u.uncachedInputTokens ?? 0)
  const output = Number(u.output_tokens ?? u.outputTokens ?? u.completion_tokens ?? 0)
  const cacheRead = Number(u.cache_read_input_tokens ?? u.cacheReadTokens ?? u.cached_tokens ?? 0)
  const cacheWrite = Number(u.cache_creation_input_tokens ?? u.cacheWriteTokens ?? 0)
  if (![uncachedInput, output, cacheRead, cacheWrite].every(Number.isFinite)) return null
  if (uncachedInput + output + cacheRead + cacheWrite <= 0) return null
  return { uncachedInput, output, cacheRead, cacheWrite }
}

export function parseSoloUsageFromEvents(eventsText, { timedOut = false, exitCode = 0 } = {}) {
  const lines = String(eventsText ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0)
  const stepTotals = { uncachedInput: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  let stepCalls = 0
  let terminalUsage = null
  let terminalTurns = null
  let stopReason = null
  let sawCleanFinal = false
  let hadError = false
  let parseErrors = 0

  for (const line of lines) {
    let ev
    try {
      ev = JSON.parse(line)
    } catch {
      parseErrors += 1
      continue
    }
    if (!ev || typeof ev !== 'object') continue

    if (ev.type === 'error' || ev.is_error === true || Boolean(ev.error)) {
      hadError = true
    }

    if (ev.type === 'final') {
      const reason = ev.reason ?? ev.stop_reason ?? ev.stopReason ?? null
      if (reason !== null && reason !== undefined) stopReason = String(reason)
      const reasonLower = String(reason ?? '').toLowerCase()
      const isErrFinal = ev.is_error === true || Boolean(ev.error) || ev.status === 'error' || ERROR_FINAL_REASONS.has(reasonLower)
      if (isErrFinal) {
        hadError = true
      } else {
        sawCleanFinal = true
      }
      const tu = extractUsageTuple(ev.usage ?? ev.data?.usage)
      if (tu) terminalUsage = tu
      const turns = Number(ev.num_turns ?? ev.turns ?? 0)
      if (Number.isFinite(turns) && turns > 0) terminalTurns = turns
      continue
    }

    if (ev.type === 'result') {
      const reason = ev.stop_reason ?? ev.reason ?? ev.stopReason ?? null
      if (reason !== null && reason !== undefined) stopReason = String(reason)
      const isErrResult = ev.is_error === true || ev.subtype === 'error' || Boolean(ev.error)
      if (isErrResult) {
        hadError = true
      } else {
        sawCleanFinal = true
      }
      const tu = extractUsageTuple(ev.usage ?? ev.data?.usage)
      if (tu) terminalUsage = tu
      const turns = Number(ev.num_turns ?? ev.turns ?? 0)
      if (Number.isFinite(turns) && turns > 0) terminalTurns = turns
      continue
    }

    // Per-step usage (never combined with cumulative terminalUsage)
    const stepUsage = extractUsageTuple(ev.usage) ?? extractUsageTuple(ev.message?.usage) ?? extractUsageTuple(ev.data?.usage)
    if (stepUsage) {
      stepTotals.uncachedInput += stepUsage.uncachedInput
      stepTotals.output += stepUsage.output
      stepTotals.cacheRead += stepUsage.cacheRead
      stepTotals.cacheWrite += stepUsage.cacheWrite
      stepCalls += 1
    }
  }

  const chosen = terminalUsage ?? (stepCalls > 0 ? stepTotals : null)
  const modelCalls = terminalTurns ?? (stepCalls > 0 ? stepCalls : null)

  if (!chosen) {
    return {
      usageCoverageComplete: false,
      totalTokens: null,
      usageTotals: null,
      modelCalls,
      stopReason,
    }
  }

  const usageTotals = {
    uncachedInputTokens: chosen.uncachedInput,
    outputTokens: chosen.output,
    cacheReadTokens: chosen.cacheRead,
    cacheWriteTokens: chosen.cacheWrite,
  }
  const usageCoverageComplete = !timedOut && exitCode === 0 && sawCleanFinal && !hadError && parseErrors === 0
  const totalTokens = usageCoverageComplete
    ? chosen.uncachedInput + chosen.output + chosen.cacheRead + chosen.cacheWrite
    : null

  return {
    usageCoverageComplete,
    totalTokens,
    usageTotals,
    modelCalls,
    stopReason,
  }
}

export function summarizeTeamState(stateObj) {
  if (!stateObj) {
    return {
      phase: null,
      usageCoverageComplete: false,
      totalTokens: null,
      partialTotalTokens: null,
      usageTotals: null,
      itemCount: null,
      reworkRounds: null,
      stallNudges: null,
      modelCalls: null,
      verifyCommandsSource: null,
      resolvedVerifyCommands: [],
      lazySpawnEvents: 0,
      mergeConflicts: 0,
      autoApprovedItems: 0,
    }
  }
  const complete = stateObj.usage?.coverage?.complete === true
  const t = stateObj.usage?.totals ?? null
  const totalTokens = complete && t
    ? (t.uncachedInputTokens || 0) + (t.outputTokens || 0) + (t.cacheReadTokens || 0) + (t.cacheWriteTokens || 0)
    : null
  let partialTotalTokens = null
  if (!complete && t && typeof t === 'object') {
    const parts = [
      t.uncachedInputTokens ?? 0,
      t.outputTokens ?? 0,
      t.cacheReadTokens ?? 0,
      t.cacheWriteTokens ?? 0,
    ]
    if (parts.every(Number.isFinite)) {
      const sum = parts[0] + parts[1] + parts[2] + parts[3]
      if (sum > 0) partialTotalTokens = sum
    }
  }
  const items = Array.isArray(stateObj.items) ? stateObj.items : []
  const events = Array.isArray(stateObj.events) ? stateObj.events : []
  const reworkRounds = items.reduce((acc, it) => {
    const reviews = Array.isArray(it?.reviews) ? it.reviews : []
    const nonApproving = reviews.filter(
      (r) => r && r.status === 'submitted' && !APPROVING_VERDICTS.has(r.verdict),
    ).length
    return acc + nonApproving
  }, 0)
  const stallNudges = events.filter(
    (e) => e && (e.type === 'member/stall-nudge' || e.type === 'member/active-stall-warning'),
  ).length
  const lazySpawnEvents = events.filter(
    (e) => e && (e.type === 'member/lazy-spawn-retry' || e.type === 'member/lazy-spawn-timeout'),
  ).length
  const mergeConflicts = events.filter(
    (e) => e && e.type === 'git/worktree-merge-conflict',
  ).length
  const autoApprovedItems = items.filter(
    (it) => it && (it.approvedBy === 'host:auto-low-risk' || it.approvedBy === 'host:low-risk' || it.approvedBy === 'host:fast-path'),
  ).length
  const verifyCommandsSource = stateObj.settings?.verifyCommandsSource ?? null
  const resolvedVerifyCommands = Array.isArray(stateObj.settings?.gitVerifyCommands)
    ? stateObj.settings.gitVerifyCommands
    : []
  const routing = stateObj.usage?.routing
  let modelCalls = null
  if (routing && typeof routing === 'object') {
    modelCalls = Object.values(routing).reduce((s, r) => s + (Number(r?.calls) || 0), 0)
  }
  return {
    phase: stateObj.phase ?? null,
    usageCoverageComplete: complete,
    totalTokens,
    partialTotalTokens,
    usageTotals: t,
    itemCount: items.length,
    reworkRounds,
    stallNudges,
    modelCalls,
    verifyCommandsSource,
    resolvedVerifyCommands,
    lazySpawnEvents,
    mergeConflicts,
    autoApprovedItems,
  }
}

async function rebuildPredictionsJsonl(outDir, arm) {
  const armRunsDir = path.join(outDir, 'runs', arm)
  if (!fsSync.existsSync(armRunsDir)) return
  const ids = (await fs.readdir(armRunsDir)).sort()
  const lines = []
  for (const id of ids) {
    const predPath = path.join(armRunsDir, id, 'prediction.json')
    if (!fsSync.existsSync(predPath)) continue
    const raw = await fs.readFile(predPath, 'utf8')
    lines.push(JSON.stringify(JSON.parse(raw)))
  }
  const outPath = path.join(outDir, `predictions-${arm}.jsonl`)
  await fs.writeFile(outPath, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(USAGE_TEXT)
    return
  }

  const overlayInfoByArm = await validateArmOverlays(args.arms)

  const subset = JSON.parse(await fs.readFile(args.subset, 'utf8'))
  let tasks = subset.tasks ?? []
  if (args.tier !== null) tasks = tasks.filter((t) => t.tier === args.tier)
  if (args.only) tasks = tasks.filter((t) => t.instance_id === args.only)
  if (args.limit !== null) tasks = tasks.slice(0, args.limit)

  if (tasks.length === 0) {
    throw new Error('No tasks matched the given filters.')
  }

  const queue = []
  if (args.interleave) {
    for (const task of tasks) {
      for (const arm of args.arms) queue.push({ arm, task })
    }
  } else {
    for (const arm of args.arms) {
      for (const task of tasks) queue.push({ arm, task })
    }
  }

  let pluginCommit = 'unknown'
  try {
    pluginCommit = (await git(['rev-parse', 'HEAD'], { cwd: REPO_ROOT })).stdout.trim()
  } catch {}

  console.log(`Planned ${queue.length} run(s) across arms=[${args.arms.join(',')}] tasks=${tasks.length} timeout=${args.timeoutMin}m out=${args.outDir}`)
  if (args.dryRun) {
    for (const q of queue) {
      const metaPath = path.join(args.outDir, 'runs', q.arm, q.task.instance_id, 'meta.json')
      const skip = args.resume && fsSync.existsSync(metaPath)
      const ov = overlayInfoByArm[q.arm]
      console.log(`  [dry-run] arm=${q.arm} tier=${q.task.tier} id=${q.task.instance_id} repo=${q.task.repo} model=${ov.provider ?? '?'}/${ov.model ?? '?'}${skip ? ' (SKIP resume)' : ''}`)
    }
    return
  }

  await fs.mkdir(args.outDir, { recursive: true })
  const timeoutMs = Math.round(args.timeoutMin * 60 * 1000)

  for (let i = 0; i < queue.length; i++) {
    const { arm, task } = queue[i]
    const overlayInfo = overlayInfoByArm[arm]
    const runDir = path.join(args.outDir, 'runs', arm, task.instance_id)
    const metaPath = path.join(runDir, 'meta.json')
    if (args.resume && fsSync.existsSync(metaPath)) {
      console.log(`[${i + 1}/${queue.length}] SKIP (resume) arm=${arm} id=${task.instance_id}`)
      continue
    }

    console.log(`\n[${i + 1}/${queue.length}] START arm=${arm} tier=${task.tier} id=${task.instance_id} (${task.repo})`)
    await fs.mkdir(runDir, { recursive: true })

    const mirrorDir = await ensureMirror(task.repo, args.workdirRoot)
    const taskWorkdir = path.join(args.workdirRoot, arm, task.instance_id)
    const baseRef = await prepareWorkdir(mirrorDir, taskWorkdir, task.base_commit)

    const prompt = buildPrompt(task, arm)
    const eventsPath = path.join(runDir, 'events.ndjson')
    const stderrPath = path.join(runDir, 'stderr.log')

    const proc = await runDsh({
      arm,
      overlayPath: overlayInfo.overlayPath,
      cwd: taskWorkdir,
      prompt,
      timeoutMs,
      eventsPath,
      stderrPath,
    })

    let stateObj = null
    if (isTeamArm(arm)) {
      const statePath = await findLatestTeamState(taskWorkdir)
      if (statePath) {
        const raw = await fs.readFile(statePath, 'utf8')
        await fs.writeFile(path.join(runDir, 'state.json'), raw, 'utf8')
        try {
          stateObj = JSON.parse(raw)
        } catch {}
      }
    }

    const { patch, source: patchSource } = await extractPatch(taskWorkdir, baseRef, stateObj)
    const patchBytes = Buffer.byteLength(patch, 'utf8')
    const patchLines = patch ? patch.split(/\r?\n/).length : 0
    const patchEmpty = patch.trim().length === 0

    const eventsText = await fs.readFile(eventsPath, 'utf8').catch(() => '')
    const metrics = isTeamArm(arm)
      ? summarizeTeamState(stateObj)
      : parseSoloUsageFromEvents(eventsText, { timedOut: proc.timedOut, exitCode: proc.exitCode })

    const meta = {
      instance_id: task.instance_id,
      repo: task.repo,
      tier: task.tier,
      difficulty: task.difficulty,
      base_commit: task.base_commit,
      arm,
      overlay: overlayInfo.overlayFile,
      provider: overlayInfo.provider,
      model: overlayInfo.model,
      pluginCommit,
      startedAt: proc.startedAt,
      endedAt: proc.endedAt,
      durationSec: proc.durationSec,
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: proc.timedOut,
      patchSource,
      patchBytes,
      patchLines,
      patchEmpty,
      ...metrics,
    }

    await fs.writeFile(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8')
    await fs.writeFile(path.join(runDir, 'patch.diff'), patch, 'utf8')

    const prediction = {
      instance_id: task.instance_id,
      model_name_or_path: `dsh-arm-${arm}`,
      model_patch: patch,
    }
    await fs.writeFile(path.join(runDir, 'prediction.json'), JSON.stringify(prediction) + '\n', 'utf8')
    await rebuildPredictionsJsonl(args.outDir, arm)

    if (proc.timedOut || proc.exitCode !== 0 || patchEmpty) {
      const reasons = []
      if (proc.timedOut) reasons.push(`Timed out after ${args.timeoutMin}m`)
      if (proc.exitCode !== 0) reasons.push(`Non-zero exit code: ${proc.exitCode}`)
      if (patchEmpty) reasons.push('Extracted git diff patch is empty')
      await fs.writeFile(
        path.join(runDir, 'FAILED.md'),
        `# Failed Run: ${arm} / ${task.instance_id}\n\n- Reasons: ${reasons.join('; ')}\n- Duration: ${proc.durationSec}s\n- Patch source: ${patchSource}\n`,
        'utf8',
      )
    }

    console.log(
      `[${i + 1}/${queue.length}] DONE arm=${arm} id=${task.instance_id} dur=${proc.durationSec}s exit=${proc.exitCode} timedOut=${proc.timedOut} patchBytes=${patchBytes} tokens=${meta.totalTokens ?? 'n/a'} phase=${meta.phase ?? 'n/a'}`,
    )
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
