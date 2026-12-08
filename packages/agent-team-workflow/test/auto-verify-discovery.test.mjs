/**
 * Track V2 (ADR-055): `autoDiscoverVerifyCommands` reversible switch,
 * whitelisted fail-closed probe (`lib/verify-discovery.js`), plan-time wiring
 * in `team_flow_plan`, host-verify reuse of frozen `state.settings`, and
 * `verifyCommandsSource` in `lib/dashboard/switches.js`.
 */

import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { DEFAULT_SETTINGS, resolveSettings, runSettings } from '../lib/config.js'
import { VERIFY_COMMAND_SOURCES, buildSwitchEffects } from '../lib/dashboard/switches.js'
import { runHostVerifyIfEnabled } from '../lib/host-verify.js'
import { createStore } from '../lib/store.js'
import { buildTools } from '../lib/tools.js'
import {
  WHITELISTED_VERIFY_COMMANDS,
  discoverVerifyCommands,
  isExecutableOnPath,
} from '../lib/verify-discovery.js'
import { bridgeTeam } from './support/team-bridge.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PATCH_PATH = join(HERE, '..', 'cordis.patch.yml')

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function writeFixture(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, content, 'utf8')
  }
}

function probeOnly(...names) {
  const allowed = new Set(names)
  return (binary) => allowed.has(binary)
}

function createHarness(cwd) {
  const lead = { id: 'session-lead', session: { id: 'session-lead' } }
  const members = [{ name: 'lead', role: 'lead', id: lead.id, status: 'running' }]
  const tasks = []
  const agentTeams = {
    tryMembership(agent) {
      const member = members.find((candidate) => candidate.id === agent.id)
      return member ? { root: lead, id: agent.id, name: member.name, role: member.role } : undefined
    },
    membership(agent) {
      const result = agentTeams.tryMembership(agent)
      if (!result) throw new Error('not a team member')
      return result
    },
    listMembers: () => members.map((member) => ({ ...member, diagnostics: [] })),
    async sendMessage() {
      return { messageId: 'msg' }
    },
    async createTask(caller, request) {
      const task = {
        id: `task-${tasks.length + 1}`,
        revision: 1,
        subject: request.subject,
        status: 'pending',
        blockedBy: [...(request.blockedBy ?? [])],
        writeScopes: [...(request.writeScopes ?? [])],
      }
      tasks.push(task)
      return { ...task, ready: true, writeScopeWarnings: [] }
    },
    getTask(caller, id) {
      const task = tasks.find((candidate) => candidate.id === id)
      if (!task) throw new Error(`task ${id} not found`)
      return { ...task, ready: true, writeScopeWarnings: [] }
    },
    async updateTask(caller, request) {
      const task = tasks.find((candidate) => candidate.id === request.taskId)
      task.revision += 1
      return { ...task, ready: true, writeScopeWarnings: [] }
    },
  }
  const ctx = {
    agentTeams,
    agents: { list: () => [lead], get: (id) => (id === lead.id ? lead : { id }) },
    workingDirectory: { get: () => cwd },
    logger: { warn: () => {}, debug: () => {} },
  }
  return { ctx: bridgeTeam(ctx), lead }
}

const PLAN_ITEMS = [
  {
    id: 'W1',
    subject: 'Fix parser edge case',
    owner: 'worker-a',
    reviewers: ['reviewer'],
    write_scopes: ['src/parser.py'],
    definition_of_done: ['tests pass'],
  },
]

async function runPlan(cwd, settingsInput, args = {}) {
  const harness = createHarness(cwd)
  const settings = resolveSettings(settingsInput)
  const store = createStore({ ctx: harness.ctx, settings })
  const tools = buildTools({ ctx: harness.ctx, settings, store, version: 'test' })
  const plan = tools.find((tool) => tool.name === 'team_flow_plan')
  const result = await plan.execute(
    { objective: 'Verify auto discovery', acceptance_criteria: ['Tests pass'], items: PLAN_ITEMS, ...args },
    { agent: harness.lead, signal: new AbortController().signal },
  )
  return { result, state: await store.readState(harness.lead), settings }
}

test('autoDiscoverVerifyCommands defaults to false and freezes into runSettings', async () => {
  assert.equal(DEFAULT_SETTINGS.autoDiscoverVerifyCommands, false)
  assert.equal(resolveSettings({}).autoDiscoverVerifyCommands, false)
  assert.equal(resolveSettings({ autoDiscoverVerifyCommands: true }).autoDiscoverVerifyCommands, true)
  assert.equal(runSettings(resolveSettings({})).autoDiscoverVerifyCommands, false)
  assert.equal(runSettings(resolveSettings({ autoDiscoverVerifyCommands: true })).autoDiscoverVerifyCommands, true)
  const patch = await readFile(PATCH_PATH, 'utf8')
  assert.match(patch, /^\s*autoDiscoverVerifyCommands:\s*false\s*$/m)
})

test('discoverVerifyCommands probes Node repos safely and ignores npm init placeholder', async () => {
  await withTempDir('atw-v2-node-', async (dir) => {
    await writeFixture(dir, {
      'package.json': JSON.stringify({ name: 'demo', scripts: { test: 'vitest run && echo ok' } }),
    })
    const ok = await discoverVerifyCommands(dir, { probeExecutable: probeOnly('npm') })
    assert.deepEqual(ok, { commands: ['npm test'], source: 'auto-discovered', runtime: 'node' })
    assert.equal(WHITELISTED_VERIFY_COMMANDS.includes(ok.commands[0]), true)

    const missingBin = await discoverVerifyCommands(dir, { probeExecutable: probeOnly('node') })
    assert.deepEqual(missingBin, { commands: [], source: 'none', runtime: 'node', reason: 'runner-not-found:npm' })
  })

  await withTempDir('atw-v2-node-placeholder-', async (dir) => {
    await writeFixture(dir, {
      'package.json': JSON.stringify({ name: 'demo', scripts: { test: 'echo "Error: no test specified" && exit 1' } }),
    })
    const empty = await discoverVerifyCommands(dir, { probeExecutable: probeOnly('node', 'npm') })
    assert.deepEqual(empty, { commands: [], source: 'none', runtime: 'node', reason: 'no-test-runner' })

    await writeFixture(dir, { 'test/app.test.mjs': 'export {}\n' })
    const withTests = await discoverVerifyCommands(dir, { probeExecutable: probeOnly('node', 'npm') })
    assert.deepEqual(withTests, { commands: ['node --test'], source: 'auto-discovered', runtime: 'node' })

    const noNode = await discoverVerifyCommands(dir, { probeExecutable: probeOnly('npm') })
    assert.deepEqual(noNode, { commands: [], source: 'none', runtime: 'node', reason: 'runner-not-found:node' })
  })
})

test('discoverVerifyCommands probes Python (pytest & unittest), Go, Rust, and unknown repos fail-closed', async () => {
  await withTempDir('atw-v2-pytest-', async (dir) => {
    await writeFixture(dir, { 'pytest.ini': '[pytest]\naddopts = -q\n' })
    assert.deepEqual(
      await discoverVerifyCommands(dir, { probeExecutable: probeOnly('pytest') }),
      { commands: ['pytest'], source: 'auto-discovered', runtime: 'python' },
    )
    assert.deepEqual(
      await discoverVerifyCommands(dir, { probeExecutable: probeOnly('python3') }),
      { commands: [], source: 'none', runtime: 'python', reason: 'runner-not-found:pytest' },
    )
  })

  await withTempDir('atw-v2-unittest-', async (dir) => {
    await writeFixture(dir, {
      'setup.py': 'raise SystemExit("must never execute")\n# test_suite = "tests"\nsetup(test_suite="tests")\n',
    })
    assert.deepEqual(
      await discoverVerifyCommands(dir, { probeExecutable: probeOnly('python3') }),
      { commands: ['python3 -m unittest'], source: 'auto-discovered', runtime: 'python' },
    )
    assert.deepEqual(
      await discoverVerifyCommands(dir, { probeExecutable: probeOnly('python') }),
      { commands: ['python -m unittest'], source: 'auto-discovered', runtime: 'python' },
    )
    assert.deepEqual(
      await discoverVerifyCommands(dir, { probeExecutable: probeOnly() }),
      { commands: [], source: 'none', runtime: 'python', reason: 'runner-not-found:python3' },
    )
  })

  await withTempDir('atw-v2-py-minimal-', async (dir) => {
    await writeFixture(dir, { 'pyproject.toml': '[project]\nname = "mini"\n' })
    assert.deepEqual(
      await discoverVerifyCommands(dir, { probeExecutable: probeOnly('pytest', 'python3') }),
      { commands: [], source: 'none', runtime: 'python', reason: 'no-test-runner' },
    )
    await writeFixture(dir, { 'tests/test_mini.py': 'def test_ok(): assert True\n' })
    assert.deepEqual(
      await discoverVerifyCommands(dir, { probeExecutable: probeOnly('python3') }),
      { commands: ['python3 -m unittest'], source: 'auto-discovered', runtime: 'python' },
    )
    assert.deepEqual(
      await discoverVerifyCommands(dir, { probeExecutable: probeOnly('pytest', 'python3') }),
      { commands: ['pytest'], source: 'auto-discovered', runtime: 'python' },
    )
  })

  await withTempDir('atw-v2-go-', async (dir) => {
    await writeFixture(dir, { 'go.mod': 'module example.com/demo\n\ngo 1.22\n' })
    assert.deepEqual(
      await discoverVerifyCommands(dir, { probeExecutable: probeOnly('go') }),
      { commands: ['go test ./...'], source: 'auto-discovered', runtime: 'go' },
    )
    assert.deepEqual(
      await discoverVerifyCommands(dir, { probeExecutable: probeOnly() }),
      { commands: [], source: 'none', runtime: 'go', reason: 'runner-not-found:go' },
    )
  })

  await withTempDir('atw-v2-rust-', async (dir) => {
    await writeFixture(dir, { 'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n' })
    assert.deepEqual(
      await discoverVerifyCommands(dir, { probeExecutable: probeOnly('cargo') }),
      { commands: ['cargo test'], source: 'auto-discovered', runtime: 'rust' },
    )
    assert.deepEqual(
      await discoverVerifyCommands(dir, { probeExecutable: probeOnly() }),
      { commands: [], source: 'none', runtime: 'rust', reason: 'runner-not-found:cargo' },
    )
  })

  await withTempDir('atw-v2-unknown-', async (dir) => {
    // Makefile must never be parsed or executed.
    await writeFixture(dir, { Makefile: 'test:\n\trm -rf /tmp/never\n' })
    assert.deepEqual(
      await discoverVerifyCommands(dir, { probeExecutable: () => true }),
      { commands: [], source: 'none', runtime: 'unknown', reason: 'unknown-runtime' },
    )
  })

  assert.deepEqual(
    await discoverVerifyCommands(''),
    { commands: [], source: 'none', runtime: 'unknown', reason: 'missing-cwd' },
  )
})

test('isExecutableOnPath checks executable files synchronously without accepting directories or unsafe names', async () => {
  await withTempDir('atw-v2-path-', async (dir) => {
    const fakeBin = join(dir, 'fake-pytest')
    await writeFile(fakeBin, '#!/bin/sh\nexit 0\n', 'utf8')
    await chmod(fakeBin, 0o755)

    const nonExec = join(dir, 'plain-file')
    await writeFile(nonExec, 'not executable\n', 'utf8')
    await chmod(nonExec, 0o644)

    const dirNamedBinary = join(dir, 'pytest-dir')
    await mkdir(dirNamedBinary)

    const env = { PATH: dir }
    assert.equal(isExecutableOnPath('fake-pytest', env), true)
    assert.equal(isExecutableOnPath('plain-file', env), false)
    assert.equal(isExecutableOnPath('pytest-dir', env), false, 'directories on PATH must not pass X_OK check')
    assert.equal(isExecutableOnPath('../fake-pytest', env), false)
    assert.equal(isExecutableOnPath('fake-pytest; rm -rf /', env), false)
    assert.equal(isExecutableOnPath('missing-bin', env), false)
  })
})

test('default autoDiscoverVerifyCommands: false keeps fastPath rejected and autoApproveLowRisk inert on Python repo', async () => {
  await withTempDir('atw-v2-default-off-', async (dir) => {
    await writeFixture(dir, {
      'pytest.ini': '[pytest]\n',
      'tests/test_sample.py': 'def test_ok(): assert True\n',
    })
    await assert.rejects(runPlan(dir, {}, { preset: 'fast-path' }), /fast path needs host verification/)

    const { state } = await runPlan(dir, {})
    assert.deepEqual(state.settings.gitVerifyCommands, [])
    assert.equal(state.settings.verifyCommandsSource, 'none')
    const fx = buildSwitchEffects(state)
    assert.equal(fx.verifyCommandsSource, 'none')
    assert.equal(fx.autoApproveLowRisk.state, 'inert')
    assert.equal(fx.autoApproveLowRisk.reason, 'no-verify-commands')
    assert.equal(fx.earlyDownstreamStart.state, 'inert')
  })
})

test('autoDiscoverVerifyCommands: true unlocks fastPath, freezes state.settings, powers host-verify, and surfaces in buildSwitchEffects', async () => {
  await withTempDir('atw-v2-e2e-', async (dir) => {
    const repoDir = join(dir, 'repo')
    const binDir = join(dir, 'bin')
    await mkdir(repoDir, { recursive: true })
    await mkdir(binDir, { recursive: true })
    await writeFixture(repoDir, {
      'pytest.ini': '[pytest]\n',
      'tests/test_sample.py': 'def test_ok(): assert True\n',
    })
    const fakePytest = join(binDir, 'pytest')
    await writeFile(fakePytest, '#!/bin/sh\necho "1 passed"\nexit 0\n', 'utf8')
    await chmod(fakePytest, 0o755)

    const savedPath = process.env.PATH
    process.env.PATH = `${binDir}${delimiter}${savedPath ?? ''}`
    try {
      const { result, state, settings } = await runPlan(
        repoDir,
        { autoDiscoverVerifyCommands: true },
        { preset: 'fast-path' },
      )
      assert.equal(state.preset, 'fast-path')
      assert.equal(state.settings.fastPath, true)
      assert.deepEqual(state.settings.gitVerifyCommands, ['pytest'])
      assert.equal(state.settings.verifyCommandsSource, 'auto-discovered')
      assert.equal(
        result.warnings.some((w) => w.includes('autoDiscoverVerifyCommands: discovered pytest (python)')),
        true,
      )
      assert.equal(
        state.events.some((e) => e.type === 'run/verify-discovered' && e.detail.includes('pytest')),
        true,
      )

      const fx = buildSwitchEffects(state)
      assert.equal(fx.verifyCommandsSource, 'auto-discovered')
      assert.equal(fx.autoApproveLowRisk.state, 'on')
      assert.equal(fx.earlyDownstreamStart.state, 'on')

      // Host verification honors frozen state.settings.gitVerifyCommands even though global settings.gitVerifyCommands is [].
      assert.deepEqual(settings.gitVerifyCommands, [])
      const verified = await runHostVerifyIfEnabled({
        cwd: repoDir,
        snapshot: state,
        item: state.items[0],
        settings,
        now: '2026-12-08T00:00:00.000Z',
        toolName: 'team_flow_report',
      })
      assert.equal(verified?.ok, true)
      assert.equal(verified?.commands?.[0]?.command, 'pytest')
      assert.equal(verified?.commands?.[0]?.exitCode, 0)
    } finally {
      process.env.PATH = savedPath
    }
  })
})

test('explicit gitVerifyCommands takes precedence over autoDiscoverVerifyCommands and unknown repos stay fail-closed', async () => {
  await withTempDir('atw-v2-explicit-', async (dir) => {
    await writeFixture(dir, { 'pytest.ini': '[pytest]\n' })
    const { state } = await runPlan(dir, {
      autoDiscoverVerifyCommands: true,
      gitVerifyCommands: ['echo explicit'],
    })
    assert.deepEqual(state.settings.gitVerifyCommands, ['echo explicit'])
    assert.equal(state.settings.verifyCommandsSource, 'configured')
    assert.equal(buildSwitchEffects(state).verifyCommandsSource, 'configured')
  })

  await withTempDir('atw-v2-failclosed-', async (dir) => {
    await writeFixture(dir, { Makefile: 'test:\n\techo hi\n' })
    await assert.rejects(
      runPlan(dir, { autoDiscoverVerifyCommands: true }, { preset: 'fast-path' }),
      /fast path needs host verification/,
    )
    const { result, state } = await runPlan(dir, { autoDiscoverVerifyCommands: true })
    assert.deepEqual(state.settings.gitVerifyCommands, [])
    assert.equal(state.settings.verifyCommandsSource, 'none')
    assert.equal(result.warnings.some((w) => w.includes('staying fail-closed')), true)
    assert.equal(buildSwitchEffects(state).verifyCommandsSource, 'none')
    assert.equal(buildSwitchEffects(state).autoApproveLowRisk.state, 'inert')
  })
})

test('buildSwitchEffects infers verifyCommandsSource backward-compatibly on legacy state records', () => {
  assert.deepEqual(VERIFY_COMMAND_SOURCES, ['configured', 'auto-discovered', 'none', 'unknown'])
  assert.equal(
    buildSwitchEffects({ runId: 'r1', settings: { gitVerifyCommands: ['npm test'] }, items: [] }).verifyCommandsSource,
    'configured',
  )
  assert.equal(
    buildSwitchEffects({ runId: 'r2', settings: { gitVerifyCommands: [] }, items: [] }).verifyCommandsSource,
    'none',
  )
  assert.equal(
    buildSwitchEffects({ runId: 'r3', settings: undefined, items: [] }).verifyCommandsSource,
    'unknown',
  )
  assert.equal(
    buildSwitchEffects({
      runId: 'r4',
      settings: { gitVerifyCommands: ['pytest'], verifyCommandsSource: 'auto-discovered' },
      items: [],
    }).verifyCommandsSource,
    'auto-discovered',
  )
})
