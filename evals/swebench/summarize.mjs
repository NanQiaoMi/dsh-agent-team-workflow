#!/usr/bin/env node

/**
 * Summarize SWE-bench Verified live runs and (optionally) official judge reports
 * following ADR-008 evidence discipline (median + min-max, complete token coverage only).
 */

import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

export const SUMMARY_ARMS = Object.freeze(['s', 'c', 'c2', 'p'])

const ARM_DISPLAY_LABELS = Object.freeze({
  s: 'Arm S',
  c: 'Arm C',
  c2: 'Arm C+',
  p: 'Arm P',
})

export function armDisplayLabel(arm) {
  return ARM_DISPLAY_LABELS[arm] ?? `Arm ${String(arm).toUpperCase()}`
}

const USAGE_TEXT = `Usage: node evals/swebench/summarize.mjs [options]
  --results-dir <path>   Results directory (default: evals/swebench/results/latest)
  --judge-s <path>       Official judge JSON for Arm S
  --judge-c <path>       Official judge JSON for Arm C
  --judge-c2 <path>      Official judge JSON for Arm C+ (alias: --judge-c-plus)
  --judge-p <path>       Official judge JSON for Arm P
  --out <path>           Write Markdown summary to this file`

export function parseArgs(argv) {
  const args = {
    resultsDir: path.join(__dirname, 'results/latest'),
    judges: {},
    out: null,
    help: false,
  }
  const takeValue = (idx, flag) => {
    if (idx + 1 >= argv.length || argv[idx + 1].startsWith('-')) {
      throw new Error(`Missing value for ${flag}`)
    }
    return argv[idx + 1]
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--results-dir') { args.resultsDir = path.resolve(takeValue(i, a)); i += 1 }
    else if (a === '--judge-s') { args.judges.s = path.resolve(takeValue(i, a)); i += 1 }
    else if (a === '--judge-c') { args.judges.c = path.resolve(takeValue(i, a)); i += 1 }
    else if (a === '--judge-c2' || a === '--judge-c-plus') { args.judges.c2 = path.resolve(takeValue(i, a)); i += 1 }
    else if (a === '--judge-p') { args.judges.p = path.resolve(takeValue(i, a)); i += 1 }
    else if (a === '--out') { args.out = path.resolve(takeValue(i, a)); i += 1 }
    else if (a === '--help' || a === '-h') { args.help = true }
    else {
      throw new Error(`Unknown argument: ${a}`)
    }
  }
  return args
}

export function median(nums) {
  if (!nums.length) return null
  const s = [...nums].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

export function fmtMedRange(nums, fmt = (v) => String(Math.round(v))) {
  if (!nums.length) return 'n/a'
  const m = median(nums)
  const lo = Math.min(...nums)
  const hi = Math.max(...nums)
  return `${fmt(m)} (${fmt(lo)}–${fmt(hi)})`
}

export function parseJudgeReport(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('Invalid judge report: expected a JSON object')
  }
  const resolvedRaw = Array.isArray(data.resolved_ids)
    ? data.resolved_ids
    : Array.isArray(data.resolved)
      ? data.resolved
      : []
  const resolvedIds = new Set(resolvedRaw)
  const errorIds = new Set(Array.isArray(data.error_ids) ? data.error_ids : [])

  const hasExplicitGradedFields =
    Array.isArray(data.unresolved_ids) ||
    Array.isArray(data.unresolved) ||
    Array.isArray(data.completed_ids) ||
    Array.isArray(data.empty_patch_ids) ||
    Array.isArray(data.details)

  let gradedIds = null
  if (hasExplicitGradedFields) {
    gradedIds = new Set(resolvedIds)
    const addAll = (arr) => {
      if (!Array.isArray(arr)) return
      for (const id of arr) {
        if (typeof id === 'string' && !errorIds.has(id)) gradedIds.add(id)
      }
    }
    addAll(data.unresolved_ids)
    addAll(data.unresolved)
    addAll(data.completed_ids)
    addAll(data.empty_patch_ids)
    if (Array.isArray(data.details)) {
      for (const d of data.details) {
        if (
          d &&
          typeof d.instance_id === 'string' &&
          d.status !== 'error' &&
          d.status !== 'missing_instance' &&
          !errorIds.has(d.instance_id)
        ) {
          gradedIds.add(d.instance_id)
        }
      }
    }
  }

  const declaredGradedCount =
    typeof data.completed_instances === 'number'
      ? data.completed_instances
      : typeof data.total_submitted === 'number'
        ? data.total_submitted
        : null

  return {
    resolvedIds,
    gradedIds,
    errorIds,
    declaredGradedCount,
  }
}

export async function loadJudgeReport(judgePath) {
  if (!judgePath) return null
  if (!fsSync.existsSync(judgePath)) {
    throw new Error(`Judge report file not found: ${judgePath}`)
  }
  const data = JSON.parse(await fs.readFile(judgePath, 'utf8'))
  return parseJudgeReport(data)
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

export function computeStats(runs, judgeReport) {
  const n = runs.length
  if (n === 0) return null
  const nonEmpty = runs.filter((r) => r.patchEmpty === false).length
  const timeouts = runs.filter((r) => r.timedOut === true).length
  const finalized = runs.filter((r) => r.phase === 'finalized').length
  const isTeam = runs.some((r) => r.arm === 'c' || r.arm === 'c2' || r.arm === 'p')
  const durations = runs.map((r) => r.durationSec).filter((v) => typeof v === 'number')
  const completeTokens = runs
    .filter((r) => r.usageCoverageComplete === true && typeof r.totalTokens === 'number')
    .map((r) => r.totalTokens)

  let resolvedCount = null
  let gradedCount = null
  let judgePartial = false

  if (judgeReport) {
    if (judgeReport.gradedIds instanceof Set) {
      const gradedRuns = runs.filter((r) => judgeReport.gradedIds.has(r.instance_id))
      gradedCount = gradedRuns.length
      resolvedCount = gradedRuns.filter((r) => judgeReport.resolvedIds.has(r.instance_id)).length
      judgePartial = gradedCount !== n
    } else {
      resolvedCount = runs.filter((r) => judgeReport.resolvedIds.has(r.instance_id)).length
      if (typeof judgeReport.declaredGradedCount === 'number' && judgeReport.declaredGradedCount < n) {
        gradedCount = Math.max(resolvedCount, judgeReport.declaredGradedCount)
        judgePartial = true
      } else {
        gradedCount = n
        judgePartial = false
      }
    }
  }

  const totalTokensSum = completeTokens.length === n ? completeTokens.reduce((a, b) => a + b, 0) : null
  const costPerResolved =
    !judgePartial && resolvedCount && resolvedCount > 0 && totalTokensSum !== null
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
    gradedCount,
    judgePartial,
    costPerResolved,
  }
}

export function renderArmRow(label, stats) {
  if (!stats) return null
  const pct = (a, b) => `${a}/${b} (${((a / b) * 100).toFixed(1)}%)`
  let resolved = '待官方裁判'
  if (stats.resolvedCount !== null) {
    if (stats.gradedCount === 0) {
      resolved = `0/0 [partial: 0/${stats.n} graded]`
    } else if (stats.judgePartial) {
      resolved = `${pct(stats.resolvedCount, stats.gradedCount)} [partial: ${stats.gradedCount}/${stats.n} graded]`
    } else {
      resolved = pct(stats.resolvedCount, stats.gradedCount)
    }
  }
  const fin = stats.finalized === null ? 'n/a' : pct(stats.finalized, stats.n)
  const tokStr = stats.completeTokens.length
    ? `${fmtMedRange(stats.completeTokens, (v) => Math.round(v).toLocaleString('en-US'))} [${stats.completeTokens.length}/${stats.n}]`
    : `n/a [0/${stats.n}]`
  const durStr = fmtMedRange(stats.durations, (v) => `${v.toFixed(1)}s`)
  const cpr = stats.costPerResolved !== null ? stats.costPerResolved.toLocaleString('en-US') : 'n/a'
  return `| ${label} | ${stats.n} | ${resolved} | ${pct(stats.nonEmpty, stats.n)} | ${fin} | ${pct(stats.timeouts, stats.n)} | ${durStr} | ${tokStr} | ${cpr} |`
}

export async function buildSummaryMarkdown(args) {
  const lines = [
    `# SWE-bench Verified 实测汇总 (ADR-008)`,
    ``,
    `Generated: ${new Date().toISOString()}`,
    `Results dir: \`${args.resultsDir}\``,
    ``,
    `| 组别 / 分层 | 样本数 | 官方 Resolved | 非空 Patch | Finalized | 超时 | 墙钟中位数 (min–max) | 总 Token 中位数 (min–max) [覆盖] | Cost / Resolved |`,
    `| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`,
  ]

  let anyPartialJudge = false

  for (const arm of SUMMARY_ARMS) {
    const runs = await loadArmRuns(args.resultsDir, arm)
    if (runs.length === 0) continue
    const judgeReport = await loadJudgeReport(args.judges?.[arm])
    const overall = computeStats(runs, judgeReport)
    if (overall.judgePartial) anyPartialJudge = true
    const displayLabel = armDisplayLabel(arm)
    lines.push(renderArmRow(`${displayLabel} (总计)`, overall))
    for (const tier of [1, 2]) {
      const sub = runs.filter((r) => r.tier === tier)
      if (sub.length > 0) {
        const subStats = computeStats(sub, judgeReport)
        if (subStats.judgePartial) anyPartialJudge = true
        lines.push(renderArmRow(`${displayLabel} · Tier ${tier}`, subStats))
      }
    }
  }

  lines.push(``)
  lines.push(`Notes:`)
  lines.push(`- 严格遵守 ADR-008：仅来自磁盘真实运行记录与官方裁判 report.json，不混用结构性 bench 数据，缺失值标 \`n/a\`。`)
  lines.push(`- Token 仅统计 \`usageCoverageComplete === true\` 的完整运行，括号内 \`[k/n]\` 为完整覆盖样本数。`)
  if (anyPartialJudge) {
    lines.push(`- 警告：部分组别存在未全量裁判样本（标有 \`[partial: g/n graded]\`），Resolved 比率以已裁判样本数 \`g\` 为分母，且 Cost / Resolved 置为 \`n/a\`。`)
  }

  return lines.join('\n') + '\n'
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(USAGE_TEXT)
    return
  }

  const md = await buildSummaryMarkdown(args)
  if (args.out) {
    await fs.writeFile(args.out, md, 'utf8')
    console.log(`Wrote summary to ${args.out}`)
  }
  console.log('\n' + md)
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
