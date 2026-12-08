/**
 * Local Development Assistance & Standard Structure Library (devkit)
 *
 * Provides:
 * 1. Codebase structural scanning & zero-grep lookup (manifest.json)
 * 2. Standard machine-readable interface contract registry (contracts/*.json)
 * 3. Task archetype templates (templates/task-archetypes.json)
 * 4. Contract validation & cross-agent handoff utilities
 *
 * Thin barrel facade over `./devkit/` and `./contract-stubs.js` (ADR-053);
 * the public API is unchanged.
 */

export { generateContractStub, validateContract } from './contract-stubs.js'
export { devkitDir, extractExports, scanCodebase, ensureDevkit } from './devkit/scanner.js'
export { lookupStructure, readDevkitSummaryReadOnly } from './devkit/lookup.js'
export {
  listContracts,
  readContract,
  publishContract,
  scaffoldContract,
  validateItemHandoff,
} from './devkit/contracts.js'
