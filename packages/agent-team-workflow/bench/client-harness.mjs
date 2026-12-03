/**
 * Mount the board webview bundle (`client.js`) under plain Node for the
 * render bench (docs/45 P-b).
 *
 * The bundle runs in the host webview against React; here a minimal hook
 * runtime stands in so `DashboardView` can be called as a function. The mount
 * settles once (first fetch → snapshot in state), then `render()` calls the
 * component again exactly as React would on the next poll that delivers a
 * changed snapshot, counting `createElement` calls. Effects are not re-run
 * while measuring, so no fetch, timer or state write happens inside a sample.
 *
 * The test suite keeps its own richer harness (`test/client.contract.test.mjs`);
 * this one only needs a settled board.
 */

import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'

const CLIENT_URL = pathToFileURL(fileURLToPath(new URL('../client.js', import.meta.url))).href

let importCounter = 0

function createRuntime() {
  const states = []
  const refs = []
  const effects = []
  let cursor = 0
  let dirty = false
  let elements = 0
  const react = {
    createElement(type, props, ...children) {
      elements += 1
      return { type, props: props ?? {}, children }
    },
    useState(initial) {
      const index = cursor++
      if (!(index in states)) states[index] = { value: typeof initial === 'function' ? initial() : initial }
      const cell = states[index]
      return [
        cell.value,
        (next) => {
          cell.value = typeof next === 'function' ? next(cell.value) : next
          dirty = true
        },
      ]
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in refs)) refs[index] = { current: initial }
      return refs[index]
    },
    useEffect(fn, deps) {
      const index = cursor++
      const previous = effects[index]
      const changed =
        previous === undefined ||
        deps === undefined ||
        previous.deps === undefined ||
        previous.deps.length !== deps.length ||
        previous.deps.some((value, position) => !Object.is(value, deps[position]))
      effects[index] = { fn, deps, cleanup: previous?.cleanup, run: changed }
    },
    useMemo(factory, deps) {
      const index = cursor++
      const previous = refs[index]
      const same =
        previous !== undefined &&
        Array.isArray(deps) &&
        Array.isArray(previous.deps) &&
        previous.deps.length === deps.length &&
        previous.deps.every((value, position) => Object.is(value, deps[position]))
      if (same) return previous.value
      const value = factory()
      refs[index] = { value, deps }
      return value
    },
    Component: class Component {
      constructor(props) {
        this.props = props ?? {}
      }
    },
  }
  return {
    react,
    /** Render with effects until the hook state stops changing. */
    async settle(component, props) {
      for (let pass = 0; pass < 40; pass += 1) {
        cursor = 0
        dirty = false
        component(props)
        for (const cell of effects) {
          if (!cell || cell.run !== true) continue
          cell.run = false
          if (typeof cell.cleanup === 'function') cell.cleanup()
          const cleanup = cell.fn()
          cell.cleanup = typeof cleanup === 'function' ? cleanup : undefined
        }
        for (let tick = 0; tick < 6; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0))
        if (!dirty) return
      }
      throw new Error('the board never settled')
    },
    /** One effect-free render: `{ tree, elements, ms }`. */
    measure(component, props) {
      cursor = 0
      elements = 0
      const started = performance.now()
      const tree = component(props)
      const ms = performance.now() - started
      return { tree, elements, ms }
    },
    /** Run every effect cleanup (unmount). */
    dispose() {
      for (const cell of effects) if (cell && typeof cell.cleanup === 'function') cell.cleanup()
    },
  }
}

/**
 * Mount the board against one snapshot (delivered as parsed JSON, like the route).
 * @returns `{ render(), dispose() }`; `render()` returns `{ tree, elements, ms }`.
 */
export async function mountClient(snapshot) {
  const runtime = createRuntime()
  const body = JSON.parse(JSON.stringify(snapshot))
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    fetch: globalThis.fetch,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  }
  let loaded
  const restore = () => {
    globalThis.fetch = saved.fetch
    globalThis.setInterval = saved.setInterval
    globalThis.clearInterval = saved.clearInterval
    for (const name of ['window', 'document']) {
      if (saved[name] === undefined) delete globalThis[name]
      else Object.defineProperty(globalThis, name, saved[name])
    }
  }
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      addEventListener() {},
      removeEventListener() {},
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
      __ModuleLoader__: { load: (definition) => { loaded = definition } },
    },
  })
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
  })
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/agent-team-workflow.snapshot') || !String(url).includes('/api/agent-team-workflow.')) {
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => body }
    }
    return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({ ok: false }) }
  }
  globalThis.setInterval = () => 0
  globalThis.clearInterval = () => {}

  let component
  try {
    importCounter += 1
    await import(`${CLIENT_URL}?bench=${importCounter}`)
    if (loaded === undefined) throw new Error('client.js did not call the module loader')
    const require = (specifier) => {
      if (specifier !== 'react') throw new Error(`unexpected require("${specifier}")`)
      return runtime.react
    }
    const module = loaded.factory(require)
    const injections = []
    const registrations = []
    module.apply({
      effect: (run) => run(),
      locale: { register: () => () => {}, bind: () => (key) => key },
      slots: {
        inject: (slotName, factory) => { injections.push(factory); return () => {} },
        register: (options, view) => { registrations.push(view); return () => {} },
      },
    })
    for (const factory of injections) factory()
    component = registrations[0]
    if (typeof component !== 'function') throw new Error('client.js registered no board component')
  } catch (error) {
    restore()
    throw error
  }
  const props = { sessionId: 'bench-session', t: (key) => key }
  await runtime.settle(component, props)
  return {
    render: () => runtime.measure(component, props),
    dispose() {
      runtime.dispose()
      restore()
    },
  }
}
