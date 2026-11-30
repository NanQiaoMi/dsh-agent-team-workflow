import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, Config } from '../index.js'

function createMockContext() {
  const tools = []
  const effects = []
  const sections = []
  const routes = []

  const ctx = {
    inject(deps, cb) {
      // In Cordis, ctx.inject creates a scoped context with the injected dependencies
      cb(ctx)
    },
    connection: {
      fetch: {
        register(route) {
          routes.push(route)
          return () => {
            const idx = routes.indexOf(route)
            if (idx !== -1) routes.splice(idx, 1)
          }
        },
      },
    },
    tools: {
      register(def) {
        tools.push(def)
        return () => {
          const idx = tools.indexOf(def)
          if (idx !== -1) tools.splice(idx, 1)
        }
      },
    },
    systemPrompt: {
      getSectionOrder: () => 9800,
      section(sec) {
        sections.push(sec)
        return () => {
          const idx = sections.indexOf(sec)
          if (idx !== -1) sections.splice(idx, 1)
        }
      },
    },
    effect(fn) {
      const disposer = fn()
      effects.push(disposer)
      return disposer
    },
  }

  return { ctx, tools, effects, sections, routes }
}

test('Config validation resolves defaults and rejects non-objects', () => {
  const schema = Config['~standard']
  assert.equal(schema.version, 1)

  const emptyRes = schema.validate({})
  assert.equal(emptyRes.value.maxCommits, 50)
  assert.equal(emptyRes.value.pollMs, 2000)
  assert.equal(emptyRes.value.injectPrompt, true)

  const customRes = schema.validate({ maxCommits: 25, pollMs: 1500, injectPrompt: false })
  assert.equal(customRes.value.maxCommits, 25)
  assert.equal(customRes.value.pollMs, 1500)
  assert.equal(customRes.value.injectPrompt, false)

  const invalidRes = schema.validate(123)
  assert.ok(invalidRes.issues)
})

test('apply registers tools, prompt section, and snapshot route', () => {
  const mock = createMockContext()
  apply(mock.ctx, {})

  assert.equal(mock.routes.length, 1)
  assert.equal(mock.routes[0].path, '/api/git-graph.snapshot')

  const toolNames = mock.tools.map((t) => t.name).sort()
  assert.deepEqual(toolNames, ['git_graph_inspect', 'git_graph_status'])

  assert.equal(mock.sections.length, 1)
  assert.equal(mock.sections[0].name, 'git:status-helper')
})

test('git_graph_status tool executes and returns valid schema output', async () => {
  const mock = createMockContext()
  apply(mock.ctx, {})

  const statusTool = mock.tools.find((t) => t.name === 'git_graph_status')
  assert.ok(statusTool)
  assert.ok(statusTool.output.schema)
  assert.ok(typeof statusTool.output.render === 'function')

  const result = await statusTool.execute({}, { agent: { id: 'test' } })
  assert.equal(result.isGitRepo, true)
  assert.ok(typeof result.currentBranch === 'string')

  const blocks = statusTool.output.render({}, result)
  assert.equal(blocks[0].type, 'text')
  assert.ok(blocks[0].text.includes('currentBranch'))
})

test('git_graph_inspect tool respects limit parameter', async () => {
  const mock = createMockContext()
  apply(mock.ctx, {})

  const inspectTool = mock.tools.find((t) => t.name === 'git_graph_inspect')
  assert.ok(inspectTool)

  const result = await inspectTool.execute({ limit: 3 }, { agent: { id: 'test' } })
  assert.equal(result.isGitRepo, true)
  assert.ok(Array.isArray(result.commits))
  assert.ok(result.commits.length <= 4) // up to 3 + optional working tree
})

test('disposers cleanly unwind registered resources', () => {
  const mock = createMockContext()
  apply(mock.ctx, {})

  assert.equal(mock.tools.length, 2)
  assert.equal(mock.routes.length, 1)
  assert.equal(mock.sections.length, 1)

  for (const d of mock.effects) {
    if (typeof d === 'function') d()
  }

  assert.equal(mock.tools.length, 0)
  assert.equal(mock.routes.length, 0)
  assert.equal(mock.sections.length, 0)
})

test('Cordis Context Proxy safety: apply never accesses un-injected properties on context', () => {
  const mock = createMockContext()

  // Mimic Cordis Context Proxy: accessing undeclared services throws 'cannot get property "X" without inject'
  const declaredInject = new Set(['tools', 'agents', 'workingDirectory'])
  const allowedCoreProps = new Set(['inject', 'effect', 'reflect'])

  function createCordisProxy(underlying, scopedInject = new Set()) {
    return new Proxy(underlying, {
      get(target, prop) {
        if (typeof prop === 'symbol' || allowedCoreProps.has(prop)) {
          if (prop === 'inject') {
            return (deps, cb) => {
              const childInject = new Set([...scopedInject, ...deps])
              const scopedCtx = createCordisProxy(underlying, childInject)
              return cb(scopedCtx)
            }
          }
          return target[prop]
        }
        if (declaredInject.has(prop) || scopedInject.has(prop)) {
          return target[prop]
        }
        // Throws exactly what Cordis throws
        throw new Error(`cannot get property "${String(prop)}" without inject`)
      },
    })
  }

  const cordisCtx = createCordisProxy(mock.ctx, declaredInject)

  // Must not throw "cannot get property 'connection' without inject"
  assert.doesNotThrow(() => {
    apply(cordisCtx, {})
  }, 'apply must adhere to Cordis injection protocol and never throw on un-injected context properties')

  assert.equal(mock.routes.length, 1)
  assert.equal(mock.sections.length, 1)
  assert.equal(mock.tools.length, 2)
})

test('Config exposes reversible cache/adaptive-poll switches', () => {
  const schema = Config['~standard']
  const defaults = schema.validate({}).value
  assert.equal(defaults.enableCache, true)
  assert.equal(defaults.adaptivePoll, true)
  assert.equal(defaults.cacheTtlMs, 1500)

  const off = schema.validate({ enableCache: false, adaptivePoll: false, cacheTtlMs: 0 }).value
  assert.equal(off.enableCache, false)
  assert.equal(off.adaptivePoll, false)
  assert.equal(off.cacheTtlMs, 0)
})

test('read-only git tools declare concurrency safety and render compact JSON', async () => {
  const mock = createMockContext()
  apply(mock.ctx, {})
  for (const tool of mock.tools) {
    assert.equal(typeof tool.isConcurrencySafe, 'function', `${tool.name} must declare isConcurrencySafe`)
    assert.equal(tool.isConcurrencySafe(), true)
    const blocks = tool.output.render({}, { isGitRepo: true, currentBranch: 'main', nested: [1, 2] })
    assert.ok(!blocks[0].text.includes('\n'), `${tool.name} output must be compact JSON`)
    assert.deepEqual(JSON.parse(blocks[0].text), { isGitRepo: true, currentBranch: 'main', nested: [1, 2] })
  }
})

test('richToolPresentation is opt-in and its cards never throw', () => {
  const schema = Config['~standard']
  assert.equal(schema.validate({}).value.richToolPresentation, false)

  const plain = createMockContext()
  apply(plain.ctx, {})
  for (const tool of plain.tools) {
    assert.equal(tool.presentCall, undefined)
    assert.equal(tool.presentResult, undefined)
  }

  const rich = createMockContext()
  apply(rich.ctx, { richToolPresentation: true })
  for (const tool of rich.tools) {
    assert.equal(typeof tool.presentCall, 'function')
    assert.equal(typeof tool.presentResult, 'function')
    for (const args of [undefined, null, {}, { limit: 5 }, { limit: 'nope' }]) {
      const call = tool.presentCall(args)
      if (call !== undefined) assert.equal(call.card, 'generic')
      const result = tool.presentResult(args, { content: [], isError: false })
      if (result !== undefined) assert.equal(result.card, 'generic')
    }
  }
})
