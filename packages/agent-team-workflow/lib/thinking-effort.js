/**
 * Semantic thinking-tier mapping and budget pressure (extracted from
 * `thinking-router.js`, v2.6 PR-9A). Pure functions, no host access.
 */

export const BUDGET_DOWNGRADE_RATIO = 0.8
/**
 * Normalize reasoning efforts from `LlmModelReasoningInfo` into ordered string ids.
 * @param {object|null|undefined} reasoningInfo
 * @returns {string[]}
 */
function extractSupportedEfforts(reasoningInfo) {
  const raw = Array.isArray(reasoningInfo?.efforts) ? reasoningInfo.efforts : []
  const ids = []
  for (const entry of raw) {
    const id = typeof entry === 'string' ? entry : entry?.id
    if (typeof id === 'string' && id.trim().length > 0 && !ids.includes(id)) {
      ids.push(id)
    }
  }
  return ids
}

/**
 * Safely map a semantic thinking tier onto an effort declared by the model.
 * Invariant: whenever `effort !== undefined`, `supported.includes(effort)` holds.
 *
 * @param {string|null|undefined} tier - `'off' | 'low' | 'medium' | 'high' | 'max' | 'inherit'`
 * @param {object|null|undefined} reasoningInfo - `{ efforts, defaultEffort }`
 * @param {object} [options] - `{ bias?: 'low' | 'high' }`
 * @returns {{ effort: string|undefined, preserveInherited?: boolean, reason: string, supported: string[] }}
 */
export function mapTierToEffort(tier, reasoningInfo, options = {}) {
  const supported = extractSupportedEfforts(reasoningInfo)
  if (!tier || tier === 'inherit') {
    return { effort: undefined, preserveInherited: true, reason: 'inherit', supported }
  }
  if (supported.length === 0) {
    return { effort: undefined, reason: 'unsupported-model', supported }
  }
  if (supported.length === 1) {
    return { effort: supported[0], reason: 'single-effort', supported }
  }

  const byLower = new Map(supported.map((id) => [id.toLowerCase(), id]))
  const normalizedTier = String(tier).trim().toLowerCase()
  if (byLower.has(normalizedTier)) {
    return { effort: byLower.get(normalizedTier), reason: 'exact', supported }
  }

  const activeEfforts = supported.filter((id) => {
    const lower = id.toLowerCase()
    return lower !== 'off' && lower !== 'none'
  })
  const pickFirst = (candidates) => {
    for (const candidate of candidates) {
      if (byLower.has(candidate)) return byLower.get(candidate)
    }
    return undefined
  }

  let mapped
  if (normalizedTier === 'off') {
    mapped = pickFirst(['off', 'none', 'minimal', 'low']) ?? supported[0]
  } else if (normalizedTier === 'low') {
    mapped = pickFirst(['low', 'minimal']) ?? activeEfforts[0] ?? supported[0]
  } else if (normalizedTier === 'medium') {
    mapped = pickFirst(['medium', 'mid', 'balanced'])
    if (mapped === undefined) {
      if (options.bias === 'high') {
        mapped = pickFirst(['high']) ?? activeEfforts[Math.ceil((activeEfforts.length - 1) / 2)] ?? supported[0]
      } else {
        mapped = pickFirst(['low']) ?? activeEfforts[0] ?? supported[0]
      }
    }
  } else if (normalizedTier === 'high') {
    mapped = pickFirst(['high', 'xhigh', 'max']) ?? activeEfforts.at(-1) ?? supported.at(-1)
  } else if (normalizedTier === 'max') {
    mapped = pickFirst(['max', 'xhigh', 'high']) ?? activeEfforts.at(-1) ?? supported.at(-1)
  } else {
    mapped = undefined
  }

  return {
    effort: mapped,
    reason: mapped === undefined ? 'unmapped' : 'mapped',
    supported,
  }
}

/**
 * Evaluate whether the run has reached the budget downgrade threshold (>= 80%).
 * Supports both `{ totalTokens }` and `telemetry.js` `{ totals: { uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } }`.
 *
 * @param {object|null|undefined} usage
 * @param {object|null|undefined} settings
 * @returns {{ active: boolean, ratio: number, usedTokens: number, budget: number }}
 */
export function computeBudgetPressure(usage, settings) {
  const budget = Number(settings?.tokenBudgetPerRun ?? 0)
  if (!Number.isFinite(budget) || budget <= 0 || !usage || typeof usage !== 'object') {
    return { active: false, ratio: 0, usedTokens: 0, budget: 0 }
  }
  let usedTokens = 0
  if (Number.isFinite(usage.totalTokens)) {
    usedTokens = usage.totalTokens
  } else if (usage.totals && typeof usage.totals === 'object') {
    const t = usage.totals
    usedTokens = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
      .reduce((sum, key) => sum + (Number.isFinite(t[key]) ? t[key] : 0), 0)
  }
  const ratio = usedTokens / budget
  return {
    active: ratio >= BUDGET_DOWNGRADE_RATIO,
    ratio,
    usedTokens,
    budget,
  }
}
