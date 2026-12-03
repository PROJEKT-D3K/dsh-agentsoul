/**
 * Smoke test for the hand-written client bundle.
 *
 * The host imports this file in the browser as a script and then calls the
 * factory it registers; anything that throws there fails the entire web boot
 * ("1 entry did not activate"), so the bundle is exercised here at
 * module-init time and at apply time.
 *
 * Run: node _work/agentsoul/client-selftest.cjs <path-to-client.js>
 */

const fs = require('node:fs')
const vm = require('node:vm')

const target = process.argv[2]
if (!target) {
  console.error('usage: node client-selftest.cjs <client.js>')
  process.exit(2)
}

const source = fs.readFileSync(target, 'utf8')
const captured = []
const sandbox = {
  window: {
    __ModuleLoader__: {
      load(spec) {
        captured.push(spec)
      },
    },
  },
  console,
  setTimeout,
  clearTimeout,
  fetch: () => Promise.reject(new Error('fetch is not exercised by the smoke test')),
  document: {
    getElementById: () => null,
    createElement: () => ({ set textContent(v) {}, id: '', parentNode: null }),
    head: { appendChild() {} },
  },
  Promise,
  Object,
  Array,
  JSON,
  String,
  Number,
  Boolean,
  Error,
  isNaN,
  encodeURIComponent,
}

const context = vm.createContext(sandbox)
vm.runInContext(source, context, { filename: target })

if (captured.length !== 1) throw new Error(`expected exactly one load() call, got ${captured.length}`)
const [spec] = captured
if (spec.id !== '@agentsoul/dsh-agentsoul') throw new Error(`unexpected bundle id: ${spec.id}`)
if (typeof spec.factory !== 'function') throw new Error('bundle has no factory')

// Minimal React stand-in: enough for module init and one render pass.
const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props, children }
  },
  Component: class Component {
    constructor(props) {
      this.props = props
      this.state = {}
    }
  },
  useState(initial) {
    return [typeof initial === 'function' ? initial() : initial, () => {}]
  },
  useEffect() {},
  useRef(value) {
    return { current: value }
  },
  useCallback(fn) {
    return fn
  },
  useMemo(fn) {
    return fn()
  },
}

const exportsObject = spec.factory((name) => {
  if (name === 'react') return ReactStub
  throw new Error('unexpected require: ' + name)
})

if (exportsObject === null || typeof exportsObject !== 'object') throw new Error('factory returned nothing')
if (exportsObject.name !== 'agentsoul') throw new Error('unexpected plugin name: ' + exportsObject.name)
if (!Array.isArray(exportsObject.inject) || !exportsObject.inject.includes('slots')) {
  throw new Error('client plugin must inject slots')
}
if (typeof exportsObject.apply !== 'function') throw new Error('client plugin has no apply')

/** Collect one slot registration and render it once. */
let registration = null
const ctx = {
  effect(fn) {
    return fn()
  },
  slots: {
    inject(name, factory) {
      if (name !== 'settings.section') throw new Error('unexpected slot: ' + name)
      registration = factory()
    },
    register(options, component) {
      return { options, component }
    },
  },
}

exportsObject.apply(ctx)

if (registration === null) throw new Error('apply() did not register a settings page')
if (registration.options.name !== 'settings.section') throw new Error('registered the wrong slot')
if (registration.options.id !== 'agentsoul') throw new Error('registered the wrong section id')
const label = typeof registration.options.label === 'function' ? registration.options.label() : registration.options.label
if (typeof label !== 'string' || label === '') throw new Error('section label is empty')

const tree = registration.component({})
if (tree === null || typeof tree !== 'object') throw new Error('section did not render a tree')

console.log('client bundle smoke test OK')
console.log('  id        :', spec.id)
console.log('  slot      :', registration.options.name + ' / ' + registration.options.id + ' (order ' + registration.options.order + ')')
console.log('  label     :', label)
console.log('  first node:', tree.type)
