#!/usr/bin/env node

/**
 * Automated SWE-bench Verified runner for DSH headless (Arm S) and headless-team (Arm C / P).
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
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../..')

function parseArgs(argv) {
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
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === '--subset') args.subset = path.resolve(next())
    else if (a === '--arms') args.arms = next().split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    else if (a === '--only') args.only = next()
    else if (a === '--limit') args.limit = Number(next())
    else if (a === '--tier') args.tier = Number(next())
    else if (a === '--interleave') args.interleave = true
    else if (a === '--no-interleave') args.interleave = false
    else if (a === '--timeout-min') args.timeoutMin = Number(next())
    else if (a === '--resume') args.resume = true
    else if (a === '--out-dir') args.outDir = path.resolve(next())
    else if (a === '--workdir-root') args.workdirRoot = path.resolve(next())
    else if (a === '--dry-run') args.dryRun = true
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: node evals/swebench/run-eval.mjs [options]
  --subset <path>        Subset JSON (default: evals/swebench/subset-v1.json)
  --arms <s,c[,p]>       Comma-separated arms (default: s,c)
  --only <instance_id>   Run only this instance_id
  --limit <n>            Max tasks from subset to run
  --tier <1|2>           Filter by tier
  --interleave           Alternate arms per task (default)
  --no-interleave        Run all tasks for arm 1, then arm 2
  --timeout-min <n>      Hard timeout per run in minutes (default: 20)
  --resume               Skip (arm, instance_id) with existing meta.json
  --out-dir <path>       Output directory (default: evals/swebench/results/latest)
  --workdir-root <path>  Temp repo/workdir root (default: /tmp/dsh-swebench-workdirs)
  --dry-run              Print planned runs without executing dsh`)
      process.exit(0)
    }
  }
  for (const arm of args.arms) {
    if (!['s', 'c', 'p'].includes(arm)) {
      throw new Error(`Invalid arm "${arm}". Valid arms: s, c, p`)
    }
  }
  return args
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

async function prepareWorkdir(mirrorDir, taskWorkdir, baseCommit) {
  await fs.rm(taskWorkdir, { recursive: true, force: true })
  await fs.mkdir(path.dirname(taskWorkdir), { recursive: true })
  await git(['clone', '--local', '--no-checkout', mirrorDir, taskWorkdir])
  await git(['checkout', '-B', 'main', baseCommit], { cwd: taskWorkdir })
  await git(['config', 'user.name', 'DSH Eval'], { cwd: taskWorkdir })
  await git(['config', 'user.email', 'eval@local'], { cwd: taskWorkdir })
}

function buildPrompt(task, arm) {
  if (arm === 's') {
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

function dshArgsForArm(arm) {
  if (arm === 's') {
    return ['--profile', 'headless', '--approval-policy', 'never', '--json', '-']
  }
  const overlayFile = arm === 'p' ? 'arm-p-fastpath.yml' : 'arm-c-default.yml'
  const overlayPath = path.join(__dirname, 'overlays', overlayFile)
  return ['--profile', 'headless-team', '--patch', overlayPath, '--approval-policy', 'never', '--json', '-']
}

function runDsh({ arm, cwd, prompt, timeoutMs, eventsPath, stderrPath }) {
  return new Promise((resolve) => {
    const args = dshArgsForArm(arm)
    const outStream = fsSync.createWriteStream(eventsPath, { encoding: 'utf8' })
    const errStream = fsSync.createWriteStream(stderrPath, { encoding: 'utf8' })
    const startedAt = new Date()
    let timedOut = false
    let killTimer = null

    const child = spawn('dsh', args, {
      cwd,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    })

    child.stdout.pipe(outStream)
    child.stderr.pipe(errStream)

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

    child.on('error', (err) => {
      clearTimeout(timeoutHandle)
      if (killTimer) clearTimeout(killTimer)
      errStream.write(`\n[spawn error] ${err.message}\n`)
      outStream.end()
      errStream.end()
      const endedAt = new Date()
      resolve({
        exitCode: -1,
        signal: null,
        timedOut,
        startedAt: startedAt.toISOString(),
        endedAt: endedAt.toISOString(),
        durationSec: Number(((endedAt - startedAt) / 1000).toFixed(2)),
      })
    })

    child.on('close', (code, signal) => {
      clearTimeout(timeoutHandle)
      if (killTimer) clearTimeout(killTimer)
      outStream.end()
      errStream.end()
      const endedAt = new Date()
      resolve({
        exitCode: code,
        signal,
        timedOut,
        startedAt: startedAt.toISOString(),
        endedAt: endedAt.toISOString(),
        durationSec: Number(((endedAt - startedAt) / 1000).toFixed(2)),
      })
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

async function extractPatch(taskWorkdir, baseCommit, stateObj) {
  const runBranch = stateObj?.git?.branch
  if (typeof runBranch === 'string' && runBranch.length > 0) {
    try {
      await git(['rev-parse', '--verify', runBranch], { cwd: taskWorkdir })
      const { stdout } = await git(
        ['diff', baseCommit, runBranch, '--', '.', ':!.agentteam', ':!.agentteam/**'],
        { cwd: taskWorkdir },
      )
      if (stdout.trim().length > 0) {
        return { patch: stdout, source: `branch:${runBranch}` }
      }
    } catch {
      // Fall back to working tree diff
    }
  }

  // Fallback: stage working tree (excluding .agentteam/) into a disposable temp index
  const tmpIndex = path.join(os.tmpdir(), `dsh-eval-idx-${process.pid}-${Date.now()}`)
  const baseIndex = path.join(taskWorkdir, '.git', 'index')
  try {
    if (fsSync.existsSync(baseIndex)) {
      await fs.copyFile(baseIndex, tmpIndex)
    }
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex }
    await git(['add', '-A'], { cwd: taskWorkdir, env })
    await git(['reset', '-q', '--', '.agentteam'], { cwd: taskWorkdir, env }).catch(() => {})
    const { stdout } = await git(
      ['diff', '--cached', baseCommit, '--', '.', ':!.agentteam', ':!.agentteam/**'],
      { cwd: taskWorkdir, env },
    )
    return { patch: stdout, source: 'workdir' }
  } finally {
    await fs.rm(tmpIndex, { force: true }).catch(() => {})
  }
}

function parseSoloUsageFromEvents(eventsText) {
  const lines = eventsText.split(/\r?\n/).filter(Boolean)
  let uncachedInput = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let foundAny = false
  let modelCalls = 0
  let stopReason = null

  const addUsage = (u) => {
    if (!u || typeof u !== 'object') return false
    const inTok = Number(u.input_tokens ?? u.inputTokens ?? u.prompt_tokens ?? u.uncachedInputTokens ?? 0)
    const outTok = Number(u.output_tokens ?? u.outputTokens ?? u.completion_tokens ?? 0)
    const crTok = Number(u.cache_read_input_tokens ?? u.cacheReadTokens ?? u.cached_tokens ?? 0)
    const cwTok = Number(u.cache_creation_input_tokens ?? u.cacheWriteTokens ?? 0)
    if (inTok + outTok + crTok + cwTok > 0) {
      uncachedInput += inTok
      output += outTok
      cacheRead += crTok
      cacheWrite += cwTok
      return true
    }
    return false
  }

  for (const line of lines) {
    let ev
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    // Check totals / cumulative usage shapes first
    if (ev.type === 'result' && ev.usage) {
      if (addUsage(ev.usage)) {
        foundAny = true
        modelCalls = Number(ev.num_turns ?? ev.turns ?? modelCalls) || modelCalls
      }
      if (ev.stop_reason) stopReason = ev.stop_reason
      continue
    }
    if (ev.usage && addUsage(ev.usage)) {
      foundAny = true
      modelCalls += 1
    } else if (ev.message?.usage && addUsage(ev.message.usage)) {
      foundAny = true
      modelCalls += 1
    } else if (ev.data?.usage && addUsage(ev.data.usage)) {
      foundAny = true
      modelCalls += 1
    }
  }

  if (!foundAny) {
    return {
      usageCoverageComplete: false,
      totalTokens: null,
      usageTotals: null,
      modelCalls: modelCalls || null,
      stopReason,
    }
  }
  const totals = {
    uncachedInputTokens: uncachedInput,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  }
  return {
    usageCoverageComplete: true,
    totalTokens: uncachedInput + output + cacheRead + cacheWrite,
    usageTotals: totals,
    modelCalls: modelCalls || null,
    stopReason,
  }
}

function summarizeTeamState(stateObj) {
  if (!stateObj) {
    return {
      phase: null,
      usageCoverageComplete: false,
      totalTokens: null,
      usageTotals: null,
      itemCount: null,
      reworkRounds: null,
      stallNudges: null,
      modelCalls: null,
    }
  }
  const complete = stateObj.usage?.coverage?.complete === true
  const t = stateObj.usage?.totals ?? null
  const totalTokens = complete && t
    ? (t.uncachedInputTokens || 0) + (t.outputTokens || 0) + (t.cacheReadTokens || 0) + (t.cacheWriteTokens || 0)
    : null
  const items = Array.isArray(stateObj.items) ? stateObj.items : []
  const events = Array.isArray(stateObj.events) ? stateObj.events : []
  const reworkRounds = items.reduce((acc, it) => acc + Math.max(0, (Number(it.reviewRound) || 0) - 1), 0)
  const stallNudges = events.filter((e) => e.type === 'watchdog/nudge' || e.type === 'stall/nudge').length
  const routing = stateObj.usage?.routing
  let modelCalls = null
  if (routing && typeof routing === 'object') {
    modelCalls = Object.values(routing).reduce((s, r) => s + (Number(r?.calls) || 0), 0)
  }
  return {
    phase: stateObj.phase ?? null,
    usageCoverageComplete: complete,
    totalTokens,
    usageTotals: t,
    itemCount: items.length,
    reworkRounds,
    stallNudges,
    modelCalls,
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
      console.log(`  [dry-run] arm=${q.arm} tier=${q.task.tier} id=${q.task.instance_id} repo=${q.task.repo}${skip ? ' (SKIP resume)' : ''}`)
    }
    return
  }

  await fs.mkdir(args.outDir, { recursive: true })
  const timeoutMs = Math.max(1, args.timeoutMin) * 60 * 1000

  for (let i = 0; i < queue.length; i++) {
    const { arm, task } = queue[i]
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
    await prepareWorkdir(mirrorDir, taskWorkdir, task.base_commit)

    const prompt = buildPrompt(task, arm)
    const eventsPath = path.join(runDir, 'events.ndjson')
    const stderrPath = path.join(runDir, 'stderr.log')

    const proc = await runDsh({
      arm,
      cwd: taskWorkdir,
      prompt,
      timeoutMs,
      eventsPath,
      stderrPath,
    })

    let stateObj = null
    if (arm === 'c' || arm === 'p') {
      const statePath = await findLatestTeamState(taskWorkdir)
      if (statePath) {
        const raw = await fs.readFile(statePath, 'utf8')
        await fs.writeFile(path.join(runDir, 'state.json'), raw, 'utf8')
        try {
          stateObj = JSON.parse(raw)
        } catch {}
      }
    }

    const { patch, source: patchSource } = await extractPatch(taskWorkdir, task.base_commit, stateObj)
    const patchBytes = Buffer.byteLength(patch, 'utf8')
    const patchLines = patch ? patch.split(/\r?\n/).length : 0
    const patchEmpty = patch.trim().length === 0

    const eventsText = await fs.readFile(eventsPath, 'utf8').catch(() => '')
    const metrics = arm === 's' ? parseSoloUsageFromEvents(eventsText) : summarizeTeamState(stateObj)

    const meta = {
      instance_id: task.instance_id,
      repo: task.repo,
      tier: task.tier,
      difficulty: task.difficulty,
      base_commit: task.base_commit,
      arm,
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

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
