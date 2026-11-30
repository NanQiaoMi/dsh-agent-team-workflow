/**
 * Host-local tool presentation (docs/02 §A, v2.6 PR-4).
 *
 * `presentCall` / `presentResult` only feed the Host's own tool cards; the Web
 * client never reads them. Every presenter therefore stays cheap and total:
 * it is called with whatever the Host recorded, returns the documented
 * `ToolCallView` / `ToolResultView` tagged union, and must never throw — the
 * caller in `wrapToolDefinitions` also catches, so a malformed argument shape
 * degrades to the generic card instead of failing a tool call.
 *
 * Enabled by `settings.richToolPresentation` (default false until Probe-2 is
 * confirmed in a live DSH Desktop session; see docs/evidence/dsh-capability-probes.md).
 */

/** Maximum characters of one title fragment. */
const TITLE_LIMIT = 80

/** @returns trimmed text for any scalar, or ''. */
function textOf(value) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/** @returns a bounded title fragment. */
function clip(value) {
  const text = textOf(value)
  return text.length > TITLE_LIMIT ? `${text.slice(0, TITLE_LIMIT - 1)}…` : text
}

/** @returns the length of an array argument, or null. */
function countOf(value) {
  return Array.isArray(value) ? value.length : null
}

/** @returns the item id carried by a tool argument or result. */
function itemIdOf(value) {
  return clip(value?.item_id ?? value?.itemId ?? value?.id)
}

/** @returns the result payload (Host may wrap it, or pass the value directly). */
function valueOf(result) {
  if (result === null || typeof result !== 'object') return result
  if (result.value !== undefined) return result.value
  return result
}

/** @returns a generic call card, or undefined when the title would be empty. */
function callCard(title, kind, rawInput = undefined) {
  const clean = clip(title)
  if (clean.length === 0) return undefined
  return {
    card: 'generic',
    title: clean,
    ...(kind === undefined ? {} : { kind }),
    ...(rawInput === undefined ? {} : { rawInput }),
  }
}

/** @returns a generic result card, or undefined when the title would be empty. */
function resultCard(title) {
  const clean = clip(title)
  if (clean.length === 0) return undefined
  return { card: 'generic', title: clean }
}

/** @returns `" · n items"` when the count is known, else ''. */
function items(count) {
  return count === null ? '' : ` · ${count} item${count === 1 ? '' : 's'}`
}

/** @returns the presenter pair for one tool name, or null. */
export function presenterFor(toolName) {
  const presenter = PRESENTERS[toolName]
  return presenter === undefined ? null : presenter
}

/**
 * Tool name → `{ call(args), result(args, result) }`.
 * Each side returns a view or undefined (the Host then renders its generic card).
 */
const PRESENTERS = Object.freeze({
  team_flow_plan: {
    call: (args) => callCard(`Plan${items(countOf(args?.items))}`, 'other'),
    result: (_args, result) => {
      const value = valueOf(result)
      const runId = clip(value?.run_id ?? value?.runId)
      return resultCard(runId.length > 0 ? `Plan · ${runId}` : 'Plan created')
    },
  },
  team_flow_status: {
    call: (args) => callCard(`Status${clip(args?.scope) === '' ? '' : ` · ${clip(args.scope)}`}`, 'read'),
    result: (_args, result) => {
      const value = valueOf(result)
      const rev = Number.isInteger(value?.rev) ? value.rev : null
      return resultCard(`Status${rev === null ? '' : ` · rev ${rev}`}${items(countOf(value?.items))}`)
    },
  },
  team_flow_report: {
    call: (args) => {
      const id = itemIdOf(args)
      return callCard(`Report${id === '' ? '' : ` ${id}`}${items(countOf(args?.files))}`, 'edit')
    },
    result: (args, result) => {
      const value = valueOf(result)
      const id = itemIdOf(args) || itemIdOf(value)
      const status = clip(value?.status)
      return resultCard(`Report${id === '' ? '' : ` ${id}`}${status === '' ? '' : ` · ${status}`}`)
    },
  },
  team_flow_review_submit: {
    call: (args) => {
      const id = itemIdOf(args)
      const verdict = clip(args?.verdict)
      return callCard(`Review${id === '' ? '' : ` ${id}`}${verdict === '' ? '' : ` · ${verdict}`}`, 'read')
    },
    result: (_args, result) => {
      const value = valueOf(result)
      return resultCard(`Review${value?.verdict === undefined ? '' : ` · ${clip(value.verdict)}`}${value?.rework_required === true ? ' · changes requested' : ''}`)
    },
  },
  team_flow_gate: {
    call: (args) => {
      const id = itemIdOf(args)
      return callCard(`Gate${id === '' ? '' : ` ${id}`}`, 'other')
    },
    result: (args, result) => {
      const value = valueOf(result)
      const ok = value?.ok === true || value?.gate?.ok === true
      return resultCard(`Gate${itemIdOf(args) === '' ? '' : ` ${itemIdOf(args)}`} · ${ok ? 'pass' : 'blocked'}`)
    },
  },
  team_flow_git: {
    call: (args) => {
      const action = clip(args?.action)
      return callCard(`Git${action === '' ? '' : ` · ${action}`}`, 'execute')
    },
    result: (_args, result) => {
      const value = valueOf(result)
      return resultCard(`Git · ${value?.ok === false ? 'failed' : 'done'}`)
    },
  },
})

/**
 * Attach presenters to one tool definition.
 * Unknown tools and a disabled switch return the definition unchanged.
 * @param definition - a ToolDefinition-compatible object.
 * @param enabled - `settings.richToolPresentation === true`.
 * @returns the definition, possibly with `presentCall` / `presentResult`.
 */
export function withPresentation(definition, enabled) {
  if (enabled !== true) return definition
  const presenter = presenterFor(definition.name)
  if (presenter === null) return definition
  return {
    ...definition,
    ...(definition.presentCall === undefined
      ? {
          presentCall: (args) => {
            try {
              return presenter.call(args)
            } catch {
              return undefined
            }
          },
        }
      : {}),
    ...(definition.presentResult === undefined
      ? {
          presentResult: (args, result) => {
            try {
              return presenter.result(args, result)
            } catch {
              return undefined
            }
          },
        }
      : {}),
  }
}
