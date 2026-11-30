#!/usr/bin/env node
/**
 * DSH Host capability probe (docs/02, v2.6 PR-4).
 *
 * Probes the *installed* DSH package, not a double:
 *   Probe-1  isConcurrencySafe is accepted and applied fail-closed.
 *   Probe-2  presentCall / presentResult return the documented view unions.
 *   Probe-3  deferLoading is accepted and survives schema projection.
 *
 * The probe never launches a Desktop session; Probe-2 therefore validates the
 * host-side contract only. Record the output in docs/evidence/dsh-capability-probes.md.
 *
 * Usage:
 *   node scripts/dsh-capability-probe.mjs
 *   DSH_TOOLS_PATH=/path/to/dsh-tools/lib/index.js node scripts/dsh-capability-probe.mjs
 */

import { access } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const CANDIDATES = [
  process.env.DSH_TOOLS_PATH,
  '/Applications/DSH NEXT.app/Contents/Resources/app/node_modules/@deepseek-ai/dsh-tools/lib/index.js',
  '/Applications/DSH Desktop.app/Contents/Resources/app/node_modules/@deepseek-ai/dsh-tools/lib/index.js',
].filter((value) => typeof value === 'string' && value.length > 0)

async function firstExisting(paths) {
  for (const path of paths) {
    try {
      await access(path)
      return path
    } catch {
      /* try the next candidate */
    }
  }
  return null
}

const target = await firstExisting(CANDIDATES)
if (target === null) {
  console.error('probe: no DSH tools module found; set DSH_TOOLS_PATH')
  process.exit(2)
}
const host = await import(pathToFileURL(target).href)
console.log(`probe: host module ${target}`)

const parameters = {
  action: { type: 'string', enum: ['list', 'read', 'write'], required: true },
  item_id: { type: 'string' },
}
const outputSchema = { type: 'boolean' }

const definitions = {
  name: 'probe_tool',
  description: 'Capability probe tool.',
  parameters,
  output: { schema: outputSchema, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
  async execute() {
    return true
  },
  isConcurrencySafe: (args) => args?.action === 'list' || args?.action === 'read',
  presentCall: (args) => ({ card: 'generic', title: `probe ${String(args?.action ?? '?')}`, kind: 'read' }),
  presentResult: () => ({ card: 'generic', title: 'probe done' }),
}

const tool = host.defineTool(definitions)
console.log(`probe: parameters schema ${JSON.stringify(tool.parameters)}`)

const probe1 = {
  validList: tool.isConcurrencySafe({ action: 'list' }),
  validRead: tool.isConcurrencySafe({ action: 'read' }),
  write: tool.isConcurrencySafe({ action: 'write' }),
  invalidArgs: tool.isConcurrencySafe({ action: 'nope' }),
  accepted: typeof tool.isConcurrencySafe === 'function',
}
console.log(`probe-1 isConcurrencySafe: ${JSON.stringify(probe1)}`)

const callView = tool.presentCall({ action: 'list' })
const resultView = tool.presentResult({ action: 'list' }, { content: [], isError: false })
const obsoleteCall = tool.presentCall({ action: 'deleted' })
const probe2 = {
  call: callView,
  result: resultView,
  callCardIsGeneric: callView?.card === 'generic',
  resultCardIsGeneric: resultView?.card === 'generic',
  obsoleteArgsFallBackToUndefined: obsoleteCall === undefined,
}
console.log(`probe-2 presentation: ${JSON.stringify(probe2)}`)

const deferTool = host.defineTool({ ...definitions, name: 'probe_defer', deferLoading: true })
const projected = typeof host.projectToolSchema === 'function' ? host.projectToolSchema(deferTool, true) : null
const probe3 = {
  accepted: deferTool.deferLoading === true,
  projected: projected === null ? null : projected.deferLoading === true,
  schemaOmitsDeferredFlag: projected === null ? null : projected.deferLoading === true,
}
console.log(`probe-3 deferLoading: ${JSON.stringify(probe3)}`)

const ok = probe1.accepted === true
  && probe1.validList === true
  && probe1.validRead === true
  && probe1.write === false
  && probe1.invalidArgs === false
  && probe2.callCardIsGeneric === true
  && probe2.resultCardIsGeneric === true
  && probe2.obsoleteArgsFallBackToUndefined === true
  && probe3.accepted === true
  && probe3.projected === true
console.log(`probe: ${ok ? 'PASS' : 'FAIL'}`)
process.exitCode = ok ? 0 : 1
