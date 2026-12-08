#!/usr/bin/env node

/**
 * Fetch princeton-nlp/SWE-bench_Verified (500 rows) from HuggingFace Datasets Server
 * and deterministically build a 15-task stratified subset (10 Tier-1 multi-file
 * hard/medium + 5 Tier-2 single-file quick fixes) without storing gold patches or
 * test_patch in the output file.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const OUT_PATH = path.join(__dirname, 'subset-v1.json')
const DATASET = 'princeton-nlp/SWE-bench_Verified'
const SPLIT = 'test'

function countPatchFiles(patch) {
  if (typeof patch !== 'string' || !patch.trim()) return 0
  const matches = patch.match(/^diff --git /gm)
  return matches ? matches.length : 0
}

async function fetchAllRows() {
  const rows = []
  for (let offset = 0; offset < 500; offset += 100) {
    const url = `https://datasets-server.huggingface.co/rows?dataset=${encodeURIComponent(DATASET)}&config=default&split=${SPLIT}&offset=${offset}&length=100`
    const res = await fetch(url)
    if (!res.ok) {
      throw new Error(`HuggingFace API ${res.status} at offset ${offset}: ${await res.text()}`)
    }
    const data = await res.json()
    if (!Array.isArray(data.rows) || data.rows.length === 0) break
    for (const item of data.rows) {
      if (item && item.row) rows.push(item.row)
    }
  }
  return rows
}

function pickStratified(candidates, targetCount, { preferFastRepos = false, maxPerRepo = 2 } = {}) {
  const fastRepoRank = new Map([
    ['psf/requests', 1],
    ['pallets/flask', 2],
    ['pytest-dev/pytest', 3],
    ['mwaskom/seaborn', 4],
    ['pylint-dev/pylint', 5],
    ['pydata/xarray', 6],
    ['sphinx-doc/sphinx', 7],
    ['scikit-learn/scikit-learn', 8],
    ['matplotlib/matplotlib', 9],
    ['astropy/astropy', 10],
    ['sympy/sympy', 11],
    ['django/django', 12],
  ])

  const sorted = [...candidates].sort((a, b) => {
    if (preferFastRepos) {
      const ra = fastRepoRank.get(a.repo) ?? 99
      const rb = fastRepoRank.get(b.repo) ?? 99
      if (ra !== rb) return ra - rb
    }
    return a.instance_id.localeCompare(b.instance_id)
  })

  const picked = []
  const repoCounts = new Map()

  // Pass 1: 1 per repo for maximum diversity
  for (const row of sorted) {
    if (picked.length >= targetCount) break
    if ((repoCounts.get(row.repo) ?? 0) >= 1) continue
    picked.push(row)
    repoCounts.set(row.repo, 1)
  }

  // Pass 2: allow up to maxPerRepo if needed
  for (const row of sorted) {
    if (picked.length >= targetCount) break
    if (picked.some((p) => p.instance_id === row.instance_id)) continue
    const cnt = repoCounts.get(row.repo) ?? 0
    if (cnt >= maxPerRepo) continue
    picked.push(row)
    repoCounts.set(row.repo, cnt + 1)
  }

  return picked
}

function toTaskRecord(row, tier) {
  return {
    instance_id: row.instance_id,
    repo: row.repo,
    base_commit: row.base_commit,
    version: row.version ?? null,
    difficulty: row.difficulty,
    tier,
    modified_file_count: row._fileCount,
    problem_statement: row.problem_statement,
  }
}

async function main() {
  const rows = await fetchAllRows()
  if (rows.length < 400) {
    throw new Error(`Expected ~500 rows from SWE-bench_Verified, got ${rows.length}`)
  }

  const annotated = rows.map((r) => ({
    ...r,
    _fileCount: countPatchFiles(r.patch),
  }))

  const tier1Pool = annotated.filter(
    (r) =>
      (r.difficulty === '15 min - 1 hour' || r.difficulty === '1-4 hours') &&
      r._fileCount >= 2,
  )
  const tier2Pool = annotated.filter(
    (r) => r.difficulty === '<15 min fix' && r._fileCount === 1,
  )

  const tier2Selected = pickStratified(tier2Pool, 5, { preferFastRepos: true, maxPerRepo: 1 })
  const tier1Selected = pickStratified(tier1Pool, 10, { preferFastRepos: false, maxPerRepo: 2 })

  if (tier1Selected.length !== 10 || tier2Selected.length !== 5) {
    throw new Error(
      `Selection mismatch: tier1=${tier1Selected.length} (pool ${tier1Pool.length}), tier2=${tier2Selected.length} (pool ${tier2Pool.length})`,
    )
  }

  // Put Tier 2 first so `--tier 2 --limit 1` or `--limit 1` smoke tests run on a lightweight repo first
  const tasks = [
    ...tier2Selected.map((r) => toTaskRecord(r, 2)),
    ...tier1Selected.map((r) => toTaskRecord(r, 1)),
  ]

  const payload = {
    schemaVersion: 1,
    dataset: DATASET,
    split: SPLIT,
    generatedAt: new Date().toISOString(),
    pools: {
      totalRows: annotated.length,
      tier1Candidates: tier1Pool.length,
      tier2Candidates: tier2Pool.length,
    },
    tasks,
  }

  await fs.writeFile(OUT_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8')
  console.log(`Wrote ${tasks.length} tasks to ${OUT_PATH}`)
  console.log(`Pools: total=${annotated.length}, tier1=${tier1Pool.length}, tier2=${tier2Pool.length}`)
  for (const t of tasks) {
    console.log(
      `  T${t.tier}  ${t.instance_id.padEnd(32)} ${t.repo.padEnd(28)} files=${t.modified_file_count} diff="${t.difficulty}"`,
    )
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
