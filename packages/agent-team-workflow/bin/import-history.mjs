#!/usr/bin/env node
/**
 * Import measured runs into the cross-run history (docs/44 B3, ADR-037).
 *
 * Reads real `state.json` files (for example a P6 A/B arm's `.agentteam/teams`
 * copies), reduces each to the same summary line the plugin records when a run
 * ends, and appends them to `<artifacts>/history.jsonl` with `source: "import"`
 * and the given label. A run already imported under the same label is skipped,
 * so re-running is safe. Nothing is invented: a value a state file does not
 * record stays null.
 *
 * Usage:
 *   import-history --label <arm> <dir> [<dir>...] [--into <artifactsDir>] [--dry-run]
 *
 * `--into` defaults to `./.agentteam` (the workspace the board reads).
 */

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { appendRunHistory, collectStateFiles, summarizeRun } from '../lib/run-history.js'

/** @returns `{ label, into, dirs, dryRun }` or throws with the usage text. */
export function parseImportArgs(argv, cwd = process.cwd()) {
  const usage = 'usage: import-history --label <arm> <dir> [<dir>...] [--into <artifactsDir>] [--dry-run]'
  const options = { label: null, into: resolve(cwd, '.agentteam'), dirs: [], dryRun: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--label') options.label = argv[++index] ?? null
    else if (arg === '--into') {
      const value = argv[++index]
      if (!value || value.startsWith('--')) throw new Error(`--into requires a directory path\n${usage}`)
      options.into = resolve(cwd, value)
    } else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--help' || arg === '-h') throw new Error(usage)
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}\n${usage}`)
    else options.dirs.push(resolve(cwd, arg))
  }
  if (typeof options.label !== 'string' || !/^[A-Za-z0-9._-]{1,40}$/.test(options.label)) throw new Error(`--label must be 1-40 letters, digits, ".", "_" or "-"\n${usage}`)
  if (options.dirs.length === 0) throw new Error(`at least one directory with state.json files is required\n${usage}`)
  return options
}

/**
 * Import every state file under the given directories.
 * @returns `{ found, records, skipped, result }`; `result` is null on a dry run.
 */
export async function importHistory({ label, into, dirs, dryRun = false }) {
  const records = []
  const skipped = []
  let found = 0
  for (const dir of dirs) {
    for (const file of await collectStateFiles(dir)) {
      found += 1
      try {
        const summary = summarizeRun(JSON.parse(await readFile(file, 'utf8')), { source: 'import', label })
        if (summary === null) skipped.push({ file, error: 'no runId or createdAt' })
        else records.push(summary)
      } catch (error) {
        skipped.push({ file, error: error?.message ?? String(error) })
      }
    }
  }
  records.sort((left, right) => left.startedAt.localeCompare(right.startedAt))
  const result = dryRun || records.length === 0 ? null : await appendRunHistory(into, records)
  return { found, records, skipped, result }
}

async function main(argv) {
  const options = parseImportArgs(argv)
  const { found, records, skipped, result } = await importHistory(options)
  for (const entry of skipped) console.error(`skipped ${entry.file}: ${entry.error}`)
  for (const record of records) console.log(`${record.outcome.padEnd(10)} ${record.runId}  ${Math.round(record.wallMs / 1000)}s  tokens=${record.tokens.total ?? 'n/a'}`)
  if (options.dryRun) console.log(`dry run: ${records.length} of ${found} state file(s) would be imported as "${options.label}"`)
  else if (result === null) console.log(`nothing to import (${found} state file(s) found)`)
  else console.log(`imported ${result.appended} run(s) as "${options.label}" into ${result.path}${result.duplicates > 0 ? ` (${result.duplicates} already present)` : ''}${result.rotated ? ' (rotated)' : ''}`)
}

const invokedDirectly = process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (invokedDirectly) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error?.message ?? String(error))
    process.exitCode = 1
  })
}
