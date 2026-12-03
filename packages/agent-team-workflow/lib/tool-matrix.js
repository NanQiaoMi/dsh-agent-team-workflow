/**
 * Role-to-tool matrix for Agent Teams.
 *
 * Scoping tools by role drops 60-75% of tool schema overhead from worker and
 * reviewer prompt turns, while ensuring each role has exactly what it needs.
 */

const PRUNABLE_PRESETS = new Set(['fast-fix', 'feature', 'pr-review', 'fast-path'])

export const ROLE_TOOL_MATRIX = Object.freeze({
  lead: [
    'team_flow_plan',
    'team_flow_plan_approval',
    'team_flow_gate',
    'team_flow_staff',
    'team_flow_repair',
    'team_flow_stop',
    'team_flow_status',
    'team_flow_read',
    'team_flow_talk',
    'team_flow_decide',
    'team_flow_item',
    'team_flow_work',
    'team_flow_report',
    'team_flow_review_submit',
    'team_flow_review_respond',
    'team_flow_escalate',
    'team_flow_git',
    'team_dev_lookup',
    'team_dev_contract',
  ],
  implementer: [
    'team_flow_report',
    'team_flow_review_respond',
    'team_flow_git',
    'team_flow_work',
    'team_flow_item',
    'team_flow_talk',
    'team_flow_read',
    'team_flow_decide',
    'team_flow_escalate',
    'team_flow_status',
    'team_dev_lookup',
    'team_dev_contract',
  ],
  reviewer: [
    'team_flow_review_submit',
    'team_flow_git',
    'team_flow_talk',
    'team_flow_read',
    'team_flow_decide',
    'team_flow_status',
    'team_dev_lookup',
    'team_dev_contract',
  ],
  verifier: [
    'team_flow_git',
    'team_flow_read',
    'team_flow_talk',
    'team_flow_status',
    'team_dev_lookup',
  ],
})

/**
 * Resolve the tool names permitted for an agent based on its role, current duties,
 * and active preset / collaboration context.
 *
 * @param {object} options
 * @param {string} [options.role] - membership.role or role name.
 * @param {string[]} [options.duties] - additional duties, e.g. ['reviewer'].
 * @param {object} [options.settings] - workflow settings.
 * @param {string|null} [options.preset] - workflow preset name (e.g. 'fast-fix').
 * @param {object|null} [options.state] - current workflow run state.
 * @param {string|null} [options.memberName] - membership.name, used for Lead stage pruning.
 * @returns {Set<string>|null} Set of allowed tool names, or null if all tools allowed.
 */
export function resolveAllowedToolNames({ role = 'implementer', duties = [], settings = {}, preset = null, state = null, memberName = null } = {}) {
  if (settings.legacyAllTools === true || settings.roleToolScoping === false) return null
  const normalized = String(role || '').toLowerCase().trim()
  if (normalized === 'lead') {
    // The Lead matrix is a superset of every worker/reviewer role, so merging
    // duties adds nothing; stage pruning only removes tools the current state
    // cannot use.
    const allowed = new Set(ROLE_TOOL_MATRIX.lead)
    const stagePruning = settings.leadStageToolPruning !== false && state?.settings?.leadStageToolPruning !== false
    if (!stagePruning) return allowed
    const items = Array.isArray(state?.items) ? state.items : []
    const ownsUnfinished = typeof memberName === 'string' && memberName.length > 0 &&
      items.some((item) => item?.owner === memberName && item.status !== 'approved')
    if (!ownsUnfinished) {
      allowed.delete('team_flow_report')
      allowed.delete('team_flow_review_respond')
    }
    if (!items.some((item) => item?.plan?.status === 'pending')) allowed.delete('team_flow_plan_approval')
    return allowed
  }

  const allowed = new Set()
  const baseRole = (normalized === 'worker' || normalized === 'teammate') ? 'implementer' : normalized
  const baseTools = ROLE_TOOL_MATRIX[baseRole] ?? ROLE_TOOL_MATRIX.implementer
  for (const name of baseTools) allowed.add(name)

  // Merge in duties if any (e.g. an implementer that also reviews an item)
  if (Array.isArray(duties)) {
    for (const duty of duties) {
      const dutyRole = String(duty || '').toLowerCase().trim()
      const extraTools = ROLE_TOOL_MATRIX[dutyRole]
      if (Array.isArray(extraTools)) {
        for (const name of extraTools) allowed.add(name)
      }
    }
  }

  const effectivePreset = String(preset ?? state?.preset ?? '').trim().toLowerCase()
  const pruningEnabled = settings.presetToolPruning !== false && state?.settings?.presetToolPruning !== false
  if (pruningEnabled && PRUNABLE_PRESETS.has(effectivePreset)) {
    const hasOpenQueue = Array.isArray(state?.items) && state.items.some((it) => it.assignment === 'open')
    const hasOpenProposals = Array.isArray(state?.proposals) && state.proposals.some((p) => p.status === 'open')
    const hasContracts =
      Boolean(settings.strictContracts || state?.settings?.strictContracts) ||
      (Array.isArray(state?.items) && state.items.some((it) => Boolean(it.handoffPacket?.contract_id || it.handoffPacket?.contractId)))

    if (!hasOpenQueue) {
      allowed.delete('team_flow_work')
      allowed.delete('team_flow_item')
    }
    if (!hasOpenProposals) {
      allowed.delete('team_flow_decide')
    }
    if (!hasContracts) {
      allowed.delete('team_dev_contract')
      // Retain symbol lookup during active feature implementation unless strict/contract-free pruning applies
      if (effectivePreset !== 'feature') {
        allowed.delete('team_dev_lookup')
      }
    }
  }

  return allowed
}

/**
 * Resolve the complete tool surface one role may ever need during a run:
 * the role's matrix plus every duty it can pick up (reviewer / implementer),
 * with no stage or preset pruning. Used by the prefix-stable tool-surface
 * strategies, which register this superset once and never mutate it at run
 * time; tools outside the current need stay registered as `deferLoading`.
 *
 * @param {object} [options]
 * @param {string} [options.role]
 * @param {object} [options.settings]
 * @returns {Set<string>|null} null means "all tools" (legacy scoping off).
 */
export function resolveFullRoleToolNames({ role = 'implementer', settings = {} } = {}) {
  if (settings.legacyAllTools === true || settings.roleToolScoping === false) return null
  const normalized = String(role || '').toLowerCase().trim()
  const baseRole = (normalized === 'worker' || normalized === 'teammate') ? 'implementer' : normalized
  const allowed = new Set(ROLE_TOOL_MATRIX[baseRole] ?? ROLE_TOOL_MATRIX.implementer)
  for (const duty of ['reviewer', 'implementer']) {
    for (const name of ROLE_TOOL_MATRIX[duty]) allowed.add(name)
  }
  return allowed
}

/**
 * Filter an array of tool definitions by allowed names.
 *
 * @param {Array<{ name: string }>} tools - all registered tool definitions.
 * @param {Set<string>|null} allowedNames - set of allowed names, or null for all.
 * @returns {Array<{ name: string }>}
 */
export function filterToolsByRole(tools, allowedNames) {
  if (!allowedNames) return tools
  return tools.filter((tool) => allowedNames.has(tool.name))
}
