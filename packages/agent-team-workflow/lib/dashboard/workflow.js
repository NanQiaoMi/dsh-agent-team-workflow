/**
 * Run workflow progress for the board (docs/44 W3, ADR-035).
 *
 * When a run was planned through a custom workflow template, `state.workflow`
 * holds the frozen template and every expanded item carries `workflowStage`.
 * This module folds them into a pipeline view: one column per stage (with
 * how many parent items reached each status there) and one row per parent
 * item (its status at every stage). Pure and total: malformed input yields
 * null, never a throw.
 */

import { isRecord, normalizeItemStatus, recordList, textOf } from './shared.js'

/** Most parent rows sent to the board (a plan has at most 64 items anyway). */
export const MAX_WORKFLOW_PARENTS = 32
const MAX_STAGES = 8
const STATUSES = ['pending', 'running', 'in_review', 'changes_requested', 'approved', 'escalated']

const short = (value, max) => textOf(value).trim().slice(0, max)

/** @returns one template stage reduced to what the board draws. */
function stageView(stage) {
  return {
    id: short(stage.id, 16),
    title: short(stage.title, 60) || short(stage.id, 16),
    role: short(stage.role, 40) || 'implementer',
    gate: short(stage.gate, 16) || 'peer-review',
    dependsOn: (Array.isArray(stage.dependsOn) ? stage.dependsOn : []).map((dep) => short(dep, 16)).filter(Boolean).slice(0, MAX_STAGES),
  }
}

/**
 * Build the board's workflow block.
 * @param state - the blackboard run.
 * @returns `{ name, source, description, stages, parents, truncated }` or null
 *   when the run did not use a template.
 */
export function buildRunWorkflow(state) {
  if (!isRecord(state) || !isRecord(state.workflow) || !isRecord(state.workflow.template)) return null
  const template = state.workflow.template
  const stages = recordList(template.stages).slice(0, MAX_STAGES).map(stageView).filter((stage) => stage.id.length > 0)
  if (stages.length === 0) return null
  const known = new Set(stages.map((stage) => stage.id))
  const counts = Object.fromEntries(stages.map((stage) => [stage.id, Object.fromEntries(STATUSES.map((status) => [status, 0]))]))
  const parents = new Map()
  for (const item of recordList(state.items)) {
    const tag = item.workflowStage
    if (!isRecord(tag) || !known.has(tag.stage)) continue
    const parent = short(tag.parent, 80)
    if (parent.length === 0) continue
    const status = normalizeItemStatus(item, null)
    counts[tag.stage][status] += 1
    if (!parents.has(parent)) parents.set(parent, { id: parent, subject: '', stages: {} })
    const row = parents.get(parent)
    row.stages[tag.stage] = { status, itemId: short(item.id, 120), owner: short(item.owner, 40) || null }
    // Item subjects read "<stage title>: <parent subject>"; keep the parent part.
    if (row.subject.length === 0) {
      const subject = textOf(item.subject)
      const cut = subject.indexOf(': ')
      row.subject = (cut >= 0 ? subject.slice(cut + 2) : subject).trim().slice(0, 200)
    }
  }
  const rows = [...parents.values()]
  for (const row of rows) {
    const done = stages.filter((stage) => row.stages[stage.id]?.status === 'approved').length
    row.done = done
    row.current = stages.find((stage) => row.stages[stage.id] !== undefined && row.stages[stage.id].status !== 'approved')?.id ?? null
  }
  return {
    name: short(state.workflow.name ?? template.name, 40),
    source: state.workflow.source === 'project' ? 'project' : 'config',
    description: short(template.description, 400),
    stages: stages.map((stage) => ({ ...stage, counts: counts[stage.id] })),
    parents: rows.slice(0, MAX_WORKFLOW_PARENTS),
    truncated: rows.length > MAX_WORKFLOW_PARENTS,
  }
}
