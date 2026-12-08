#!/usr/bin/env node

/**
 * Scan codebase and generate or refresh the local devkit structural manifest.
 *
 * Usage:
 *   node bin/scan-devkit.mjs [cwd] [--refresh]
 */

import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { ensureDevkit } from '../lib/devkit.js'

const USAGE = 'Usage: node bin/scan-devkit.mjs [cwd] [--refresh]'
const args = process.argv.slice(2)

if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE)
  process.exit(0)
}

let refresh = false
let targetDir = null
for (const arg of args) {
  if (arg === '--refresh') {
    refresh = true
  } else if (arg.startsWith('-')) {
    console.error(`[devkit] Unknown option: ${arg}\n${USAGE}`)
    process.exit(1)
  } else if (targetDir === null) {
    targetDir = arg
  }
}

const cwd = resolve(targetDir ?? process.cwd())

try {
  let info
  try {
    info = await stat(cwd)
  } catch {
    throw new Error(`Target directory does not exist: ${cwd}`)
  }
  if (!info.isDirectory()) {
    throw new Error(`Target path is not a directory: ${cwd}`)
  }

  console.log(`[devkit] Scanning codebase at: ${cwd}`)
  const { devkitPath, manifest } = await ensureDevkit(cwd, { refresh })
  console.log(`[devkit] Manifest written to: ${devkitPath}/manifest.json`)
  console.log(`[devkit] Project: ${manifest.project} (${manifest.runtime.type}/${manifest.runtime.module})`)
  console.log(`[devkit] Modules discovered: ${Object.keys(manifest.modules).length}`)
  for (const [name, mod] of Object.entries(manifest.modules)) {
    console.log(`  - ${name}: entry="${mod.entry ?? '(none)'}", exports=${mod.exports.length}, tests=${mod.tests.length}`)
  }
} catch (err) {
  console.error(`[devkit] Scan failed: ${err.message}`)
  process.exit(1)
}
