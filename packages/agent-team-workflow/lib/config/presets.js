/**
 * Built-in workflows: the five named presets, written in the template format
 * (docs/45 W5-a, ADR-043), and their application to plan items.
 *
 * Each built-in is a settings-only template (`stages: []`): it tunes run
 * settings and item defaults without splitting items into stages, so a run
 * keeps its item ids and board exactly as before. `WORKFLOW_PRESETS` is
 * derived from these documents and keeps its historical shape for
 * `team_flow_plan { preset }` and every existing caller.
 *
 * Split out of `lib/config.js` (docs/45 H1); import through that barrel.
 */

const deepFreeze = (value) => {
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value)) deepFreeze(entry)
    Object.freeze(value)
  }
  return value
}

/** Named workflow presets selectable via `team_flow_plan { preset }`. */
export const WORKFLOW_PRESET_NAMES = Object.freeze(['fast-fix', 'feature', 'pr-review', 'deep-audit', 'fast-path'])

/** The built-in templates, as they would be written in `<artifacts>/workflows/<name>.json`. */
export const BUILTIN_WORKFLOWS = deepFreeze({
  'fast-fix': {
    description: 'Small fix: one light review round, low thinking bias.',
    settings: { maxReviewRounds: 1, defaultReviewDepth: 'light', thinkingDefaultBias: 'low', strictReviewRubric: false, parallelReviews: true },
    item_defaults: { complexity: 'trivial', review_depth: 'light' },
    stages: [],
  },
  feature: {
    description: 'Feature work: up to two review rounds at automatic depth.',
    settings: { maxReviewRounds: 2, defaultReviewDepth: 'auto', thinkingDefaultBias: 'low', strictReviewRubric: false, parallelReviews: true },
    item_defaults: { complexity: 'normal', review_depth: 'auto' },
    stages: [],
  },
  'pr-review': {
    description: 'Reviewing a change: standard depth, strict rubric, high thinking bias.',
    settings: { maxReviewRounds: 2, defaultReviewDepth: 'standard', thinkingDefaultBias: 'high', strictReviewRubric: true, parallelReviews: true },
    item_defaults: { complexity: 'normal', review_depth: 'auto' },
    stages: [],
  },
  // Single-worker fast path (P5, ADR-031): one worker owns every item and the
  // host verify replaces peer review. `team_flow_plan` applies the rewrite.
  // `fastPath` is reserved to this built-in: a user template cannot set it.
  'fast-path': {
    description: 'Single worker, no peer review: a passing host verify approves each item.',
    settings: { fastPath: true, maxReviewRounds: 1, defaultReviewDepth: 'light', thinkingDefaultBias: 'low', strictReviewRubric: false, parallelReviews: true },
    item_defaults: { complexity: 'normal', review_depth: 'light' },
    stages: [],
  },
  'deep-audit': {
    description: 'Audit: up to three deep review rounds, strict rubric, high thinking bias.',
    settings: { maxReviewRounds: 3, defaultReviewDepth: 'deep', thinkingDefaultBias: 'high', strictReviewRubric: true, parallelReviews: true },
    item_defaults: { complexity: 'complex', review_depth: 'deep' },
    stages: [],
  },
})

/** Preset overrides for run settings and per-item defaults (derived from `BUILTIN_WORKFLOWS`). */
export const WORKFLOW_PRESETS = deepFreeze(
  Object.fromEntries(
    Object.entries(BUILTIN_WORKFLOWS).map(([name, doc]) => [
      name,
      { settings: { ...doc.settings }, itemDefaults: { complexity: doc.item_defaults.complexity, reviewDepth: doc.item_defaults.review_depth } },
    ]),
  ),
)

/** @returns whether a name is one of the built-in workflows. */
export function isBuiltinWorkflow(name) {
  return typeof name === 'string' && Object.hasOwn(BUILTIN_WORKFLOWS, name)
}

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
