/**
 * Verification command normalization shared by gitVerify, the content cache,
 * and the integration gate. Kept dependency-free so both the git layer and the
 * cache layer can import it without a cycle.
 */

/** Coerce a value to text without ever throwing. */
function textOf(value, fallback = '') {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback
}

/**
 * Normalize one verify command entry.
 *
 * Strings keep their original shape for backward compatibility. Object entries
 * are the extension point for per-command timeouts and expected failures.
 * @param entry - string or `{ command, timeoutSeconds?, allowedFailure? }`.
 * @returns `{ command, timeoutSeconds?, allowedFailure? }`, or null when empty.
 */
function normalizeVerifyEntry(entry) {
  if (typeof entry === 'string') {
    const command = entry.trim()
    return command.length === 0 ? null : { command }
  }
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null
  const command = textOf(entry.command).trim()
  if (command.length === 0) return null
  const normalized = { command }
  if (Number.isFinite(entry.timeoutSeconds) && entry.timeoutSeconds > 0) normalized.timeoutSeconds = entry.timeoutSeconds
  if (entry.allowedFailure === true) normalized.allowedFailure = true
  return normalized
}

/**
 * Normalize and de-duplicate verify commands.
 *
 * Only surrounding whitespace is trimmed: collapsing inner whitespace would
 * change shell semantics inside quotes. The first occurrence wins, so results
 * stay in first-appearance order.
 * @param commands - strings or command objects.
 * @returns normalized entries.
 */
export function normalizeVerifyCommands(commands) {
  if (!Array.isArray(commands)) return []
  const seen = new Set()
  const normalized = []
  for (const entry of commands) {
    const command = normalizeVerifyEntry(entry)
    if (command === null || seen.has(command.command)) continue
    seen.add(command.command)
    normalized.push(command)
  }
  return normalized
}
