#!/usr/bin/env node

/**
 * Agent Team DevKit CLI
 *
 * Local zero-grep architecture inspection, contract management, and mock stub generation.
 *
 * Commands:
 *   agent-team-dev scan [dir] [--refresh]
 *   agent-team-dev inspect [module]
 *   agent-team-dev contracts
 *   agent-team-dev contract <contractId>
 *   agent-team-dev stub <contractId> [--format esm|dts|json] [--write <file>]
 *   agent-team-dev validate <contractId> (--exports <sym1,sym2> | --entry <file>)
 */

import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  ensureDevkit,
  generateContractStub,
  listContracts,
  lookupStructure,
  readContract,
  scaffoldContract,
  validateItemHandoff,
} from '../lib/devkit.js'

function printHelp() {
  console.log(`
Agent Team DevKit CLI - Zero-Grep Codebase Architecture & Contract Registry

Usage:
  agent-team-dev <command> [options]

Commands:
  scan [dir] [--refresh]                               Scan codebase & update manifest.json
  inspect [module]                                     Inspect project structure or a specific module
  contracts                                            List all registered interface contracts
  contract <contract-id>                               View full contract specification
  scaffold <module|file> [--id <id>]                   Auto-scaffold contract from module or file
  stub <contract-id> [--format <fmt>] [--write <path>] Generate mock/dts stub (esm|dts|json)
  validate <contract-id> [--entry <file>] [--exports <a,b>] Validate exports against a contract

Options:
  --cwd <path>      Specify working directory (default: current directory)
  --format <fmt>    Stub format: esm (default), dts, or json
  --write <path>    Write generated stub to file path
  --refresh         Force fresh codebase scan
  --json            Output raw JSON response
  --help, -h        Show this help message
`)
}

// Parse args
const argv = process.argv.slice(2)
if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
  printHelp()
  process.exit(0)
}

const command = argv[0].toLowerCase()

const VALUE_FLAGS = new Set(['--cwd', '--format', '--write', '--id', '--title', '--entry', '--exports'])
const BOOL_FLAGS = new Set(['--json', '--refresh', '--help', '-h'])
const flagValues = new Map()
const positionals = []

for (let i = 1; i < argv.length; i += 1) {
  const arg = argv[i]
  if (VALUE_FLAGS.has(arg)) {
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('-')) {
      console.error(`Error: missing value for ${arg}`)
      process.exit(1)
    }
    flagValues.set(arg, next)
    i += 1
  } else if (BOOL_FLAGS.has(arg)) {
    flagValues.set(arg, true)
  } else if (arg.startsWith('-')) {
    console.error(`Error: unknown option "${arg}"`)
    process.exit(1)
  } else {
    positionals.push(arg)
  }
}

function getFlag(flag) {
  const val = flagValues.get(flag)
  return typeof val === 'string' ? val : null
}
const isJson = flagValues.get('--json') === true
const isRefresh = flagValues.get('--refresh') === true
const cwd = resolve(getFlag('--cwd') ?? process.cwd())

async function run() {
  switch (command) {
    case 'scan': {
      const targetDir = positionals[0] ?? cwd
      const resolvedDir = resolve(targetDir)
      let info
      try {
        info = await stat(resolvedDir)
      } catch {
        throw new Error(`Target directory does not exist: ${resolvedDir}`)
      }
      if (!info.isDirectory()) {
        throw new Error(`Target path is not a directory: ${resolvedDir}`)
      }
      if (!isJson) console.log(`[devkit] Scanning codebase at: ${resolvedDir}`)
      const res = await ensureDevkit(resolvedDir, { refresh: isRefresh })
      if (isJson) {
        console.log(JSON.stringify(res.manifest, null, 2))
      } else {
        console.log(`[devkit] Manifest written to: ${res.devkitPath}/manifest.json`)
        console.log(`[devkit] Project: ${res.manifest.project} (${res.manifest.runtime.type}/${res.manifest.runtime.module})`)
        console.log(`[devkit] Discovered ${Object.keys(res.manifest.modules).length} modules:`)
        for (const [name, mod] of Object.entries(res.manifest.modules)) {
          console.log(`  - ${name.padEnd(16)} entry: ${mod.entry ?? '(none)'}`)
        }
      }
      break
    }
    case 'inspect': {
      const modName = positionals[0]
      if (modName) {
        const res = await lookupStructure(cwd, { action: 'module', module: modName })
        if (isJson) {
          console.log(JSON.stringify(res, null, 2))
        } else if (!res.found) {
          console.log(`[devkit] Module "${modName}" not found in manifest. Run 'scan' first.`)
        } else {
          const details = res.details || {}
          console.log(`Module: ${res.module}`)
          console.log(`  Path:         ${details.path}`)
          console.log(`  Entry:        ${details.entry ?? '(none)'}`)
          console.log(`  Exports (${(details.exports || []).length}):  ${(details.exports || []).join(', ') || '(none)'}`)
          console.log(`  Tests (${(details.tests || []).length}):    ${(details.tests || []).join(', ') || '(none)'}`)
          console.log(`  Dependencies: ${(details.dependencies || []).join(', ') || '(none)'}`)
        }
      } else {
        const res = await lookupStructure(cwd, { action: 'modules' })
        if (isJson) {
          console.log(JSON.stringify(res, null, 2))
        } else {
          const modEntries = Object.entries(res.modules ?? {})
          const modCount = res.count ?? res.module_count ?? modEntries.length
          console.log(`Project: ${res.project} (${res.runtime.type}/${res.runtime.module})`)
          console.log(`Modules (${modCount}):`)
          for (const [name, mod] of modEntries) {
            console.log(`  - ${name.padEnd(16)} ${mod.entry ?? mod.path}`)
          }
        }
      }
      break
    }
    case 'contracts': {
      const contracts = await listContracts(cwd)
      if (isJson) {
        console.log(JSON.stringify(contracts, null, 2))
      } else if (contracts.length === 0) {
        console.log('[devkit] No interface contracts found in .agentteam/devkit/contracts/')
      } else {
        console.log(`Registered Interface Contracts (${contracts.length}):`)
        for (const c of contracts) {
          console.log(`  - ${c.id.padEnd(24)} "${c.title}" (v${c.version}) -> [${c.methods.join(', ')}]`)
        }
      }
      break
    }
    case 'contract': {
      const contractId = positionals[0]
      if (!contractId) {
        console.error('Error: missing contract id. Usage: agent-team-dev contract <contractId>')
        process.exit(1)
      }
      const contract = await readContract(cwd, contractId)
      if (!contract) {
        console.error(`Error: contract "${contractId}" not found.`)
        process.exit(1)
      }
      if (isJson) {
        console.log(JSON.stringify(contract, null, 2))
      } else {
        console.log(`Contract: ${contract.$id ?? contract.id} - ${contract.title} (v${contract.version})`)
        console.log('Methods:')
        for (const [name, def] of Object.entries(contract.methods || {})) {
          console.log(`  - ${name}: ${def.description ?? '(no description)'}`)
        }
        if (contract.mock) {
          console.log(`Mocks available: ${Object.keys(contract.mock).join(', ')}`)
        }
      }
      break
    }
    case 'scaffold': {
      const target = positionals[0]
      if (!target) {
        console.error('Error: missing module or file path. Usage: agent-team-dev scaffold <module|file> [--id <id>]')
        process.exit(1)
      }
      const isFile = target.endsWith('.js') || target.endsWith('.mjs') || target.endsWith('.ts')
      const contractId = getFlag('--id')
      const title = getFlag('--title')
      const res = await scaffoldContract(cwd, {
        entry: isFile ? target : undefined,
        module: !isFile ? target : undefined,
        contractId,
        title,
      })
      if (isJson) {
        console.log(JSON.stringify(res, null, 2))
      } else {
        console.log(`[devkit] Scaffolded contract "${res.contractId}" with ${res.methodCount} methods:`)
        for (const m of res.methods) {
          console.log(`  - ${m}`)
        }
        console.log(`[devkit] Saved to: ${res.path}`)
      }
      break
    }
    case 'stub': {
      const contractId = positionals[0]
      if (!contractId) {
        console.error('Error: missing contract id. Usage: agent-team-dev stub <contractId> [--format esm|dts|json] [--write <path>]')
        process.exit(1)
      }
      const contract = await readContract(cwd, contractId)
      if (!contract) {
        console.error(`Error: contract "${contractId}" not found.`)
        process.exit(1)
      }
      const format = getFlag('--format') ?? 'esm'
      const writeTo = getFlag('--write')
      const res = await generateContractStub(cwd, contract, { format, writeTo })
      if (res.written) {
        console.log(`[devkit] Generated ${format.toUpperCase()} stub written to: ${res.path}`)
      } else {
        console.log(res.code)
      }
      break
    }
    case 'validate': {
      const contractId = positionals[0]
      if (!contractId) {
        console.error('Error: missing contract id. Usage: agent-team-dev validate <contractId> [--entry <file>] [--exports <a,b>]')
        process.exit(1)
      }
      const entry = getFlag('--entry')
      const exportsStr = getFlag('--exports')
      const exports = exportsStr ? exportsStr.split(',').map((s) => s.trim()).filter(Boolean) : []
      const res = await validateItemHandoff(cwd, {
        contract_id: contractId,
        entry,
        exports,
      })
      if (isJson) {
        console.log(JSON.stringify(res, null, 2))
      } else if (res.ok) {
        console.log(`[devkit] Contract "${contractId}" is SATISFIED!`)
        console.log(`  Methods declared: ${res.declaredMethods.join(', ')}`)
        console.log(`  Actual exports:   ${res.actualExports.join(', ')}`)
      } else {
        console.error(`[devkit] Contract "${contractId}" FAILED validation!`)
        if (res.error) console.error(`  Error: ${res.error}`)
        if (res.missing?.length > 0) console.error(`  Missing required methods: ${res.missing.join(', ')}`)
        process.exit(1)
      }
      break
    }
    default: {
      console.error(`Unknown command: "${command}"`)
      printHelp()
      process.exit(1)
    }
  }
}

run().catch((err) => {
  console.error(`[devkit] Error: ${err.message}`)
  process.exit(1)
})
