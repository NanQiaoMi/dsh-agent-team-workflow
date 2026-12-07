#!/usr/bin/env node

/**
 * Summarize SWE-bench Verified live runs and (optionally) official judge reports
 * following ADR-008 evidence discipline (median + min-max, complete token coverage only).
 */

import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function parseArgs(argv) {
  const args = {
    subset: path.join(__dirname, 'subset-v1.json'),
    resultsDir: path.join(__dirname, 'results/latest'),
    judges: {},
    out: null,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === '--subset') args.subset = path.resolve(next())
    else if (a === '--results-dir') args.resultsDir = path.resolve(next())
    else if (a === '--judge-s') args.judges.s = path.resolve(next())
    else if (a === '--judge-c') args.judges.c = path.resolve(next())
    else if (a === '--judge-p') args.judges.p = path.resolve(next())
    else if (a === '--out') args.out = path.resolve(next())
  }
  return args
}

function median(nums) {
  if (!nums.length) return null
  const s = [...nums].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

function fmtMedRange(nums, fmt = (v) => String(Math.round(v))) {
  if (!nums.length) return 'n/a'
  const m = median(nums)
  const lo = Math.min(...nums)
  const hi = Math.max(...nums)
  return `${fmt(m)} (${fmt(lo)}–${fmt(hi)})`
}

async function loadJudgeSet(judgePath) {
  if (!judgePath || !fsSync.existsSync(judgePath)) return null
  const data = JSON.parse(await fs.readFile(judgePath, 'utf8'))
  const ids = data.resolved_ids ?? data.resolved ?? []
  return new Set(Array.isArray(ids) ? ids : [])
}

async function loadArmRuns(resultsDir, arm) {
  const armDir = path.join(resultsDir, 'runs', arm)
  if (!fsSync.existsSync(armDir)) return []
  const ids = (await fs.readdir(armDir)).sort()
  const runs = []
  for (const id of ids) {
    const mp = path.join(armDir, id, 'meta.json')
    if (!fsSync.existsSync(mp)) continue
    try {
      runs.push(JSON.parse(await fs.readFile(mp, 'utf8')))
    } catch {}
  }
  return runs
}

function computeStats(runs, judgeSet) {
  const n = runs.length
  if (n === 0) return null
  const nonEmpty = runs.filter((r) => r.patchEmpty === false).length
  const timeouts = runs.filter((r) => r.timedOut === true).length
  const finalized = runs.filter((r) => r.phase === 'finalized').length
  const isTeam = runs.some((r) => r.arm === 'c' || r.arm === 'p')
  const durations = runs.map((r) => r.durationSec).filter((v) => typeof v === 'number')
  const completeTokens = runs
    .filter((r) => r.usageCoverageComplete === true && typeof r.totalTokens === 'number')
    .map((r) => r.totalTokens)

  let resolvedCount = null
  if (judgeSet) {
    resolvedCount = runs.filter((r) => judgeSet.has(r.instance_id)).length
  }

  const totalTokensSum = completeTokens.length === n ? completeTokens.reduce((a, b) => a + b, 0) : null
  const costPerResolved =
    resolvedCount && resolvedCount > 0 && totalTokensSum !== null
      ? Math.round(totalTokensSum / resolvedCount)
      : null

  return {
    n,
    nonEmpty,
    timeouts,
    finalized: isTeam ? finalized : null,
    durations,
    completeTokens,
    resolvedCount,
    costPerResolved,
  }
}

function renderArmRow(label, stats) {
  if (!stats) return null
  const pct = (a, b) => `${a}/${b} (${((a / b) * 100).toFixed(1)}%)`
  const resolved = stats.resolvedCount === null ? '待官方裁判' : pct(stats.resolvedCount, stats.n)
  const fin = stats.finalized === null ? 'n/a' : pct(stats.finalized, stats.n)
  const tokStr = stats.completeTokens.length
    ? `${fmtMedRange(stats.completeTokens, (v) => Math.round(v).toLocaleString())} [${stats.completeTokens.length}/${stats.n}]`
    : `n/a [0/${stats.n}]`
  const durStr = fmtMedRange(stats.durations, (v) => `${v.toFixed(1)}s`)
  const cpr = stats.costPerResolved !== null ? stats.costPerResolved.toLocaleString() : 'n/a'
  return `| ${label} | ${stats.n} | ${resolved} | ${pct(stats.nonEmpty, stats.n)} | ${fin} | ${pct(stats.timeouts, stats.n)} | ${durStr} | ${tokStr} | ${cpr} |`
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const lines = [
    `# SWE-bench Verified 实测汇总 (ADR-008)`,
    ``,
    `Generated: ${new Date().toISOString()}`,
    `Results dir: \`${args.resultsDir}\``,
    ``,
    `| 组别 / 分层 | 样本数 | 官方 Resolved | 非空 Patch | Finalized | 超时 | 墙钟中位数 (min–max) | 总 Token 中位数 (min–max) [覆盖] | Cost / Resolved |`,
    `| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`,
  ]

  for (const arm of ['s', 'c', 'p']) {
    const runs = await loadArmRuns(args.resultsDir, arm)
    if (runs.length === 0) continue
    const judgeSet = await loadJudgeSet(args.judges[arm])
    const overall = computeStats(runs, judgeSet)
    lines.push(renderArmRow(`Arm ${arm.toUpperCase()} (总计)`, overall))
    for (const tier of [1, 2]) {
      const sub = runs.filter((r) => r.tier === tier)
      if (sub.length > 0) {
        lines.push(renderArmRow(`Arm ${arm.toUpperCase()} · Tier ${tier}`, computeStats(sub, judgeSet)))
      }
    }
  }

  lines.push(``)
  lines.push(`Notes:`)
  lines.push(`- 严格遵守 ADR-008：仅来自磁盘真实运行记录与官方裁判 report.json，不混用结构性 bench 数据，缺失值标 \`n/a\`。`)
  lines.push(`- Token 仅统计 \`usageCoverageComplete === true\` 的完整运行，括号内 \`[k/n]\` 为完整覆盖样本数。`)

  const md = lines.join('\n') + '\n'
  if (args.out) {
    await fs.writeFile(args.out, md, 'utf8')
    console.log(`Wrote summary to ${args.out}`)
  }
  console.log('\n' + md)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
