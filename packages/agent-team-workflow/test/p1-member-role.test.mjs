/**
 * P1: one role resolver for prompt policy, tool matrix and thinking routing.
 * The subagent runtime reports every member as `teammate`; the board decides.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveMemberRole } from '../lib/member-role.js'
import { selectThinkingPlan } from '../lib/thinking-plan.js'
import { resolveSettings } from '../lib/config.js'

const member = (name, role = 'teammate') => ({ name, role })
const STATE = {
  phase: 'executing',
  roleAssignments: {},
  items: [
    { id: 'fix', owner: 'worker-a', role: 'implementer', reviewers: ['reviewer'], status: 'running', reviews: [] },
    { id: 'add', owner: 'worker-b', role: 'implementer', reviewers: ['reviewer'], status: 'approved', reviews: [] },
    { id: 'docs', owner: 'worker-a', role: 'writer', reviewers: ['worker-b'], status: 'planned', reviews: [] },
  ],
}

test('the Lead and explicit assignments win', () => {
  assert.equal(resolveMemberRole(member('lead', 'lead'), STATE), 'lead')
  assert.equal(resolveMemberRole(member('reviewer'), { ...STATE, roleAssignments: { reviewer: 'security-reviewer' } }), 'security-reviewer')
})

test('owners take their items\' role; mixed roles collapse to implementer', () => {
  assert.equal(resolveMemberRole(member('worker-b'), STATE), 'implementer', 'an owner who also reviews stays an implementer')
  assert.equal(resolveMemberRole(member('worker-a'), STATE), 'implementer', 'implementer + writer collapses to implementer')
  const single = { items: [{ id: 'd', owner: 'scribe', role: 'writer', reviewers: [] }] }
  assert.equal(resolveMemberRole(member('scribe'), single), 'writer')
  const noRole = { items: [{ id: 'd', owner: 'w' }] }
  assert.equal(resolveMemberRole(member('w'), noRole), 'implementer')
})

test('a member who only reviews is a reviewer, including open review requests', () => {
  assert.equal(resolveMemberRole(member('reviewer'), STATE), 'reviewer')
  const requested = { items: [{ id: 'x', owner: 'w', reviewers: [], reviewRequests: [{ status: 'open', reviewer: 'peer' }] }] }
  assert.equal(resolveMemberRole(member('peer'), requested), 'reviewer')
  const closed = { items: [{ id: 'x', owner: 'w', reviewers: [], reviewRequests: [{ status: 'closed', reviewer: 'peer' }] }] }
  assert.equal(resolveMemberRole(member('peer'), closed), 'teammate')
})

test('without board information the runtime role or fallback is used', () => {
  assert.equal(resolveMemberRole(member('x'), null), 'teammate')
  assert.equal(resolveMemberRole(member('x'), null, { fallback: 'implementer' }), 'implementer')
  assert.equal(resolveMemberRole(member('x', 'reviewer'), null), 'reviewer', 'a Host-declared role is kept')
  assert.equal(resolveMemberRole(null, STATE), 'teammate')
})

test('thinking routing keeps an idle reviewer and a finished owner in their real roles', () => {
  const settings = resolveSettings({})
  const reviewerPlan = selectThinkingPlan({ membership: member('reviewer'), state: STATE, settings })
  assert.equal(reviewerPlan.role, 'reviewer', 'no pending review must not demote the reviewer to teammate')
  const finished = { ...STATE, items: STATE.items.filter((item) => item.owner === 'worker-b') }
  const ownerPlan = selectThinkingPlan({ membership: member('worker-b'), state: finished, settings })
  assert.equal(ownerPlan.role, 'implementer', 'an owner whose items are approved stays an implementer')
})
