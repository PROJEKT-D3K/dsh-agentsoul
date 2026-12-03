/**
 * Render check for the hand-written client bundle.
 *
 * The bundle smoke test only covers module init and the loading state; this
 * script renders all three tabs with a realistic `/state` payload, so a broken
 * render path fails here instead of blanking the whole settings panel in the
 * browser.
 *
 * Run: node tests/client-render.cjs <path-to-client.js>
 */

const fs = require('node:fs')
const vm = require('node:vm')

const target = process.argv[2]
if (!target) {
  console.error('usage: node tests/client-render.cjs <client.js>')
  process.exit(2)
}

const source = fs.readFileSync(target, 'utf8')

/** State payload shaped like GET /api/agentsoul/state. */
const STATE = {
  dataPath: 'C:\\data\\agentsoul',
  files: {
    'SOUL.md': 'soul text',
    'IDENTITY.md': 'identity text',
    'USER.md': 'user text',
    'STATE.md': '',
  },
  activePreset: 'p-1',
  editingPreset: { id: 'p-1', name: '爱弥斯' },
  presets: [
    { id: 'default', name: '默认（全局文件）', builtin: true, active: false, files: { 'SOUL.md': 11, 'IDENTITY.md': 0, 'USER.md': 0 }, chars: 11 },
    { id: 'p-1', name: '爱弥斯', builtin: false, active: true, files: { 'SOUL.md': 12, 'IDENTITY.md': 9, 'USER.md': 3 }, chars: 24 },
  ],
  limits: { maxChars: 12000 },
  workspaces: [
    { key: 'k1', path: 'C:\\proj', title: 'proj', enabled: true, preset: 'p-1', files: { 'SOUL.md': 0, 'IDENTITY.md': 0, 'USER.md': 0 }, overridden: [], configured: true, registered: true, updatedAt: '' },
    { key: 'k2', path: 'C:\\other', title: '', enabled: false, preset: '', files: { 'SOUL.md': 0, 'IDENTITY.md': 0, 'USER.md': 0 }, overridden: [], configured: false, registered: true, updatedAt: '' },
  ],
  current: { cwd: 'C:\\proj', key: 'k1', configured: true, enabled: true, preset: 'p-1', overrides: {} },
}

/** useState slot indices in AgentSoulSection, in declaration order. */
const SLOT = {
  data: 0,
  loading: 1,
  error: 2,
  notice: 3,
  tab: 4,
  globalDirty: 5,
  expanded: 6,
  wsText: 7,
  wsDirty: 8,
  busy: 10,
  presetName: 11,
  renaming: 12,
  configData: 13,
  cfgDraft: 14,
}

/** Config payload shaped like GET /api/agentsoul/config. */
const CONFIG = {
  file: 'C:\\data\\agentsoul\\settings.json',
  dataPath: 'C:\\data\\agentsoul',
  overrides: true,
  apiKeyConfigured: true,
  groups: [
    {
      id: 'master',
      title: '总开关',
      hint: '关掉后插件仍挂着，但什么都不注入。',
      fields: [
        { key: 'enabled', label: '启用 AgentSoul', type: 'boolean', effect: 'live', value: true, default: true },
      ],
    },
    {
      id: 'memory',
      title: '记忆',
      hint: '近期对话记忆写入本地。',
      fields: [
        { key: 'memory.enabled', label: '启用记忆', type: 'boolean', effect: 'live', value: true, default: true },
        {
          key: 'memory.backend',
          label: '存储后端',
          type: 'enum',
          effect: 'rebuild',
          value: 'sqlite',
          default: 'sqlite',
          options: [
            { value: 'sqlite', label: 'SQLite（推荐）' },
            { value: 'json', label: 'JSON 文件（降级）' },
          ],
        },
        { key: 'memory.recentLimit', label: '注入条数', type: 'number', unit: '条', min: 1, max: 100, step: 1, effect: 'live', value: 10, default: 10 },
      ],
    },
    {
      id: 'distill-route',
      title: '蒸馏模型路由',
      hint: '留空则跟随 Harness 自己的默认模型与凭据。',
      fields: [
        { key: 'distill.model', label: 'model', type: 'string', effect: 'rebuild', value: '', default: '', placeholder: '留空 = Harness 默认' },
        { key: 'distill.apiKey', label: 'API Key', type: 'secret', effect: 'rebuild', configured: true },
      ],
    },
    {
      id: 'advanced',
      title: '其他',
      hint: '数据目录与调试日志。',
      fields: [
        { key: 'path', label: '数据目录', type: 'readonly', effect: 'restart', value: 'C:\\data\\agentsoul' },
        { key: 'debug', label: '调试日志', type: 'boolean', effect: 'live', value: false, default: false },
      ],
    },
  ],
}

/** What adopt() would have put in the drafts for the payload above. */
const CFG_DRAFT = {
  enabled: true,
  'memory.enabled': true,
  'memory.backend': 'sqlite',
  'memory.recentLimit': '10',
  'distill.model': '',
  debug: false,
}

function loadBundle() {
  const captured = []
  const sandbox = {
    window: { __ModuleLoader__: { load(spec) { captured.push(spec) } } },
    console,
    setTimeout,
    clearTimeout,
    fetch: () => Promise.reject(new Error('render check does not fetch')),
    document: {
      getElementById: () => null,
      createElement: () => ({ set textContent(value) {}, id: '', parentNode: null }),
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
  vm.runInContext(source, vm.createContext(sandbox), { filename: target })
  if (captured.length !== 1) throw new Error('expected exactly one load() call, got ' + captured.length)
  return captured[0]
}

/** React stub whose useState returns patched initial values by slot index. */
function reactStub(patch) {
  let slot = 0
  return {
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
      const index = slot++
      const value = patch[index] !== undefined
        ? patch[index]
        : typeof initial === 'function' ? initial() : initial
      return [value, () => {}]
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
}

function collect(node, out) {
  if (node === null || node === undefined || node === false || node === true) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out)
    return out
  }
  if (typeof node === 'object' && Array.isArray(node.children)) collect(node.children, out)
  return out
}

function find(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) find(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) find(child, predicate, out)
  }
  return out
}

/** Render one tab and return the tree plus its flattened text. */
function renderTab(tab, extra) {
  const spec = loadBundle()
  const patch = Object.assign({ [SLOT.data]: STATE, [SLOT.loading]: false, [SLOT.tab]: tab }, extra)
  const exportsObject = spec.factory((name) => {
    if (name === 'react') return reactStub(patch)
    throw new Error('unexpected require: ' + name)
  })

  let registration = null
  exportsObject.apply({
    effect(fn) {
      return fn()
    },
    slots: {
      inject(name, factory) {
        registration = factory()
      },
      register(options, component) {
        return { options, component }
      },
    },
  })

  const tree = expand(registration.component({ session: { header: { cwd: 'C:\\proj' } } }))
  if (tree === null || typeof tree !== 'object') throw new Error('tab ' + tab + ' did not render')
  const strings = collect(tree, [])
  const text = strings.join(' | ')
  if (text.includes('undefined')) throw new Error('tab ' + tab + ' rendered the literal "undefined": ' + text.slice(0, 300))
  return { tree, text }
}

/**
 * Call function components and class render() methods at the top of the tree.
 * The registration wraps the page in an error boundary, so the rendered page
 * only appears after these two components run.
 */
function expand(node) {
  if (Array.isArray(node)) return node.map(expand)
  if (node === null || typeof node !== 'object') return node
  const type = node.type
  if (typeof type !== 'function') return node
  const props = Object.assign({}, node.props !== null && typeof node.props === 'object' ? node.props : {})
  if (node.children !== undefined) props.children = node.children
  const rendered = type.prototype !== undefined && typeof type.prototype.render === 'function'
    ? new type(props).render()
    : type(props)
  return expand(rendered)
}

function hasClass(node, name) {
  const className = node !== null && typeof node === 'object' && node.props !== null && typeof node.props === 'object'
    ? node.props.className
    : undefined
  if (typeof className !== 'string') return false
  return className.split(/\s+/).includes(name)
}

// ---- presets tab ------------------------------------------------------
{
  const { tree, text } = renderTab('presets')
  if (process.env.DEBUG_TEXT) console.log('presets text:', text)
  for (const expected of ['把当前文本存成预设', '默认（全局文件）', '爱弥斯', '当前预设']) {
    if (!text.includes(expected)) throw new Error('presets tab is missing "' + expected + '"')
  }
  const cards = find(tree, (node) => hasClass(node, 'as-card'))
  if (cards.length !== 2) throw new Error('expected two preset cards, got ' + cards.length)
  const active = find(tree, (node) => hasClass(node, 'as-card-current'))
  if (active.length !== 1) throw new Error('expected exactly one highlighted preset, got ' + active.length)
}

// ---- personality text tab ---------------------------------------------
{
  // After a load, adopt() copies the server text into the editor drafts.
  const { tree, text } = renderTab('global', { [SLOT.globalDirty]: STATE.files })
  if (!text.includes('正在编辑：爱弥斯')) throw new Error('global tab does not name the editing preset: ' + text.slice(0, 200))
  const areas = find(tree, (node) => node.type === 'textarea')
  if (areas.length !== 3) throw new Error('expected three textareas, got ' + areas.length)
  const values = areas.map((node) => node.props.value).sort()
  if (JSON.stringify(values) !== JSON.stringify(['identity text', 'soul text', 'user text'])) {
    throw new Error('textareas do not carry the live text: ' + JSON.stringify(values))
  }
}

// ---- workspaces tab ---------------------------------------------------
{
  const { tree, text } = renderTab('workspaces')
  if (!text.includes('proj')) throw new Error('workspaces tab is missing the workspace title')
  const selects = find(tree, (node) => node.type === 'select')
  if (selects.length !== 2) throw new Error('expected one preset select per workspace, got ' + selects.length)
  const pinned = selects.filter((node) => node.props.value === 'p-1')
  if (pinned.length !== 1) throw new Error('the pinned workspace select does not show the preset id')
  const current = find(tree, (node) => hasClass(node, 'as-card-current'))
  if (current.length !== 1) throw new Error('the current workspace is not highlighted')
}

// ---- config tab -------------------------------------------------------
{
  const { tree, text } = renderTab('config', { [SLOT.configData]: CONFIG, [SLOT.cfgDraft]: CFG_DRAFT })
  for (const expected of ['保存配置', '已覆盖 profile 默认', '总开关', '记忆', '蒸馏模型路由', '数据目录']) {
    if (!text.includes(expected)) throw new Error('config tab is missing "' + expected + '"')
  }
  if (text.includes('sk-')) throw new Error('the config tab leaked a secret value')

  const fields = find(tree, (node) => hasClass(node, 'as-field'))
  const totalFields = CONFIG.groups.reduce((sum, group) => sum + group.fields.length, 0)
  if (fields.length !== totalFields) throw new Error('expected ' + totalFields + ' config rows, got ' + fields.length)

  const numbers = find(tree, (node) => node.type === 'input' && node.props.type === 'number')
  if (numbers.length !== 1 || numbers[0].props.value !== '10') {
    throw new Error('number field did not render its live value: ' + JSON.stringify(numbers.map((node) => node.props.value)))
  }
  const secrets = find(tree, (node) => node.type === 'input' && node.props.type === 'password')
  if (secrets.length !== 1 || secrets[0].props.value !== '' || !String(secrets[0].props.placeholder).includes('已配置')) {
    throw new Error('secret field must stay empty and say it is configured')
  }
  const selects = find(tree, (node) => node.type === 'select')
  if (selects.length !== 1 || selects[0].props.value !== 'sqlite') throw new Error('enum field did not render')
  const readOnly = find(tree, (node) => node.type === 'code' && String(node.children[0]).includes('agentsoul'))
  if (readOnly.length === 0) throw new Error('the data path is not shown read-only')
  const rebuildTags = find(tree, (node) => node.children && node.children[0] === '保存后重建')
  if (rebuildTags.length !== 3) throw new Error('expected three "rebuild" effect tags, got ' + rebuildTags.length)
}

console.log('client render check OK')
console.log('  tabs      : presets / global / workspaces / config')
console.log('  preset id : p-1 (active)')
console.log('  config    : ' + CONFIG.groups.reduce((sum, group) => sum + group.fields.length, 0) + ' fields across ' + CONFIG.groups.length + ' groups')
