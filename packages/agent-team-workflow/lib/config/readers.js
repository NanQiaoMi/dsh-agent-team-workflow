/**
 * Raw config readers: range clamps and shape checks used by `resolveSettings`.
 *
 * Split out of `lib/config.js` (docs/45 H1); import through that barrel.
 */

export function clampInt(value, fallback, min, max) {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed)) return fallback
  const rounded = Math.trunc(parsed)
  if (rounded < min) return min
  if (rounded > max) return max
  return rounded
}

/**
 * Keep config-level workflow templates as plain JSON (validated when used, by
 * `normalizeWorkflowTemplate`): kebab-case names, at most 32, each at most 32 KB.
 */
export function readWorkflows(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const out = {}
  for (const [rawName, raw] of Object.entries(value)) {
    const name = String(rawName).trim()
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 40) continue
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    let copy
    try {
      const body = JSON.stringify(raw)
      if (body.length > 32 * 1024) continue
      copy = JSON.parse(body)
    } catch {
      continue
    }
    out[name] = copy
    if (Object.keys(out).length >= 32) break
  }
  return out
}

export function readHooks(value) {
  const safe = { taskCreated: [], taskCompleted: [], teammateIdle: [] }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return safe
  for (const event of Object.keys(safe)) {
    const handlers = Array.isArray(value[event]) ? value[event] : []
    for (const handler of handlers) {
      const command = readString(handler?.command, '', 4000)
      if (command.length === 0) continue
      const entry = { command }
      if (Number.isInteger(handler?.timeoutMs)) entry.timeoutMs = handler.timeoutMs
      const cwd = readString(handler?.cwd, '', 1024)
      if (cwd.length > 0) entry.cwd = cwd
      safe[event].push(entry)
      if (safe[event].length >= 8) break
    }
  }
  return safe
}

export function readRoles(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const roles = {}
  for (const [rawName, rawRole] of Object.entries(value)) {
    const name = String(rawName).trim().toLowerCase()
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) continue
    if (rawRole === null || typeof rawRole !== 'object') continue
    const role = {}
    const provider = readString(rawRole.provider, '', 200)
    if (provider.length > 0) role.provider = provider
    const llmProvider = readString(rawRole.llmProvider, '', 200)
    if (llmProvider.length > 0) role.llmProvider = llmProvider
    const model = readString(rawRole.model, '', 200)
    if (model.length > 0) role.model = model
    const thinking = readString(rawRole.thinking, '', 16).toLowerCase()
    if (['off', 'low', 'medium', 'high', 'max', 'inherit'].includes(thinking)) role.thinking = thinking
    if (rawRole.maxTokens !== undefined && rawRole.maxTokens !== null) {
      const parsedTokens = Number.isInteger(rawRole.maxTokens) ? rawRole.maxTokens : Number.parseInt(String(rawRole.maxTokens), 10)
      if (Number.isFinite(parsedTokens) && parsedTokens > 0) role.maxTokens = Math.min(1_000_000, Math.max(256, Math.trunc(parsedTokens)))
    }
    const prompt = readString(rawRole.prompt, '', 4000)
    if (prompt.length > 0) role.prompt = prompt
    if (Array.isArray(rawRole.deny)) {
      const deny = normalizeToolPolicyList(rawRole.deny)
      if (deny.length > 0) role.deny = deny
    }
    if (Array.isArray(rawRole.allow)) {
      const allow = normalizeToolPolicyList(rawRole.allow)
      if (allow.length > 0) role.allow = allow
    }
    if (rawRole.readOnly === true) role.readOnly = true
    if (Object.keys(role).length > 0) roles[name] = role
    if (Object.keys(roles).length >= 32) break
  }
  return roles
}

/**
 * Normalize one role's tool-policy list to `tool` or `tool:action` entries.
 * @param value - raw array from the role config.
 * @returns deduplicated, bounded entries.
 */
function normalizeToolPolicyList(value) {
  if (!Array.isArray(value)) return []
  const entries = value
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => /^[a-z_]+(:[a-z_]+)?$/.test(entry))
  return [...new Set(entries)].slice(0, 64)
}

/** Normalize one command setting; strings keep their legacy shape. */
function readCommandEntry(entry) {
  if (typeof entry === 'string') {
    const command = entry.trim()
    return command.length > 0 ? command : null
  }
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null
  const command = typeof entry.command === 'string' ? entry.command.trim() : ''
  if (command.length === 0) return null
  const normalized = { command }
  if (Number.isFinite(entry.timeoutSeconds) && entry.timeoutSeconds > 0) {
    normalized.timeoutSeconds = Math.min(3600, Math.max(1, Math.trunc(entry.timeoutSeconds)))
  }
  if (entry.allowedFailure === true) normalized.allowedFailure = true
  return normalized
}

export function readCommands(value) {
  if (!Array.isArray(value)) return []
  return value.map(readCommandEntry).filter((entry) => entry !== null).slice(0, 16)
}

/** @returns one of 'off' | 'serial' | 'parallel' (booleans kept for compat). */
export function readWorktreeMode(value) {
  if (value === true) return 'parallel'
  if (value === false || value === undefined) return 'off'
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (text === 'parallel' || text === 'serial' || text === 'off') return text
  return 'off'
}

export function readBool(value, fallback) {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return fallback
}

export function readString(value, fallback, maxLength = 4096) {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (trimmed.length === 0) return fallback
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed
}

/**
 * Resolve raw Loader config into effective settings.
 * @param raw - raw `config` object from the plugin row.
 * @returns frozen effective settings.
 */
