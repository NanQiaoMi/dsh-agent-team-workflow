/**
 * Configuration resolution for the Agent Team Workflow plugin.
 *
 * The plugin deliberately exports no Cordis `Config` (schemastery) so that it
 * has zero package dependencies and installs as a plain linked directory. All
 * defaults and range checks therefore live under `./config/`, and the effective settings are
 * reported by `team_flow_status` so a deployment can verify what it got.
 *
 * Thin barrel facade over `./config/` (docs/45 H1): defaults, presets, raw
 * readers and resolution live in submodules; the public API is unchanged.
 */

/** Re-exported so callers can read the workflow version from either module. */
export { WORKFLOW_VERSION } from './workflow.js'

export { BUILTIN_WORKFLOWS, WORKFLOW_PRESET_NAMES, WORKFLOW_PRESETS, applyWorkflowPreset, isBuiltinWorkflow } from './config/presets.js'
export { DEFAULT_SETTINGS } from './config/defaults.js'
export { readWorktreeMode } from './config/readers.js'
export { resolveSettings, runSettings } from './config/resolve.js'
