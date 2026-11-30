/**
 * Phase 1 P0 Regression Suite — Worktree Briefs, Rework Auto-Commit/Verify,
 * needs_review Merge, Sync/Reopen Recovery, Gate Lock Release, and Integration Loop.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveSettings } from '../lib/config.js'
import { createOrchestrator } from '../lib/orchestrator.js'
import { createStore } from '../lib/store.js'
import { buildTools } from '../lib/tools.js'
import { bridgeTeam } from './support/team-bridge.mjs'

function realExec(file, args, options = {}) {
  return new Promise((resolvePromise) => {
    execFile(
      file,
      args,
      { cwd: options.cwd, timeout: options.timeout ?? 60_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const exitCode = error === null || error === undefined ? 0 : Number.isInteger(error.code) ? error.code : 1
        resolvePromise({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      },
    )
  })
}

async function gitRun(cwd, args) {
  const result = await realExec('git', args, { cwd })
  assert.equal(result.exitCode, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

async function withRepo(fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'atw-phase1-')))
  const repo = join(dir, 'repo')
  const remote = join(dir, 'remote.git')
  try {
    await mkdir(repo)
    await gitRun(dir, ['init', '-q', '-b', 'main', 'repo'])
    await gitRun(repo, ['config', 'user.email', 'agentteam@example.test'])
    await gitRun(repo, ['config', 'user.name', 'Agent Team'])
    await gitRun(repo, ['config', 'commit.gpgsign', 'false'])
    await writeFile(join(repo, 'README.md'), '# demo\n')
    await writeFile(join(repo, '.gitignore'), '.dsh-state\n.dsh-artifacts\n.agentteam/\n')
    await gitRun(repo, ['add', 'README.md', '.gitignore'])
    await gitRun(repo, ['commit', '-q', '-m', 'initial commit'])
    await gitRun(dir, ['init', '-q', '--bare', 'remote.git'])
    await gitRun(repo, ['remote', 'add', 'origin', remote])
    await gitRun(repo, ['push', '-q', '-u', 'origin', 'main'])
    return await fn({ dir, repo, remote })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function createHarness(cwd, customMembers = []) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const defaultMembers = [
    { name: 'lead', role: 'lead', id: lead.id, status: 'running' },
    { name: 'worker1', role: 'worker', id: 'session-w1', status: 'running' },
    { name: 'worker2', role: 'worker', id: 'session-w2', status: 'running' },
    { name: 'reviewer1', role: 'reviewer', id: 'session-r1', status: 'running' },
  ]
  const members = customMembers.length > 0 ? customMembers : defaultMembers
  const messages = []
  const tasks = []
  let taskNumber = 0

  const agentTeams = {
    tryMembership(agent) {
      const member = members.find((candidate) => candidate.id === agent.id)
      if (!member) return undefined
      return { root: lead, id: agent.id, name: member.name, role: member.role }
    },
    membership(agent) {
      const res = agentTeams.tryMembership(agent)
      if (!res) throw new Error('not a team member')
      return res
    },
    listMembers() {
      return members.map((m) => ({ ...m, diagnostics: [] }))
    },
    async sendMessage(caller, request) {
      messages.push({
        from: caller.id,
        target: request.target,
        text: request.content[0]?.text ?? '',
      })
      return { messageId: `msg-${messages.length}` }
    },
    async createTask(caller, request) {
      taskNumber += 1
      const task = {
        id: `task-${taskNumber}`,
        revision: 1,
        subject: request.subject,
        description: request.description,
        status: 'pending',
        blockedBy: [...(request.blockedBy ?? [])],
        writeScopes: [...(request.writeScopes ?? [])],
      }
      tasks.push(task)
      return task
    },
    getTask(caller, taskId) {
      const task = tasks.find((t) => t.id === taskId)
      if (!task) throw new Error(`Task ${taskId} not found`)
      return { ...task }
    },
    async updateTask(caller, request) {
      const task = tasks.find((t) => t.id === request.taskId)
      if (!task) throw new Error(`Task ${request.taskId} not found`)
      if (request.expectedRevision !== undefined && task.revision !== request.expectedRevision) {
        throw new Error('Revision mismatch')
      }
      task.revision += 1
      if (request.action === 'claim') task.status = 'in_progress'
      if (request.action === 'complete') task.status = 'completed'
      if (request.action === 'reopen') task.status = 'in_progress'
      return { ...task }
    },
  }

  const ctx = {
    agentTeams,
    agents: { list: () => [lead] },
    workingDirectory: { get: () => cwd },
    artifactsDir: () => join(cwd, '.dsh-artifacts'),
    logger: { warn: () => {}, debug: () => {} },
  }

  return {
    ctx: bridgeTeam(ctx),
    lead,
    worker1: { id: 'session-w1', session: { id: 'session-w1' } },
    worker2: { id: 'session-w2', session: { id: 'session-w2' } },
    reviewer1: { id: 'session-r1', session: { id: 'session-r1' } },
    members,
    messages,
    tasks,
  }
}

test('NEW-1: team_flow_plan includes provisioned worktree path and branch in Wave 1 worker briefs', async () => {
  await withRepo(async ({ repo }) => {
    const harness = createHarness(repo)
    const settings = resolveSettings({
      gitEnabled: true,
      gitBaseBranch: 'main',
      worktreeIsolation: 'parallel',
      autoWorktree: true,
      autoStaff: false,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: '1.27.0' })
    const planTool = tools.find((t) => t.name === 'team_flow_plan')

    const res = await planTool.execute(
      {
        objective: 'Verify Wave 1 brief worktree injection',
        acceptance_criteria: ['Worker brief includes worktree path'],
        items: [
          {
            id: 'W1',
            subject: 'Implement A',
            owner: 'worker1',
            write_scopes: ['src/a.js'],
            reviewers: ['reviewer1'],
            definition_of_done: ['src/a.js created'],
          },
        ],
      },
      { agent: harness.lead },
    )

    const state = await store.readState(harness.lead)
    const wtPath = state.items[0].git.worktreePath
    const wtBranch = state.items[0].git.worktreeBranch
    assert.ok(wtPath && wtBranch, 'Wave 1 worktree should be provisioned')
    assert.equal(res.spawn.length, 1)
    assert.ok(
      res.spawn[0].prompt.includes(wtPath),
      `Wave 1 worker brief must include provisioned worktree path (${wtPath})`,
    )
    assert.ok(
      res.spawn[0].prompt.includes(wtBranch),
      `Wave 1 worker brief must include provisioned worktree branch (${wtBranch})`,
    )
  })
})

test('A2 & NEW-4: needs_review=false auto-merges worktree, provisions Wave 2, and prevents finalizing unmerged worktrees', async () => {
  await withRepo(async ({ repo }) => {
    const harness = createHarness(repo)
    const settings = resolveSettings({
      gitEnabled: true,
      gitBaseBranch: 'main',
      worktreeIsolation: 'parallel',
      lazyWorktreeProvision: true,
      autoWorktree: true,
      autoStaff: false,
      autoFinalize: true,
      autoOrchestrate: true,
      hostVerifyOnReport: false,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    const orchestrator = createOrchestrator({ ctx: harness.ctx, store, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: '1.27.0' })
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))

    await byName.team_flow_plan.execute(
      {
        objective: 'Test needs_review=false merge & lazy Wave 2 provisioning',
        acceptance_criteria: ['Both items merged'],
        items: [
          {
            id: 'W1',
            subject: 'Wave 1 self-approved item',
            owner: 'worker1',
            write_scopes: ['a.txt'],
            needs_review: false,
            definition_of_done: ['a.txt added'],
          },
          {
            id: 'W2',
            subject: 'Wave 2 dependent item',
            owner: 'worker2',
            write_scopes: ['b.txt'],
            blocked_by: ['W1'],
            needs_review: false,
            definition_of_done: ['b.txt added'],
          },
        ],
      },
      { agent: harness.lead },
    )

    let state = await store.readState(harness.lead)
    assert.ok(state.items[0].git?.worktreePath, 'W1 should be provisioned in Wave 1')
    assert.equal(state.items[1].git?.worktreePath ?? null, null, 'W2 should be deferred until W1 merges')

    await writeFile(join(state.items[0].git.worktreePath, 'a.txt'), 'hello A\n')
    await byName.team_flow_report.execute(
      {
        item_id: 'W1',
        summary: 'Added a.txt',
        files: ['a.txt'],
        commands: [{ command: 'echo ok', exit_code: 0 }],
        evidence: ['echo ok'],
      },
      { agent: harness.worker1 },
    )

    state = await store.readState(harness.lead)
    assert.equal(state.items[0].status, 'approved')
    assert.ok(state.items[0].git?.worktreeMergedAt, 'A2: needs_review=false must auto-merge worktree on report')
    assert.ok(state.items[1].git?.worktreePath, 'A2: Wave 2 worktree should be provisioned after W1 merges')

    // Now test NEW-4: if W2 is approved with an unmerged worktree (autoMergeWorktree off at report, then enabled on reconcile, or forced unmerged),
    // orchestrator merges it before finalizing instead of deleting an unmerged worktree.
    await writeFile(join(state.items[1].git.worktreePath, 'b.txt'), 'hello B\n')
    await byName.team_flow_report.execute(
      {
        item_id: 'W2',
        summary: 'Added b.txt',
        files: ['b.txt'],
        commands: [{ command: 'echo ok', exit_code: 0 }],
        evidence: ['echo ok'],
      },
      { agent: harness.worker2 },
    )
    // Simulate a missed merge on W2 before orchestrator reconcile
    await store.mutateState(harness.lead, (current) => {
      current.items[1].git.worktreeMergedAt = null
      return current
    })

    const rec = await orchestrator.reconcile(harness.lead, { force: true })
    assert.equal(rec.finalized, true)
    state = await store.readState(harness.lead)
    assert.ok(state.items[1].git?.worktreeMergedAt, 'NEW-4: orchestrator must merge approved unmerged worktree before auto-finalize')
    const mergedFiles = await gitRun(repo, ['ls-tree', '-r', '--name-only', state.git.branch])
    assert.ok(mergedFiles.includes('a.txt') && mergedFiles.includes('b.txt'))
  })
})

test('A1: team_flow_review_respond auto-commits rework, unions files, and refreshes hostVerified', async () => {
  await withRepo(async ({ repo }) => {
    const harness = createHarness(repo)
    const settings = resolveSettings({
      gitEnabled: true,
      gitBaseBranch: 'main',
      worktreeIsolation: 'parallel',
      autoWorktree: true,
      autoStaff: false,
      hostVerifyOnReport: true,
      gitVerifyCommands: ['test -f src/fix.js'],
    })
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: '1.27.0' })
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))

    await byName.team_flow_plan.execute(
      {
        objective: 'Verify review_respond auto-commit and hostVerified refresh',
        acceptance_criteria: ['Rework committed and verified'],
        items: [
          {
            id: 'W1',
            subject: 'Build feature',
            owner: 'worker1',
            write_scopes: ['src/'],
            reviewers: ['reviewer1'],
            definition_of_done: ['src/main.js and src/fix.js exist'],
          },
        ],
      },
      { agent: harness.lead },
    )

    let state = await store.readState(harness.lead)
    const wtPath = state.items[0].git.worktreePath
    await mkdir(join(wtPath, 'src'), { recursive: true })
    await writeFile(join(wtPath, 'src/main.js'), 'export const x = 1\n')
    await writeFile(join(wtPath, 'src/fix.js'), 'export const y = 1\n')

    await byName.team_flow_report.execute(
      {
        item_id: 'W1',
        summary: 'Initial impl',
        files: ['src/main.js'],
        commands: [{ command: 'echo ok', exit_code: 0 }],
        evidence: ['created main.js'],
      },
      { agent: harness.worker1 },
    )
    const round1Sha = (await store.readState(harness.lead)).items[0].report.hostVerified.sha

    await byName.team_flow_review_submit.execute(
      {
        item_id: 'W1',
        verdict: 'request_changes',
        summary: 'Add fix helper',
        findings: [{ id: 'F1', severity: 'major', file: 'src/fix.js', claim: 'fix.js needs export y = 2' }],
        evidence_checked: ['read src/fix.js'],
      },
      { agent: harness.reviewer1 },
    )

    await writeFile(join(wtPath, 'src/fix.js'), 'export const y = 2\n')
    await writeFile(join(wtPath, 'src/extra.js'), 'export const z = 3\n')

    await byName.team_flow_review_respond.execute(
      {
        item_id: 'W1',
        responses: [{ finding_id: 'F1', state: 'fixed', evidence: 'updated fix.js and added extra.js' }],
      },
      { agent: harness.worker1 },
    )

    state = await store.readState(harness.lead)
    const item = state.items[0]
    assert.ok(item.git.lastAutoCommitSha && item.git.lastAutoCommitSha !== round1Sha, 'rework should be auto-committed')
    assert.equal(item.git.autoCommitCount, 2)
    assert.ok(item.report.files.includes('src/extra.js'), 'newly auto-committed rework file must union into report.files')
    assert.equal(item.report.hostVerified.sha, item.git.lastAutoCommitSha, 'hostVerified.sha must match latest auto-commit')
    assert.equal(item.report.hostVerified.ok, true)
    assert.equal(await gitRun(wtPath, ['status', '--porcelain']), '')
  })
})

test('A3 & A4: worktree_sync clears error & retries merge; reopen clears stale merge fields', async () => {
  await withRepo(async ({ repo }) => {
    const harness = createHarness(repo)
    const settings = resolveSettings({
      gitEnabled: true,
      gitBaseBranch: 'main',
      worktreeIsolation: 'parallel',
      lazyWorktreeProvision: true,
      autoWorktree: true,
      autoStaff: false,
      hostVerifyOnReport: false,
    })
    const store = createStore({ ctx: harness.ctx, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store, version: '1.27.0' })
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))

    await byName.team_flow_plan.execute(
      {
        objective: 'Test worktree_sync retry merge and reopen reset',
        acceptance_criteria: ['Conflict resolved and reopen clean'],
        items: [
          {
            id: 'W1',
            subject: 'Edit README',
            owner: 'worker1',
            write_scopes: ['README.md'],
            reviewers: ['reviewer1'],
            definition_of_done: ['README updated'],
          },
          {
            id: 'W2',
            subject: 'Wave 2 follow-up',
            owner: 'worker2',
            write_scopes: ['w2.txt'],
            blocked_by: ['W1'],
            reviewers: ['reviewer1'],
            definition_of_done: ['w2.txt added'],
          },
        ],
      },
      { agent: harness.lead },
    )

    let state = await store.readState(harness.lead)
    const wt1 = state.items[0].git.worktreePath
    // Advance runBranch with a conflicting change on README.md
    await gitRun(repo, ['checkout', state.git.branch])
    await writeFile(join(repo, 'README.md'), '# conflict from runBranch\n')
    await gitRun(repo, ['add', 'README.md'])
    await gitRun(repo, ['commit', '-q', '-m', 'runBranch edit'])
    await gitRun(repo, ['checkout', 'main'])

    await writeFile(join(wt1, 'README.md'), '# worker1 edit\n')
    await byName.team_flow_report.execute(
      {
        item_id: 'W1',
        summary: 'Edited README',
        files: ['README.md'],
        commands: [{ command: 'echo ok', exit_code: 0 }],
        evidence: ['ok'],
      },
      { agent: harness.worker1 },
    )
    await byName.team_flow_review_submit.execute(
      {
        item_id: 'W1',
        verdict: 'approve',
        summary: 'Looks good',
        evidence_checked: ['read README.md'],
      },
      { agent: harness.reviewer1 },
    )

    state = await store.readState(harness.lead)
    assert.ok(state.items[0].git.worktreeMergeError, 'conflict should set worktreeMergeError')
    assert.equal(state.items[0].git.worktreeMergedAt ?? null, null)

    // Worker resolves conflict via worktree_sync + manual merge commit
    const syncConflict = await byName.team_flow_git.execute(
      { action: 'worktree_sync', item_id: 'W1' },
      { agent: harness.worker1 },
    )
    assert.equal(syncConflict.conflict, true)
    await writeFile(join(wt1, 'README.md'), '# merged edit\n')
    await gitRun(wt1, ['add', 'README.md'])
    await gitRun(wt1, ['commit', '-q', '--no-edit'])

    const syncResolved = await byName.team_flow_git.execute(
      { action: 'worktree_sync', item_id: 'W1' },
      { agent: harness.worker1 },
    )
    assert.equal(syncResolved.conflict, false)
    assert.equal(syncResolved.merge_retried, true)
    assert.equal(syncResolved.merge_ok, true)

    state = await store.readState(harness.lead)
    assert.equal(state.items[0].git.worktreeMergeError, null, 'A3: worktreeMergeError must be cleared after sync')
    assert.ok(state.items[0].git.worktreeMergedAt, 'A3: approved item must retry merge after sync')
    assert.ok(state.items[1].git?.worktreePath, 'A3: Wave 2 worktree must be provisioned after retry merge')

    // A4: reopen clears merge fields
    await byName.team_flow_repair.execute(
      { action: 'reopen', item_id: 'W1', reason: 'Need another pass' },
      { agent: harness.lead },
    )
    state = await store.readState(harness.lead)
    assert.equal(state.items[0].git.worktreeMergedAt, null, 'A4: reopen must clear worktreeMergedAt')
    assert.equal(state.items[0].git.worktreeMergeSha, null, 'A4: reopen must clear worktreeMergeSha')
    assert.equal(state.items[0].git.worktreeMergeError, null, 'A4: reopen must clear worktreeMergeError')
  })
})

test('NEW-2 & A6: orchestrator stops integration-fail loop and team_flow_gate releases lock during runIntegrationVerify', async () => {
  await withRepo(async ({ repo }) => {
    const harness = createHarness(repo)
    const settings = resolveSettings({
      gitEnabled: true,
      gitBaseBranch: 'main',
      worktreeIsolation: 'off',
      autoFinalize: true,
      autoOrchestrate: true,
      autoStaff: false,
      integrationVerifyCommands: ['node -e "process.exit(1)"'],
    })
    const realStore = createStore({ ctx: harness.ctx, settings })
    let inLock = false
    let lockHeldDuringGate = false
    const spyStore = {
      ...realStore,
      async mutateState(agent, fn) {
        inLock = true
        try {
          return await realStore.mutateState(agent, fn)
        } finally {
          inLock = false
        }
      },
    }

    const orchestrator = createOrchestrator({ ctx: harness.ctx, store: realStore, settings })
    const tools = buildTools({ ctx: harness.ctx, settings, store: spyStore, version: '1.27.0' })
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))

    await byName.team_flow_plan.execute(
      {
        objective: 'Test integration gate loop and lock release',
        acceptance_criteria: ['Integration verified'],
        items: [
          {
            id: 'W1',
            subject: 'Quick fix',
            owner: 'worker1',
            write_scopes: ['README.md'],
            needs_review: false,
            definition_of_done: ['done'],
          },
        ],
      },
      { agent: harness.lead },
    )
    await byName.team_flow_report.execute(
      {
        item_id: 'W1',
        summary: 'Done',
        files: ['README.md'],
        commands: [{ command: 'echo ok', exit_code: 0 }],
        evidence: ['ok'],
      },
      { agent: harness.worker1 },
    )

    // First orchestrator reconcile runs integration verify and fails
    const r1 = await orchestrator.reconcile(harness.lead, { force: true })
    assert.equal(r1.integrationFailed, true)
    assert.equal(r1.skippedDuplicate, undefined)
    const msgCountAfterFirst = harness.messages.filter((m) => m.text.includes('[INTEGRATION_GATE_FAILED]')).length
    assert.equal(msgCountAfterFirst, 1)

    // Second reconcile with unchanged SHA and items MUST skip without re-running or spamming Lead
    const r2 = await orchestrator.reconcile(harness.lead, { force: true })
    assert.equal(r2.integrationFailed, true)
    assert.equal(r2.skippedDuplicate, true)
    const msgCountAfterSecond = harness.messages.filter((m) => m.text.includes('[INTEGRATION_GATE_FAILED]')).length
    assert.equal(msgCountAfterSecond, 1, 'NEW-2: must not spam Lead again on unchanged SHA')

    // Verify A6: set integrationVerifyCommands to check `inLock` indirectly by checking a marker file or timing?
    // Better: use `realStore` vs `spyStore` with a command that calls a host file, or update settings to a passing command and verify `inLock === false` during execution via a counter?
    // Since integrationVerifyCommands spawns a shell, we check via state: we can verify `spyStore` is not inside `mutateState` when `runIntegrationVerify` runs by hooking `ctx.workingDirectory.get`?
    // Even simpler: `team_flow_gate` reads `store.workingDir(agent)` right before calling `runIntegrationVerify`!
    const origWorkingDir = spyStore.workingDir.bind(spyStore)
    spyStore.workingDir = (agent) => {
      if (inLock) lockHeldDuringGate = true
      return origWorkingDir(agent)
    }
    await realStore.mutateState(harness.lead, (current) => {
      current.settings.integrationVerifyCommands = ['echo ok']
      return current
    })
    const gateRes = await byName.team_flow_gate.execute({ finalize: true }, { agent: harness.lead })
    assert.equal(gateRes.finalized, true)
    assert.equal(lockHeldDuringGate, false, 'A6: team_flow_gate must release state lock before calling runIntegrationVerify')
  })
})
