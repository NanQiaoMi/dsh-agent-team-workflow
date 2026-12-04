/**
 * Custom workflow templates (docs/44 W1, ADR-033).
 *
 * A template is a named list of stages (for example design → implement →
 * test → review). `team_flow_plan` expands every planned item into one engine
 * item per stage, chained with `blockedBy`, so the orchestrator, worktrees,
 * reviews and the board keep working unchanged and `state.json` keeps its
 * shape. Everything here is pure: loading templates from disk or config lives
 * in `lib/workflow-library.js`.
 *
 * Gates decide how a stage item is approved:
 * - `peer-review`: the stage's (or the item's) reviewers review it;
 * - `host-verify`: no peer review; a passing host verify is required;
 * - `human`: the Lead reviews it (the user confirms through the Lead);
 * - `none`: the owner's report approves it.
 * Conditional branches are out of scope: a failed stage goes back through
 * the existing change-request / rework loop.
 *
 * A template with no stages is settings-only (docs/45 W5-a, ADR-043): it
 * overrides run settings and the default item complexity / review depth, and
 * leaves items unsplit. The five built-in presets are such templates.
 */

import { ITEM_STATUS } from './constants.js'

export const WORKFLOW_GATES = Object.freeze(['peer-review', 'host-verify', 'human', 'none'])

/** Run settings a template may override (the same knobs as presets). */
export const WORKFLOW_SETTING_KEYS = Object.freeze(['maxReviewRounds', 'defaultReviewDepth', 'thinkingDefaultBias', 'strictReviewRubric', 'parallelReviews'])

/** Settings only a built-in template may set: the fast path skips peer review. */
export const BUILTIN_ONLY_SETTING_KEYS = Object.freeze(['fastPath'])

const COMPLEXITIES = ['trivial', 'normal', 'complex']
const REVIEW_DEPTHS = ['auto', 'light', 'standard', 'deep']

export const MAX_WORKFLOW_STAGES = 8
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const STAGE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const ROLE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** @returns whether a template name is safe to use as a file name and lookup key. */
export function isWorkflowName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 40 && NAME_RE.test(name)
}

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '')
const textList = (value, max, limit) => (Array.isArray(value) ? value.map((entry) => text(entry, max)).filter(Boolean).slice(0, limit) : [])

/** Normalize the overridable settings, reporting values that are out of range. */
function readTemplateSettings(raw, errors, builtin = false) {
  const settings = {}
  if (raw === undefined || raw === null) return settings
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('settings must be an object')
    return settings
  }
  for (const [key, value] of Object.entries(raw)) {
    if (BUILTIN_ONLY_SETTING_KEYS.includes(key) && !builtin) {
      errors.push(`settings.${key} is reserved for the built-in templates`)
      continue
    }
    if (!WORKFLOW_SETTING_KEYS.includes(key) && !BUILTIN_ONLY_SETTING_KEYS.includes(key)) {
      errors.push(`settings.${key} is not overridable by a workflow (allowed: ${WORKFLOW_SETTING_KEYS.join(', ')})`)
      continue
    }
    if (key === 'maxReviewRounds') {
      if (Number.isInteger(value) && value >= 1 && value <= 10) settings[key] = value
      else errors.push('settings.maxReviewRounds must be an integer from 1 to 10')
    } else if (key === 'defaultReviewDepth') {
      if (['auto', 'light', 'standard', 'deep'].includes(value)) settings[key] = value
      else errors.push('settings.defaultReviewDepth must be auto | light | standard | deep')
    } else if (key === 'thinkingDefaultBias') {
      if (value === 'low' || value === 'high') settings[key] = value
      else errors.push('settings.thinkingDefaultBias must be low | high')
    } else if (typeof value === 'boolean') {
      settings[key] = value
    } else {
      errors.push(`settings.${key} must be a boolean`)
    }
  }
  return settings
}

/** Normalize `item_defaults` (`complexity`, `review_depth`) to engine names. */
function readItemDefaults(raw, errors) {
  const defaults = {}
  if (raw === undefined || raw === null) return defaults
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('item_defaults must be an object')
    return defaults
  }
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'complexity') {
      if (COMPLEXITIES.includes(value)) defaults.complexity = value
      else errors.push(`item_defaults.complexity must be ${COMPLEXITIES.join(' | ')}`)
    } else if (key === 'review_depth') {
      if (REVIEW_DEPTHS.includes(value)) defaults.reviewDepth = value
      else errors.push(`item_defaults.review_depth must be ${REVIEW_DEPTHS.join(' | ')}`)
    } else {
      errors.push(`item_defaults.${key} is not an item default (allowed: complexity, review_depth)`)
    }
  }
  return defaults
}

/** Normalize one stage; problems are appended to `errors`. */
function readStage(raw, index, errors) {
  const where = `stages[${index}]`
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${where} must be an object`)
    return null
  }
  const id = text(raw.id, 16)
  if (!STAGE_ID_RE.test(id)) errors.push(`${where}.id "${id}" must be lower-kebab-case, at most 16 characters`)
  const gate = text(raw.gate, 16) || 'peer-review'
  if (!WORKFLOW_GATES.includes(gate)) errors.push(`${where}.gate "${gate}" must be one of ${WORKFLOW_GATES.join(' | ')}`)
  const role = text(raw.role, 40) || 'implementer'
  if (!ROLE_RE.test(role)) errors.push(`${where}.role "${role}" must be lower-kebab-case`)
  const owner = text(raw.owner, 40)
  if (owner.length > 0 && (!NAME_RE.test(owner) || owner === 'lead')) errors.push(`${where}.owner "${owner}" must be a spawnable member name other than lead`)
  const reviewers = textList(raw.reviewers, 40, 4)
  for (const reviewer of reviewers) if (!NAME_RE.test(reviewer)) errors.push(`${where}.reviewers entry "${reviewer}" must be a member name`)
  const reviewDepth = text(raw.review_depth, 16) || 'auto'
  if (!['auto', 'light', 'standard', 'deep'].includes(reviewDepth)) errors.push(`${where}.review_depth must be auto | light | standard | deep`)
  const complexity = text(raw.complexity, 16)
  if (complexity.length > 0 && !['trivial', 'normal', 'complex'].includes(complexity)) errors.push(`${where}.complexity must be trivial | normal | complex`)
  return {
    id,
    title: text(raw.title, 60) || id,
    role,
    owner: owner || null,
    gate,
    reviewers,
    reviewDepth,
    complexity: complexity || null,
    dependsOn: raw.depends_on === undefined ? null : textList(raw.depends_on, 16, MAX_WORKFLOW_STAGES),
    readOnly: raw.read_only === true,
    instructions: text(raw.instructions, 1000),
    definitionOfDone: textList(raw.definition_of_done, 300, 8),
  }
}

/**
 * Validate and normalize one template.
 * @param raw - parsed JSON (from a project file or the plugin config).
 * @param name - the template name it was looked up under.
 * @param options - `{ builtin }`: only built-in templates may set `fastPath`.
 * @returns `{ template, errors }`; `template` is null when anything is invalid.
 */
export function normalizeWorkflowTemplate(raw, name, { builtin = false } = {}) {
  const errors = []
  if (!isWorkflowName(name)) errors.push(`workflow name "${name}" must be lower-kebab-case, at most 40 characters`)
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { template: null, errors: [...errors, 'a workflow template must be a JSON object'] }
  const settings = readTemplateSettings(raw.settings, errors, builtin)
  const itemDefaults = readItemDefaults(raw.item_defaults, errors)
  if (raw.stages !== undefined && !Array.isArray(raw.stages)) errors.push('stages must be an array')
  const rawStages = Array.isArray(raw.stages) ? raw.stages : []
  if (rawStages.length === 0 && Object.keys(settings).length === 0 && Object.keys(itemDefaults).length === 0) {
    errors.push('stages must list at least one stage, or settings / item_defaults must make it a settings-only template')
  }
  if (rawStages.length > MAX_WORKFLOW_STAGES) errors.push(`stages lists ${rawStages.length} stages; at most ${MAX_WORKFLOW_STAGES} are allowed`)
  const stages = rawStages.slice(0, MAX_WORKFLOW_STAGES).map((stage, index) => readStage(stage, index, errors)).filter((stage) => stage !== null)
  const ids = new Set()
  for (const stage of stages) {
    if (ids.has(stage.id)) errors.push(`stage id "${stage.id}" is repeated`)
    ids.add(stage.id)
  }
  // Default chain: every stage waits for the one before it.
  stages.forEach((stage, index) => {
    if (stage.dependsOn === null) stage.dependsOn = index === 0 ? [] : [stages[index - 1].id]
    for (const dep of stage.dependsOn) {
      if (!ids.has(dep)) errors.push(`stage "${stage.id}" depends_on unknown stage "${dep}"`)
      if (dep === stage.id) errors.push(`stage "${stage.id}" cannot depend on itself`)
    }
  })
  const order = topologicalOrder(stages)
  if (order === null) errors.push('stages depend on each other in a cycle')
  if (errors.length > 0) return { template: null, errors }
  return {
    template: { name, description: text(raw.description, 400), settings, itemDefaults, stages: order },
    errors: [],
  }
}

/** @returns stages in dependency order, or null on a cycle. */
function topologicalOrder(stages) {
  const byId = new Map(stages.map((stage) => [stage.id, stage]))
  const state = new Map()
  const out = []
  const visit = (stage) => {
    const mark = state.get(stage.id)
    if (mark === 'done') return true
    if (mark === 'visiting') return false
    state.set(stage.id, 'visiting')
    for (const dep of stage.dependsOn ?? []) {
      const next = byId.get(dep)
      if (next !== undefined && !visit(next)) return false
    }
    state.set(stage.id, 'done')
    out.push(stage)
    return true
  }
  for (const stage of stages) if (!visit(stage)) return null
  return out
}

/** @returns whether a template only tunes settings and item defaults (no stages). */
export function isSettingsOnlyTemplate(template) {
  return Array.isArray(template?.stages) && template.stages.length === 0
}

/**
 * Apply a template's item defaults without overriding a value the Lead wrote.
 * @param defaults - normalized `itemDefaults` (`complexity`, `reviewDepth`).
 * @param items - normalized engine items.
 * @param rawItems - the items as the Lead passed them (to see explicit values).
 * @returns new item objects.
 */
export function applyItemDefaults(defaults, items, rawItems = []) {
  const complexity = defaults?.complexity
  const reviewDepth = defaults?.reviewDepth
  return items.map((item, index) => {
    const raw = rawItems[index] ?? {}
    return {
      ...item,
      ...(complexity !== undefined && raw.complexity === undefined ? { complexity } : {}),
      ...(reviewDepth !== undefined && raw.review_depth === undefined ? { reviewDepth } : {}),
    }
  })
}

/** @returns whether a template needs host verification configured to run. */
export function templateNeedsHostVerify(template) {
  return Array.isArray(template?.stages) && template.stages.some((stage) => stage.gate === 'host-verify')
}

/**
 * Expand planned items through a template: each item becomes one engine item
 * per stage, with ids `<item>.<stage>`.
 *
 * Within an item, stages follow `depends_on`. Across items, an item's first
 * stages wait for the last stages (those no other stage depends on) of every
 * item it was blocked by.
 * @param template - a normalized template.
 * @param items - normalized engine items (from `normalizeItem`).
 * @returns `{ items, settings }`: the expanded items and the settings overrides.
 */
export function expandWorkflowTemplate(template, items) {
  const stages = template.stages
  const dependedOn = new Set(stages.flatMap((stage) => stage.dependsOn))
  const terminal = stages.filter((stage) => !dependedOn.has(stage.id)).map((stage) => stage.id)
  const entry = stages.filter((stage) => stage.dependsOn.length === 0).map((stage) => stage.id)
  const idOf = (itemId, stageId) => `${itemId}.${stageId}`
  const expanded = []
  for (const item of items) {
    for (const stage of stages) {
      const blockedBy = stage.dependsOn.map((dep) => idOf(item.id, dep))
      if (entry.includes(stage.id)) for (const upstream of item.blockedBy) for (const last of terminal) blockedBy.push(idOf(upstream, last))
      const owner = stage.owner ?? (stage.role === 'implementer' ? item.owner : stage.role)
      const peer = stage.gate === 'peer-review'
      const reviewers = peer ? (stage.reviewers.length > 0 ? [...stage.reviewers] : [...item.reviewers]) : stage.gate === 'human' ? ['lead'] : []
      expanded.push({
        ...item,
        id: idOf(item.id, stage.id),
        subject: `${stage.title}: ${item.subject}`.slice(0, 200),
        owner: stage.role === 'implementer' && stage.owner === null && item.assignment === 'open' ? '' : owner,
        assignment: stage.role === 'implementer' && stage.owner === null ? item.assignment : 'lead',
        role: stage.role,
        complexity: stage.complexity ?? item.complexity,
        reviewDepth: stage.reviewDepth === 'auto' ? item.reviewDepth : stage.reviewDepth,
        writeScopes: stage.readOnly ? [] : [...item.writeScopes],
        blockedBy: [...new Set(blockedBy)],
        definitionOfDone: [...stage.definitionOfDone, ...item.definitionOfDone],
        needsReview: peer || stage.gate === 'human',
        reviewers,
        reviewRequests: [],
        handoffs: [],
        reviews: [],
        repairLog: [],
        status: ITEM_STATUS.PENDING,
        requireHostVerify: stage.gate === 'host-verify',
        workflowStage: { workflow: template.name, stage: stage.id, title: stage.title, gate: stage.gate, parent: item.id, ...(stage.instructions ? { instructions: stage.instructions } : {}) },
      })
    }
  }
  return { items: expanded, settings: { ...template.settings } }
}

/** Keys a template file may carry; anything else (hooks, verify commands, …) is refused by the editor. */
export const WORKFLOW_TEMPLATE_KEYS = Object.freeze(['description', 'settings', 'item_defaults', 'stages'])
/** Keys one stage may carry, with the same text limits `readStage` applies. */
export const WORKFLOW_STAGE_KEYS = Object.freeze(['id', 'title', 'role', 'owner', 'gate', 'reviewers', 'review_depth', 'complexity', 'depends_on', 'read_only', 'instructions', 'definition_of_done'])
const STAGE_TEXT_LIMITS = { id: 16, title: 60, role: 40, owner: 40, gate: 16, review_depth: 16, complexity: 16, instructions: 1000 }
const STAGE_LIST_LIMITS = { reviewers: [40, 4], depends_on: [16, MAX_WORKFLOW_STAGES], definition_of_done: [300, 8] }

/**
 * Reduce a template to exactly the keys a template file may hold, keeping the
 * author's shape (an absent `depends_on` stays absent, so the default chain
 * still follows stage order). Unknown keys are reported, never copied.
 * @param raw - a template object (from the board editor or a file).
 * @returns `{ document, errors }`; `document` is null when `raw` is not an object.
 */
export function canonicalTemplateDocument(raw) {
  const errors = []
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { document: null, errors: ['a workflow template must be a JSON object'] }
  for (const key of Object.keys(raw)) if (!WORKFLOW_TEMPLATE_KEYS.includes(key)) errors.push(`"${key}" is not a template field (allowed: ${WORKFLOW_TEMPLATE_KEYS.join(', ')})`)
  const document = {}
  const description = text(raw.description, 400)
  if (description) document.description = description
  if (raw.settings !== undefined) document.settings = raw.settings !== null && typeof raw.settings === 'object' && !Array.isArray(raw.settings) ? { ...raw.settings } : raw.settings
  if (raw.item_defaults !== undefined) document.item_defaults = raw.item_defaults !== null && typeof raw.item_defaults === 'object' && !Array.isArray(raw.item_defaults) ? { ...raw.item_defaults } : raw.item_defaults
  const stages = Array.isArray(raw.stages) ? raw.stages : []
  document.stages = stages.map((stage, index) => {
    if (stage === null || typeof stage !== 'object' || Array.isArray(stage)) return stage
    const out = {}
    for (const key of Object.keys(stage)) if (!WORKFLOW_STAGE_KEYS.includes(key)) errors.push(`stages[${index}]."${key}" is not a stage field`)
    for (const key of WORKFLOW_STAGE_KEYS) {
      const value = stage[key]
      if (value === undefined || value === null) continue
      if (key in STAGE_TEXT_LIMITS) {
        const clipped = text(value, STAGE_TEXT_LIMITS[key])
        if (clipped) out[key] = clipped
      } else if (key in STAGE_LIST_LIMITS) {
        out[key] = textList(value, ...STAGE_LIST_LIMITS[key])
      } else if (key === 'read_only') {
        if (value === true) out.read_only = true
      }
    }
    return out
  })
  return { document, errors }
}
