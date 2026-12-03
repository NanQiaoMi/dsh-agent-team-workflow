/**
 * Workflow template library (docs/44 W2, ADR-033): find a named template.
 *
 * Sources, highest precedence first:
 * 1. the project: `<artifactsDir>/workflows/<name>.json` (can live in git);
 * 2. the plugin config: `workflows.<name>`.
 * The name is validated before any path is built, so a lookup can never leave
 * the workflows directory. Parsing and validation are delegated to the pure
 * `normalizeWorkflowTemplate`. `listWorkflowTemplates` is the read-only
 * catalogue the board's workflow view shows (docs/44 W3, ADR-035).
 */

import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { WORKFLOW_PRESETS, WORKFLOW_PRESET_NAMES } from './config.js'
import { canonicalTemplateDocument, isWorkflowName, normalizeWorkflowTemplate } from './workflow/template.js'

/** Directory under the artifact root that holds project templates. */
export const WORKFLOW_DIR = 'workflows'

/** Largest template file accepted (a template is a short stage list). */
export const MAX_TEMPLATE_BYTES = 32 * 1024

/** @returns the project template path for one name (the name must already be valid). */
export function workflowTemplatePath(artifactRoot, name) {
  return join(artifactRoot, WORKFLOW_DIR, `${name}.json`)
}

/** @returns the content hash the editor uses to detect a file changed elsewhere (docs/44 W4). */
export function templateBodyHash(body) {
  return createHash('sha256').update(body).digest('hex').slice(0, 32)
}

/** Read one project template file; null when it does not exist. */
async function readProjectTemplate(path) {
  const file = await readProjectTemplateFile(path)
  return file === null ? null : file.raw
}

/**
 * Read one project template file with its content hash.
 * @returns `{ raw, hash }`, or null when the file does not exist.
 * @throws when it is unreadable, too large, or not JSON (the error carries `hash` when the body was read).
 */
export async function readProjectTemplateFile(path) {
  let body
  try {
    body = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw new Error(`workflow template ${path} is unreadable: ${error?.message ?? error}`)
  }
  if (Buffer.byteLength(body, 'utf8') > MAX_TEMPLATE_BYTES) throw new Error(`workflow template ${path} is larger than ${MAX_TEMPLATE_BYTES} bytes`)
  try {
    return { raw: JSON.parse(body), hash: templateBodyHash(body) }
  } catch (error) {
    throw Object.assign(new Error(`workflow template ${path} is not valid JSON: ${error?.message ?? error}`), { hash: templateBodyHash(body) })
  }
}

/**
 * Resolve one named template.
 * @param options - `{ name, settings, artifactRoot }`; `settings.workflows` is
 *   the config source and `artifactRoot` the project's artifact directory.
 * @returns `{ template, source: 'project' | 'config', path }`.
 * @throws when the name is invalid, unknown, or the template does not validate.
 */
export async function loadWorkflowTemplate({ name, settings, artifactRoot }) {
  const key = typeof name === 'string' ? name.trim() : ''
  if (!isWorkflowName(key)) throw new Error(`workflow "${key}" is not a valid template name (lower-kebab-case, at most 40 characters)`)
  let raw = null
  let source = null
  let path = null
  if (typeof artifactRoot === 'string' && artifactRoot.length > 0) {
    path = workflowTemplatePath(artifactRoot, key)
    raw = await readProjectTemplate(path)
    if (raw !== null) source = 'project'
  }
  if (raw === null) {
    const configured = settings?.workflows?.[key]
    if (configured !== undefined) {
      raw = configured
      source = 'config'
      path = null
    }
  }
  if (raw === null) {
    const known = Object.keys(settings?.workflows ?? {})
    const where = path === null ? 'the plugin config' : `${path} or the plugin config`
    throw new Error(`workflow "${key}" was not found in ${where}${known.length > 0 ? ` (configured: ${known.join(', ')})` : ''}`)
  }
  const { template, errors } = normalizeWorkflowTemplate(raw, key)
  if (template === null) throw new Error(`workflow "${key}" (${source}) is invalid:\n- ${errors.join('\n- ')}`)
  return { template, source, path }
}

/** Most templates listed per source (the board shows a short catalogue). */
export const MAX_LISTED_TEMPLATES = 32

/**
 * @returns the board summary of one template (or of its validation errors).
 * `document` is the whitelisted file shape the editor starts from; `hash` is
 * the project file's content hash (null for config entries).
 */
function summarize(name, source, raw, path, hash = null) {
  const { template, errors } = normalizeWorkflowTemplate(raw, name)
  const { document } = canonicalTemplateDocument(raw)
  if (template === null) return { name, source, path, hash, document, valid: false, description: '', settings: {}, stages: [], errors: errors.slice(0, 8) }
  return {
    name,
    source,
    path,
    hash,
    document,
    valid: true,
    description: template.description,
    settings: template.settings,
    stages: template.stages.map((stage) => ({ id: stage.id, title: stage.title, role: stage.role, gate: stage.gate, dependsOn: stage.dependsOn, readOnly: stage.readOnly })),
    errors: [],
  }
}

/** @returns the valid template names in the project workflows directory, sorted. */
async function projectTemplateNames(artifactRoot) {
  let entries
  try {
    entries = await readdir(join(artifactRoot, WORKFLOW_DIR))
  } catch {
    return []
  }
  return entries
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.slice(0, -'.json'.length))
    .filter(isWorkflowName)
    .sort()
    .slice(0, MAX_LISTED_TEMPLATES)
}

/**
 * List every template a run could name, validated, without throwing.
 * A project file shadows a config entry of the same name (the same precedence
 * as `loadWorkflowTemplate`); the shadowed entry is reported as `shadowed`.
 * @param options - `{ settings, artifactRoot }`.
 * @returns `{ templates, shadowed }`; invalid templates carry `errors`.
 */
export async function listWorkflowTemplates({ settings, artifactRoot }) {
  const templates = []
  const seen = new Set()
  if (typeof artifactRoot === 'string' && artifactRoot.length > 0) {
    for (const name of await projectTemplateNames(artifactRoot)) {
      const path = workflowTemplatePath(artifactRoot, name)
      let file
      try {
        file = await readProjectTemplateFile(path)
      } catch (error) {
        templates.push({ name, source: 'project', path, hash: error?.hash ?? null, document: null, valid: false, description: '', settings: {}, stages: [], errors: [error?.message ?? String(error)] })
        seen.add(name)
        continue
      }
      if (file === null) continue
      templates.push(summarize(name, 'project', file.raw, path, file.hash))
      seen.add(name)
    }
  }
  const shadowed = []
  const configured = settings?.workflows !== null && typeof settings?.workflows === 'object' ? settings.workflows : {}
  for (const name of Object.keys(configured).sort().slice(0, MAX_LISTED_TEMPLATES)) {
    if (seen.has(name)) {
      shadowed.push(name)
      continue
    }
    templates.push(summarize(name, 'config', configured[name], null))
  }
  return { templates, shadowed }
}

/** @returns the built-in presets as read-only summaries (settings + item defaults). */
export function summarizePresets() {
  return WORKFLOW_PRESET_NAMES.map((name) => ({
    name,
    settings: { ...WORKFLOW_PRESETS[name].settings },
    itemDefaults: { ...WORKFLOW_PRESETS[name].itemDefaults },
  }))
}
