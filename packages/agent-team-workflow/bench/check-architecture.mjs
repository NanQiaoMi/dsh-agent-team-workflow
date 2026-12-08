#!/usr/bin/env node
/**
 * Architecture guardrails check for the monorepo (v2.4).
 *
 * Enforces:
 *   1. Zero external runtime `dependencies` in all three workspace packages.
 *   2. Strictly acyclic relative ESM import graphs inside `packages/agent-team-workflow/lib/`
 *      and `packages/dsh-git-graph/lib/`.
 *   3. Line-count budgets for thin barrel facades (`<= 120` lines) and domain modules (`<= 750` lines)
 *      across both `packages/agent-team-workflow/lib/` and `packages/dsh-git-graph/lib/`.
 *   4. Webview bundle sizes (`client.js`), reported as info only (docs/45 H4).
 *   5. Sibling package library module sizes (`packages/dsh-git-graph/lib/`), reported as info lines.
 *
 * Usage: node bench/check-architecture.mjs [--check]
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CHECK = process.argv.includes('--check')
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(PKG_ROOT, '..', '..')
const LIB_ROOT = path.join(PKG_ROOT, 'lib')
const GIT_GRAPH_LIB_ROOT = path.join(REPO_ROOT, 'packages/dsh-git-graph/lib')

const PACKAGE_JSONS = [
  'packages/agent-team-workflow/package.json',
  'packages/dsh-git-graph/package.json',
  'packages/tool-guard-kit/package.json',
]

const BARREL_FACADES = new Set([
  'lib/tools.js',
  'lib/workflow.js',
  'lib/dashboard.js',
  'lib/git.js',
  'lib/config.js',
  'lib/protocol.js',
  'lib/devkit.js',
])
const CROSS_PKG_BARRELS = new Set(['packages/dsh-git-graph/lib/git-engine.js'])

const BARREL_BUDGET = 120
// v2.6 PR-9A: every domain module is <= 750 lines, with no per-file exemptions.
const DEFAULT_MODULE_BUDGET = 750
const MODULE_BUDGET_OVERRIDES = {}
// Webview bundles run in the host sandbox as single files; tracked, not gated yet.
const CLIENT_BUNDLES = ['packages/agent-team-workflow/client.js', 'packages/dsh-git-graph/client.js']
// Sibling package library directories tracked as info-only line counts (docs/47 H3).
const INFO_MODULE_DIRS = ['packages/dsh-git-graph/lib']

function listJsFiles(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listJsFiles(full))
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full)
    }
  }
  return out.sort()
}

function toPosixRel(fromRoot, targetPath) {
  return path.relative(fromRoot, targetPath).split(path.sep).join('/')
}

function extractRelativeImports(source, filePath, knownFiles) {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const imports = []
  const staticRe = /^(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/gm
  let match
  while ((match = staticRe.exec(stripped)) !== null) {
    const spec = match[1]
    const resolved = path.resolve(path.dirname(filePath), spec)
    const candidates = [resolved, `${resolved}.js`, path.join(resolved, 'index.js')]
    const target = candidates.find((candidate) => knownFiles.has(candidate))
    if (target) imports.push(target)
  }
  return [...new Set(imports)].sort()
}

function findImportCycles(files, relRoot = PKG_ROOT) {
  const knownFiles = new Set(files)
  const graph = new Map()
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    graph.set(file, extractRelativeImports(source, file, knownFiles))
  }

  const color = new Map() // 0/undefined = unvisited, 1 = visiting, 2 = visited
  const stack = []
  const cycles = []

  function dfs(node) {
    color.set(node, 1)
    stack.push(node)
    for (const next of graph.get(node) ?? []) {
      const state = color.get(next) ?? 0
      if (state === 1) {
        const startIdx = stack.indexOf(next)
        cycles.push(stack.slice(startIdx).concat(next).map((p) => toPosixRel(relRoot, p)))
      } else if (state === 0) {
        dfs(next)
      }
    }
    stack.pop()
    color.set(node, 2)
  }

  for (const file of files) {
    if ((color.get(file) ?? 0) === 0) dfs(file)
  }
  return { graph, cycles }
}

function countLines(source) {
  if (source.length === 0) return 0
  return source.split('\n').length - (source.endsWith('\n') ? 1 : 0)
}

let failed = false

// 1. Zero external runtime dependencies
for (const relPkg of PACKAGE_JSONS) {
  const pkgPath = path.join(REPO_ROOT, relPkg)
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  const depKeys = Object.keys(pkg.dependencies ?? {})
  const ok = depKeys.length === 0
  if (!ok) failed = true
  console.log(`${ok ? 'ok  ' : 'FAIL'} deps:${relPkg.padEnd(44)} ${depKeys.length} external deps`)
}

// 2. Acyclic ESM import graphs under lib/ and packages/dsh-git-graph/lib/
const libFiles = listJsFiles(LIB_ROOT)
const { graph, cycles } = findImportCycles(libFiles, PKG_ROOT)
const edgeCount = [...graph.values()].reduce((sum, list) => sum + list.length, 0)
const acyclicOk = cycles.length === 0
if (!acyclicOk) failed = true
console.log(`${acyclicOk ? 'ok  ' : 'FAIL'} graph:lib/**/*.js${' '.repeat(35)} ${libFiles.length} modules, ${edgeCount} edges, ${cycles.length} cycles`)
for (const cycle of cycles) {
  console.error(`  cycle: ${cycle.join(' -> ')}`)
}

const gitGraphFiles = fs.existsSync(GIT_GRAPH_LIB_ROOT) ? listJsFiles(GIT_GRAPH_LIB_ROOT) : []
const { graph: gitGraphDag, cycles: gitGraphCycles } = findImportCycles(gitGraphFiles, REPO_ROOT)
const gitGraphEdgeCount = [...gitGraphDag.values()].reduce((sum, list) => sum + list.length, 0)
const gitGraphAcyclicOk = gitGraphCycles.length === 0
if (!gitGraphAcyclicOk) failed = true
console.log(`${gitGraphAcyclicOk ? 'ok  ' : 'FAIL'} ${'graph:dsh-git-graph/lib/**/*.js'.padEnd(52)} ${gitGraphFiles.length} modules, ${gitGraphEdgeCount} edges, ${gitGraphCycles.length} cycles`)
for (const cycle of gitGraphCycles) {
  console.error(`  cycle: ${cycle.join(' -> ')}`)
}

// 3. Barrel facade & module line-count budgets
for (const file of libFiles) {
  const rel = toPosixRel(PKG_ROOT, file)
  const lines = countLines(fs.readFileSync(file, 'utf8'))
  const budget = BARREL_FACADES.has(rel)
    ? BARREL_BUDGET
    : (MODULE_BUDGET_OVERRIDES[rel] ?? DEFAULT_MODULE_BUDGET)
  const ok = lines <= budget
  if (!ok) failed = true
  const tag = BARREL_FACADES.has(rel) ? 'barrel' : 'module'
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${tag}:${rel.padEnd(42)} ${String(lines).padStart(5)} lines  (budget ${budget})`)
}
for (const file of gitGraphFiles) {
  const rel = toPosixRel(REPO_ROOT, file)
  const lines = countLines(fs.readFileSync(file, 'utf8'))
  const isBarrel = CROSS_PKG_BARRELS.has(rel)
  const budget = isBarrel ? BARREL_BUDGET : DEFAULT_MODULE_BUDGET
  const ok = lines <= budget
  if (!ok) failed = true
  const tag = isBarrel ? 'barrel' : 'module'
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${tag}:${rel.padEnd(46)} ${String(lines).padStart(5)} lines  (budget ${budget})`)
}

// 4. Webview bundle sizes (info only: no budget until docs/45 P-b sets one)
for (const relBundle of CLIENT_BUNDLES) {
  const source = fs.readFileSync(path.join(REPO_ROOT, relBundle), 'utf8')
  console.log(`info client:${relBundle.padEnd(42)} ${String(countLines(source)).padStart(5)} lines  ${String(Buffer.byteLength(source)).padStart(7)} B`)
}

// 5. Sibling package library module sizes (info only: tracked without a hard budget, docs/47 H3)
for (const relDir of INFO_MODULE_DIRS) {
  const dirPath = path.join(REPO_ROOT, relDir)
  if (!fs.existsSync(dirPath)) continue
  for (const file of listJsFiles(dirPath)) {
    const rel = toPosixRel(REPO_ROOT, file)
    const source = fs.readFileSync(file, 'utf8')
    console.log(`info module:${rel.padEnd(42)} ${String(countLines(source)).padStart(5)} lines  ${String(Buffer.byteLength(source)).padStart(7)} B`)
  }
}

if (CHECK && failed) {
  console.error('architecture guardrails failed')
  process.exitCode = 1
}
