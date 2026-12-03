/**
 * Board workflow editor writes (docs/44 W4 + D4, ADR-036).
 *
 * The only code path that lets the board write files. Its boundary:
 * - the target is always `<artifactRoot>/workflows/<name>.json`, with `name`
 *   checked against the lower-kebab-case whitelist before a path is built;
 * - the workflows directory and the target must not be symlinks, and the
 *   target must be a regular file, so a write cannot be redirected elsewhere;
 * - the body is reduced to the template's own keys (no hooks, no verify
 *   commands: those run shell commands and stay config-only), then validated
 *   by the same `normalizeWorkflowTemplate` used at plan time, and capped at
 *   `MAX_TEMPLATE_BYTES`;
 * - writes are atomic (temporary file in the same directory + link/rename);
 * - every change names the content hash it was based on: create requires the
 *   file to be absent (atomic no-clobber `link`), update and delete require the
 *   current hash to match, so an edit made elsewhere is never overwritten.
 * Authentication, the Lead-only rule and the `workflowEditor` switch are
 * enforced by the route before anything here runs.
 */

import { randomBytes } from 'node:crypto'
import { link, lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { MAX_TEMPLATE_BYTES, WORKFLOW_DIR, readProjectTemplateFile, templateBodyHash, workflowTemplatePath } from './workflow-library.js'
import { canonicalTemplateDocument, isWorkflowName, normalizeWorkflowTemplate } from './workflow/template.js'

/** A refused editor change; `code` maps to an HTTP status in the route. */
export class WorkflowEditError extends Error {
  /**
   * @param code - `invalid` | `conflict` | `not_found` | `unsafe`.
   * @param message - human-readable reason.
   * @param errors - validation reasons, for `invalid`.
   */
  constructor(code, message, errors = []) {
    super(message)
    this.name = 'WorkflowEditError'
    this.code = code
    this.errors = errors
  }
}

function checkName(name) {
  if (!isWorkflowName(name)) throw new WorkflowEditError('invalid', `"${String(name).slice(0, 60)}" is not a valid template name (lower-kebab-case, at most 40 characters)`)
}

function checkHash(value) {
  if (value !== null && (typeof value !== 'string' || !/^[0-9a-f]{32}$/.test(value))) throw new WorkflowEditError('invalid', 'expectedHash must be null (create) or the 32-hex hash the catalogue returned')
}

/** @returns the lstat of a path, or null when it does not exist. */
async function lstatOrNull(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

/** Ensure the workflows directory exists and is a real directory (not a symlink). */
async function workflowsDir(artifactRoot) {
  if (typeof artifactRoot !== 'string' || artifactRoot.length === 0) throw new WorkflowEditError('unsafe', 'no artifact directory is configured for this session')
  const dir = join(artifactRoot, WORKFLOW_DIR)
  let info = await lstatOrNull(dir)
  if (info === null) {
    await mkdir(dir, { recursive: true })
    info = await lstat(dir)
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new WorkflowEditError('unsafe', `${dir} must be a real directory, not a symlink`)
  return dir
}

/** @returns the current target state: null when absent, else its hash. */
async function currentFile(path) {
  const info = await lstatOrNull(path)
  if (info === null) return null
  if (info.isSymbolicLink() || !info.isFile()) throw new WorkflowEditError('unsafe', `${path} must be a regular file, not a symlink`)
  try {
    const file = await readProjectTemplateFile(path)
    return file === null ? null : { hash: file.hash }
  } catch (error) {
    // An unparseable file can still be replaced or deleted when its hash matches.
    if (typeof error?.hash === 'string') return { hash: error.hash }
    throw new WorkflowEditError('unsafe', error?.message ?? String(error))
  }
}

/**
 * Validate a template body and serialize it exactly as it will be stored.
 * @returns `{ body, document }`.
 * @throws WorkflowEditError(`invalid`) with every reason.
 */
export function serializeTemplate(name, raw) {
  const { document, errors } = canonicalTemplateDocument(raw)
  if (document === null || errors.length > 0) throw new WorkflowEditError('invalid', `workflow "${name}" has fields the editor cannot store`, errors)
  const { template, errors: problems } = normalizeWorkflowTemplate(document, name)
  if (template === null) throw new WorkflowEditError('invalid', `workflow "${name}" is invalid`, problems)
  const body = `${JSON.stringify(document, null, 2)}\n`
  if (Buffer.byteLength(body, 'utf8') > MAX_TEMPLATE_BYTES) throw new WorkflowEditError('invalid', `workflow "${name}" is larger than ${MAX_TEMPLATE_BYTES} bytes`)
  return { body, document }
}

/**
 * Create or replace one project template.
 * @param options - `{ artifactRoot, name, template, expectedHash }`;
 *   `expectedHash: null` creates (the file must not exist), a hash updates.
 * @returns `{ name, path, hash, created }`.
 * @throws WorkflowEditError.
 */
export async function saveWorkflowTemplate({ artifactRoot, name, template, expectedHash = null }) {
  checkName(name)
  checkHash(expectedHash)
  const { body } = serializeTemplate(name, template)
  const dir = await workflowsDir(artifactRoot)
  const path = workflowTemplatePath(artifactRoot, name)
  const current = await currentFile(path)
  if (expectedHash === null && current !== null) throw new WorkflowEditError('conflict', `workflow "${name}" already exists; reload the library and edit it instead`)
  if (expectedHash !== null && current === null) throw new WorkflowEditError('conflict', `workflow "${name}" no longer exists; reload the library`)
  if (expectedHash !== null && current.hash !== expectedHash) throw new WorkflowEditError('conflict', `workflow "${name}" was changed elsewhere; reload the library before saving`)
  const temporary = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  await writeFile(temporary, body, { encoding: 'utf8', flag: 'wx' })
  try {
    if (expectedHash === null) {
      // link() never overwrites: a file created since the check makes it fail.
      try {
        await link(temporary, path)
      } catch (error) {
        if (error?.code === 'EEXIST') throw new WorkflowEditError('conflict', `workflow "${name}" already exists; reload the library and edit it instead`)
        // File systems without hard links: an exclusive create still never clobbers.
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'].includes(error?.code)) throw error
        try {
          await writeFile(path, body, { encoding: 'utf8', flag: 'wx' })
        } catch (fallback) {
          if (fallback?.code === 'EEXIST') throw new WorkflowEditError('conflict', `workflow "${name}" already exists; reload the library and edit it instead`)
          throw fallback
        }
      }
    } else {
      await rename(temporary, path)
    }
  } finally {
    await unlink(temporary).catch(() => {})
  }
  return { name, path, hash: templateBodyHash(body), created: expectedHash === null }
}

/**
 * Delete one project template whose content still matches `expectedHash`.
 * @returns `{ name, path, deleted: true }`.
 * @throws WorkflowEditError.
 */
export async function deleteWorkflowTemplate({ artifactRoot, name, expectedHash }) {
  checkName(name)
  checkHash(expectedHash)
  if (expectedHash === null) throw new WorkflowEditError('invalid', 'deleting a template requires the expectedHash the catalogue returned')
  await workflowsDir(artifactRoot)
  const path = workflowTemplatePath(artifactRoot, name)
  const current = await currentFile(path)
  if (current === null) throw new WorkflowEditError('not_found', `workflow "${name}" does not exist`)
  if (current.hash !== expectedHash) throw new WorkflowEditError('conflict', `workflow "${name}" was changed elsewhere; reload the library before deleting`)
  await unlink(path)
  return { name, path, deleted: true }
}
