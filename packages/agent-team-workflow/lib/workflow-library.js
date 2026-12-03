/**
 * Workflow template library (docs/44 W2, ADR-033): find a named template.
 *
 * Sources, highest precedence first:
 * 1. the project: `<artifactsDir>/workflows/<name>.json` (can live in git);
 * 2. the plugin config: `workflows.<name>`.
 * The name is validated before any path is built, so a lookup can never leave
 * the workflows directory. Parsing and validation are delegated to the pure
 * `normalizeWorkflowTemplate`.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { isWorkflowName, normalizeWorkflowTemplate } from './workflow/template.js'

/** Directory under the artifact root that holds project templates. */
export const WORKFLOW_DIR = 'workflows'

/** Largest template file accepted (a template is a short stage list). */
export const MAX_TEMPLATE_BYTES = 32 * 1024

/** @returns the project template path for one name (the name must already be valid). */
export function workflowTemplatePath(artifactRoot, name) {
  return join(artifactRoot, WORKFLOW_DIR, `${name}.json`)
}

/** Read one project template file; null when it does not exist. */
async function readProjectTemplate(path) {
  let body
  try {
    body = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw new Error(`workflow template ${path} is unreadable: ${error?.message ?? error}`)
  }
  if (Buffer.byteLength(body, 'utf8') > MAX_TEMPLATE_BYTES) throw new Error(`workflow template ${path} is larger than ${MAX_TEMPLATE_BYTES} bytes`)
  try {
    return JSON.parse(body)
  } catch (error) {
    throw new Error(`workflow template ${path} is not valid JSON: ${error?.message ?? error}`)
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
