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

/** @returns the first element in a stub tree matching `predicate`, or null. */
function findElement(node, predicate) {
  if (node === null || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate)
      if (found !== null) return found
    }
    return null
  }
  if (node.props !== undefined && predicate(node)) return node
  return findElement(node.children, predicate)
}

/**
 * Mount the board against one snapshot (delivered as parsed JSON, like the route).
 * @param options - `{ routes }`: extra Fetch bodies keyed by a path fragment
 *   (for example `{ '.history': body }`); other plugin routes answer 404.
 * @returns `{ render(), click(predicate), dispose() }`; `render()` returns
 *   `{ tree, elements, ms }`, `click` presses the first matching element and settles.
 */
export async function mountClient(snapshot, { routes = {} } = {}) {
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
  const extra = Object.entries(routes).map(([fragment, value]) => [fragment, JSON.parse(JSON.stringify(value))])
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/agent-team-workflow.snapshot') || !String(url).includes('/api/agent-team-workflow.')) {
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => body }
    }
    const route = extra.find(([fragment]) => String(url).includes(fragment))
    if (route !== undefined) return { ok: true, status: 200, headers: { get: () => null }, json: async () => route[1] }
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
    async click(predicate) {
      const target = findElement(runtime.measure(component, props).tree, (element) => typeof element.props.onClick === 'function' && predicate(element))
      if (target === null) throw new Error('client harness: nothing to click matched')
      target.props.onClick()
      await runtime.settle(component, props)
    },
    dispose() {
      runtime.dispose()
      restore()
    },
  }
}
