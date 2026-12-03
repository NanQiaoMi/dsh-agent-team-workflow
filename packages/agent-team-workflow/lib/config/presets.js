/**
 * Named workflow presets and their application to plan items.
 *
 * Split out of `lib/config.js` (docs/45 H1); import through that barrel.
 */

/** Named workflow presets selectable via `team_flow_plan { preset }`. */
export const WORKFLOW_PRESET_NAMES = Object.freeze(['fast-fix', 'feature', 'pr-review', 'deep-audit', 'fast-path'])

/** Preset overrides for run settings and per-item defaults. */
export const WORKFLOW_PRESETS = Object.freeze({
  'fast-fix': Object.freeze({
    settings: Object.freeze({
      maxReviewRounds: 1,
      defaultReviewDepth: 'light',
      thinkingDefaultBias: 'low',
      strictReviewRubric: false,
      parallelReviews: true,
    }),
    itemDefaults: Object.freeze({
      complexity: 'trivial',
      reviewDepth: 'light',
    }),
  }),
  feature: Object.freeze({
    settings: Object.freeze({
      maxReviewRounds: 2,
      defaultReviewDepth: 'auto',
      thinkingDefaultBias: 'low',
      strictReviewRubric: false,
      parallelReviews: true,
    }),
    itemDefaults: Object.freeze({
      complexity: 'normal',
      reviewDepth: 'auto',
    }),
  }),
  'pr-review': Object.freeze({
    settings: Object.freeze({
      maxReviewRounds: 2,
      defaultReviewDepth: 'standard',
      thinkingDefaultBias: 'high',
      strictReviewRubric: true,
      parallelReviews: true,
    }),
    itemDefaults: Object.freeze({
      complexity: 'normal',
      reviewDepth: 'auto',
    }),
  }),
  // Single-worker fast path (P5, ADR-031): one worker owns every item and the
  // host verify replaces peer review. `team_flow_plan` applies the rewrite.
  'fast-path': Object.freeze({
    settings: Object.freeze({
      fastPath: true,
      maxReviewRounds: 1,
      defaultReviewDepth: 'light',
      thinkingDefaultBias: 'low',
      strictReviewRubric: false,
      parallelReviews: true,
    }),
    itemDefaults: Object.freeze({
      complexity: 'normal',
      reviewDepth: 'light',
    }),
  }),
  'deep-audit': Object.freeze({
    settings: Object.freeze({
      maxReviewRounds: 3,
      defaultReviewDepth: 'deep',
      thinkingDefaultBias: 'high',
      strictReviewRubric: true,
      parallelReviews: true,
    }),
    itemDefaults: Object.freeze({
      complexity: 'complex',
      reviewDepth: 'deep',
    }),
  }),
})

/**
 * Apply an optional named workflow preset to run settings and normalized items
 * without overriding explicit per-item complexity or review_depth values.
 *
 * @param {object} effectiveSettings
 * @param {Array<object>} items
 * @param {Array<object>} rawItems
 * @param {string|null|undefined} presetName
 * @returns {{ preset: string|null, settings: object, items: Array<object> }}
 */
export function applyWorkflowPreset(effectiveSettings, items, rawItems = [], presetName = null) {
  const normalized = typeof presetName === 'string' ? presetName.trim().toLowerCase() : ''
  if (normalized.length === 0) {
    return { preset: null, settings: effectiveSettings, items }
  }
  const spec = WORKFLOW_PRESETS[normalized]
  if (spec === undefined) {
    throw new Error(`unknown workflow preset "${presetName}"; expected one of ${WORKFLOW_PRESET_NAMES.join(' | ')}`)
  }
  const patchedItems = items.map((item, idx) => {
    const raw = rawItems[idx] ?? {}
    return {
      ...item,
      complexity: raw.complexity === undefined ? spec.itemDefaults.complexity : item.complexity,
      reviewDepth: raw.review_depth === undefined ? spec.itemDefaults.reviewDepth : item.reviewDepth,
    }
  })
  return {
    preset: normalized,
    settings: { ...effectiveSettings, ...spec.settings },
    items: patchedItems,
  }
}
