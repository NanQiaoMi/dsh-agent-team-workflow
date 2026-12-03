/**
 * Small text helpers shared by the protocol renderers.
 *
 * Split out of `lib/protocol.js` (docs/45 H2); import through that barrel.
 */

/** @returns `value` clipped to `max` characters with an ellipsis. */
export function clipText(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** @returns a bullet list, or one placeholder line when empty. */
export function bullets(values, empty = '(none)') {
  if (!Array.isArray(values) || values.length === 0) return `- ${empty}`
  return values.map((value) => `- ${value}`).join('\n')
}
