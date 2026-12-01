#!/usr/bin/env node
/**
 * Zero-LLM CLI helper for external reviewers (e.g. cross-model orchestrators)
 * to inspect, approve, or reject a `dsh-agent-team-workflow` checkpoint
 * directly on the persisted `state.json` blackboard using atomic writes.
 *
 * Usage:
 *   external-review status  [--state <path> | --cwd <dir> [--team <id>]]
 *   external-review approve [--state <path> | --cwd <dir> [--team <id>]] [--reviewer <name>] [--summary <text>] [--checkpoint-key <key>]
 *   external-review reject  [--state <path> | --cwd <dir> [--team <id>]] [--reviewer <name>] [--summary <text>] [--item <id>]... [--finding <json>]... [--findings-file <path>]
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  approveExternalCheckpoint,
  computeItemWaves,
  evaluateExternalCheckpoint,
  rejectExternalCheckpoint,
  upgradeState,
} from '../lib/workflow.js'

function parseArgs(argv) {
  const cmd = argv[0] ?? ''
  const opts = {
    state: null,
    cwd: process.cwd(),
    team: null,
    reviewer: 'external',
    summary: '',
    checkpointKey: null,
    items: [],
    findings: [],
    findingsFile: null,
  }
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`)
      i += 1
      return argv[i]
    }
    if (arg === '--state') opts.state = next()
    else if (arg === '--cwd') opts.cwd = next()
    else if (arg === '--team') opts.team = next()
    else if (arg === '--reviewer') opts.reviewer = next()
    else if (arg === '--summary') opts.summary = next()
    else if (arg === '--checkpoint-key') opts.checkpointKey = next()
    else if (arg === '--item' || arg === '--item-id') opts.items.push(next())
    else if (arg === '--finding') opts.findings.push(JSON.parse(next()))
    else if (arg === '--findings-file') opts.findingsFile = next()
    else if (arg === '-h' || arg === '--help') return { cmd: 'help', opts }
    else throw new Error(`unknown argument: ${arg}`)
  }
  return { cmd, opts }
}

function resolveStatePath(opts) {
  if (opts.state) return path.resolve(opts.state)
  const teamsDir = path.join(path.resolve(opts.cwd), '.agentteam', 'teams')
  if (opts.team) {
    return path.join(teamsDir, opts.team, 'state.json')
  }
  if (!fs.existsSync(teamsDir)) {
    throw new Error(`no .agentteam/teams directory found under ${opts.cwd}`)
  }
  const candidates = []
  for (const entry of fs.readdirSync(teamsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const file = path.join(teamsDir, entry.name, 'state.json')
    if (fs.existsSync(file)) {
      const stat = fs.statSync(file)
      candidates.push({ file, mtimeMs: stat.mtimeMs })
    }
  }
  if (candidates.length === 0) {
    throw new Error(`no state.json found under ${teamsDir}`)
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return candidates[0].file
}

function readStateAtomic(statePath) {
  if (!fs.existsSync(statePath)) throw new Error(`state file not found: ${statePath}`)
  const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  return upgradeState(parsed)
}

function writeStateAtomic(statePath, state) {
  state.rev = (Number.isInteger(state.rev) ? state.rev : 0) + 1
  const dir = path.dirname(statePath)
  const tmp = path.join(dir, `.state.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`)
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, statePath)
}

function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2))
  if (!cmd || cmd === 'help') {
    console.log('Usage: external-review <status|approve|reject> [--state <path> | --cwd <dir> [--team <id>]] [options]')
    return
  }

  const statePath = resolveStatePath(opts)
  const state = readStateAtomic(statePath)

  if (cmd === 'status') {
    const { waveById } = computeItemWaves(state.items)
    const evaluation = evaluateExternalCheckpoint(state, { settings: state.settings })
    console.log(JSON.stringify({
      ok: true,
      statePath,
      runId: state.runId,
      teamId: state.teamId,
      phase: state.phase,
      rev: state.rev,
      mode: evaluation.mode,
      awaiting: evaluation.awaiting,
      required: evaluation.required,
      externalReview: state.externalReview,
      items: state.items.map((it) => ({
        id: it.id,
        subject: it.subject,
        wave: waveById.get(it.id) ?? 0,
        status: it.status,
        owner: it.owner,
        worktreePath: it.git?.worktreePath ?? null,
        worktreeBranch: it.git?.worktreeBranch ?? null,
      })),
    }, null, 2))
    return
  }

  if (cmd === 'approve') {
    const result = approveExternalCheckpoint(state, {
      reviewer: opts.reviewer,
      summary: opts.summary,
      checkpointKey: opts.checkpointKey,
      settings: state.settings,
    })
    writeStateAtomic(statePath, state)
    console.log(JSON.stringify({ ok: true, statePath, rev: state.rev, externalReview: result.externalReview }, null, 2))
    return
  }

  if (cmd === 'reject') {
    let findings = [...opts.findings]
    if (opts.findingsFile) {
      const loaded = JSON.parse(fs.readFileSync(path.resolve(opts.findingsFile), 'utf8'))
      if (!Array.isArray(loaded)) throw new Error('--findings-file must contain a JSON array')
      findings = findings.concat(loaded)
    }
    const result = rejectExternalCheckpoint(state, {
      reviewer: opts.reviewer,
      summary: opts.summary,
      itemIds: opts.items,
      findings,
      settings: state.settings,
    })
    writeStateAtomic(statePath, state)
    console.log(JSON.stringify({
      ok: true,
      statePath,
      rev: state.rev,
      reopenedItems: result.reopenedItems,
      externalReview: result.externalReview,
    }, null, 2))
    return
  }

  throw new Error(`unknown subcommand "${cmd}"; expected status, approve, or reject`)
}

try {
  main()
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err?.message ?? String(err), code: err?.code ?? null }))
  process.exitCode = 1
}
