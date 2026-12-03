/**
 * Runtime configuration: a settings-file overlay on top of the profile's
 * `cordis.patch.yml` row config.
 *
 * Why an overlay instead of rewriting the profile patch: the profile owns its
 * own YAML (and may be shared or restored from a backup), while the plugin
 * already owns its data directory. A saved setting therefore lives in
 *
 *   <data>/settings.json
 *
 * as a nested partial config that is deep-merged over the row config on every
 * load. Deleting the file restores the row defaults exactly.
 *
 * The live config object is mutated IN PLACE on save, because the engines and
 * prompt sections hold references to it: a field that needs a rebuilt engine
 * (memory backend, distillation route) is reported as such, and the host
 * adapter rebuilds what it must.
 *
 * @module @agentsoul/dsh-agentsoul/runtime-config
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveConfig } from './config.js'
import { resolveDataPath } from './paths.js'

const SETTINGS_FILE = 'settings.json'
const MAX_SETTINGS_CHARS = 200_000
const MAX_STRING_CHARS = 400

/**
 * Field catalog: the single source of truth for both the page and the
 * validation of a submitted patch. `effect` tells the user what saving costs:
 * `live` = next request, `rebuild` = the engine is rebuilt in place,
 * `restart` = needs a Harness restart (only the data path).
 */
export const FIELD_GROUPS = [
  {
    id: 'master',
    title: '总开关',
    hint: '关掉后插件仍挂在 Harness 上，但不注入任何人格、状态与记忆，也不记录对话。',
    fields: [
      { key: 'enabled', label: '启用 AgentSoul', type: 'boolean', effect: 'live' },
    ],
  },
  {
    id: 'personality',
    title: '人格注入',
    hint: '逐份控制注入。关掉某一份只影响该份文本，其余照常。',
    fields: [
      { key: 'personality.enabled', label: '注入人格与状态', type: 'boolean', effect: 'live' },
      { key: 'personality.soul', label: '注入 SOUL', type: 'boolean', effect: 'live' },
      { key: 'personality.identity', label: '注入 IDENTITY', type: 'boolean', effect: 'live' },
      { key: 'personality.user', label: '注入 USER', type: 'boolean', effect: 'live' },
      { key: 'personality.state', label: '注入 STATE', type: 'boolean', effect: 'live' },
    ],
  },
  {
    id: 'memory',
    title: '记忆',
    hint: '近期对话记忆写入本地。切换后端不会迁移已有数据，两种存储各自独立。',
    fields: [
      { key: 'memory.enabled', label: '启用记忆', type: 'boolean', effect: 'live' },
      {
        key: 'memory.backend',
        label: '存储后端',
        type: 'enum',
        options: [
          { value: 'sqlite', label: 'SQLite（推荐）' },
          { value: 'json', label: 'JSON 文件（降级）' },
        ],
        effect: 'rebuild',
      },
      { key: 'memory.recentLimit', label: '注入条数', type: 'number', min: 1, max: 100, step: 1, unit: '条', effect: 'live' },
      { key: 'memory.maxCharsPerMemory', label: '单条上限', type: 'number', min: 100, max: 100000, step: 100, unit: '字', effect: 'rebuild' },
      { key: 'memory.excludeCurrentSession', label: '注入时排除当前会话', type: 'boolean', effect: 'live' },
    ],
  },
  {
    id: 'context',
    title: '上下文预算',
    hint: '整段 AgentSoul 注入的字符上限，超出部分会被截断并标注。',
    fields: [
      { key: 'context.maxChars', label: '注入上限', type: 'number', min: 1000, max: 200000, step: 500, unit: '字', effect: 'live' },
    ],
  },
  {
    id: 'distill',
    title: '记忆蒸馏',
    hint: '达到阈值后调用一次模型，把原始对话提炼成长期记忆。蒸馏只写蒸馏层，绝不改写人格文件。',
    fields: [
      { key: 'distill.enabled', label: '启用蒸馏', type: 'boolean', effect: 'rebuild' },
      { key: 'distill.threshold', label: '触发阈值', type: 'number', min: 2, max: 1000, step: 1, unit: '条', effect: 'live' },
      { key: 'distill.batch', label: '单批条数', type: 'number', min: 1, max: 100, step: 1, unit: '条', effect: 'live' },
      { key: 'distill.maxChars', label: '单批字符上限', type: 'number', min: 1000, max: 100000, step: 500, unit: '字', effect: 'live' },
      { key: 'distill.maxOutputTokens', label: '输出 token 上限', type: 'number', min: 256, max: 8192, step: 64, unit: 'token', effect: 'live' },
      { key: 'distill.temperature', label: '温度', type: 'number', min: 0, max: 1, step: 0.05, effect: 'live' },
      { key: 'distill.cooldownMs', label: '失败冷却', type: 'number', min: 0, max: 3600000, step: 60000, unit: 'ms', effect: 'live' },
      { key: 'distill.timeoutMs', label: '单次超时', type: 'number', min: 1000, max: 300000, step: 1000, unit: 'ms', effect: 'live' },
      { key: 'distill.topLimit', label: '注入条数上限', type: 'number', min: 1, max: 50, step: 1, unit: '条', effect: 'live' },
    ],
  },
  {
    id: 'distill-route',
    title: '蒸馏模型路由',
    hint: '留空则跟随 Harness 自己的默认模型与凭据。填了 apiKey 就会绕过 Harness，直连下面这个 OpenAI 兼容服务。',
    fields: [
      { key: 'distill.provider', label: 'provider', type: 'string', placeholder: '留空 = Harness 默认', effect: 'rebuild' },
      { key: 'distill.model', label: 'model', type: 'string', placeholder: '留空 = Harness 默认', effect: 'rebuild' },
      { key: 'distill.baseURL', label: 'baseURL', type: 'string', placeholder: 'https://host/v1，留空 = 走 Harness', effect: 'rebuild' },
      { key: 'distill.apiKey', label: 'API Key', type: 'secret', placeholder: '留空 = 不修改', effect: 'rebuild' },
      { key: 'distill.fallback', label: '主模型失败时回退到 Harness LLM', type: 'boolean', effect: 'rebuild' },
      { key: 'distill.fallbackProvider', label: '回退 provider', type: 'string', placeholder: '留空 = Harness 默认', effect: 'rebuild' },
      { key: 'distill.fallbackModel', label: '回退 model', type: 'string', placeholder: '留空 = Harness 默认', effect: 'rebuild' },
    ],
  },
  {
    id: 'advanced',
    title: '其他',
    hint: '数据目录与调试日志。数据目录需要重启才能切换。',
    fields: [
      { key: 'path', label: '数据目录', type: 'readonly', effect: 'restart' },
      { key: 'debug', label: '调试日志', type: 'boolean', effect: 'live' },
    ],
  },
]

const FIELD_INDEX = new Map()
for (const group of FIELD_GROUPS) {
  for (const field of group.fields) FIELD_INDEX.set(field.key, field)
}

/** Read one dotted path from an object. */
function readPath(object, key) {
  let cursor = object
  for (const part of key.split('.')) {
    if (cursor === null || typeof cursor !== 'object') return undefined
    cursor = cursor[part]
  }
  return cursor
}

/** Write one dotted path into an object, creating intermediate objects. */
function writePath(object, key, value) {
  const parts = key.split('.')
  let cursor = object
  for (const part of parts.slice(0, -1)) {
    if (cursor[part] === null || typeof cursor[part] !== 'object') cursor[part] = {}
    cursor = cursor[part]
  }
  cursor[parts[parts.length - 1]] = value
}

/** Deep-merge plain objects; arrays and scalars are replaced. */
export function deepMerge(base, overlay) {
  const out = {}
  for (const [key, value] of Object.entries(base ?? {})) {
    out[key] = value !== null && typeof value === 'object' && !Array.isArray(value) ? deepMerge({}, value) : value
  }
  for (const [key, value] of Object.entries(overlay ?? {})) {
    const current = out[key]
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = deepMerge(current !== null && typeof current === 'object' && !Array.isArray(current) ? current : {}, value)
    } else {
      out[key] = value
    }
  }
  return out
}

/** Copy every leaf of `next` onto `target`, keeping target's identity. */
export function applyInPlace(target, next) {
  for (const key of Object.keys(next)) {
    const value = next[key]
    const current = target[key]
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      if (current === null || typeof current !== 'object' || Array.isArray(current)) target[key] = {}
      applyInPlace(target[key], value)
      continue
    }
    target[key] = value
  }
  return target
}

/** Coerce one submitted value for a field; `undefined` means "leave as is". */
function coerce(field, raw) {
  if (field.type === 'secret') {
    if (raw === undefined) return undefined
    if (raw === null) return ''
    const text = String(raw).trim()
    return text.length > MAX_STRING_CHARS ? text.slice(0, MAX_STRING_CHARS) : text
  }
  if (field.type === 'boolean') {
    if (typeof raw === 'boolean') return raw
    if (raw === 'true' || raw === 1 || raw === '1') return true
    if (raw === 'false' || raw === 0 || raw === '0') return false
    throw new Error(field.key + ' must be a boolean')
  }
  if (field.type === 'number') {
    const number = Number(raw)
    if (!Number.isFinite(number)) throw new Error(field.key + ' must be a number')
    const min = field.min ?? -Infinity
    const max = field.max ?? Infinity
    return Math.min(max, Math.max(min, number))
  }
  if (field.type === 'enum') {
    const value = String(raw)
    if (!(field.options ?? []).some((option) => option.value === value)) {
      throw new Error(field.key + ' must be one of: ' + (field.options ?? []).map((option) => option.value).join(', '))
    }
    return value
  }
  if (field.type === 'string') {
    const text = raw === null ? '' : String(raw).trim()
    return text.length > MAX_STRING_CHARS ? text.slice(0, MAX_STRING_CHARS) : text
  }
  throw new Error('field is not editable: ' + field.key)
}

/**
 * Create the runtime config over one profile row config.
 * @param options.base - the loader-provided (already normalized) row config.
 * @param options.logger - plugin logger.
 */
export function createRuntimeConfig({ base, logger }) {
  const dir = resolveDataPath(base?.path)
  const file = join(dir, SETTINGS_FILE)
  const defaults = resolveConfig({})

  /** Read the override file; a corrupt file degrades to "no overrides". */
  function readOverlay() {
    try {
      const raw = readFileSync(file, 'utf8')
      if (raw.length > MAX_SETTINGS_CHARS) {
        logger?.warn?.('agentsoul: settings.json is larger than %d chars; ignoring it', MAX_SETTINGS_CHARS)
        return {}
      }
      const parsed = JSON.parse(raw)
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch (error) {
      if (error?.code !== 'ENOENT') logger?.warn?.('agentsoul: unreadable settings.json: %s', error?.message ?? error)
      return {}
    }
  }

  function writeOverlay(value) {
    try {
      mkdirSync(dir, { recursive: true })
      const body = JSON.stringify(value, null, 2) + '\n'
      writeFileSync(file, body)
      return true
    } catch (error) {
      logger?.warn?.('agentsoul: failed to write settings.json: %s', error?.message ?? error)
      return false
    }
  }

  /** The row config without the data path (the path always comes from the row). */
  function baseWithoutPath(value) {
    const copy = {}
    for (const [key, entry] of Object.entries(value ?? {})) {
      if (key === 'path') continue
      copy[key] = entry
    }
    return copy
  }

  /** Re-attach the row data path: it is never overridable from the page. */
  function withPath(value) {
    const out = { ...value }
    if (typeof base?.path === 'string' && base.path !== '') out.path = base.path
    return out
  }

  const baseRaw = baseWithoutPath(base)
  let overlay = readOverlay()
  const config = resolveConfig(withPath(deepMerge(baseRaw, overlay)))

  /** Snapshot every editable value, for change detection and the page. */
  function snapshot() {
    const values = {}
    for (const [key, field] of FIELD_INDEX) {
      if (field.type === 'readonly') continue
      const value = readPath(config, key)
      values[key] = field.type === 'secret' ? (typeof value === 'string' ? value : '') : value
    }
    return values
  }

  /**
   * Validate and store a flat patch of dotted keys.
   * @returns `{ changed, config, saved }` — `changed` lists keys whose
   * effective value really moved (a clamping or no-op edit is not listed).
   */
  function update(patch) {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('patch must be an object')
    }
    const next = deepMerge({}, overlay)
    const touched = []
    for (const [key, raw] of Object.entries(patch)) {
      const field = FIELD_INDEX.get(key)
      if (field === undefined) throw new Error('unknown config key: ' + key)
      if (field.type === 'readonly') throw new Error('config key is read-only: ' + key)
      const value = coerce(field, raw)
      if (value === undefined) continue
      writePath(next, key, value)
      touched.push(key)
    }
    if (touched.length === 0) return { changed: [], config, saved: false }

    const before = snapshot()
    const nextConfig = resolveConfig(withPath(deepMerge(baseRaw, next)))
    applyInPlace(config, nextConfig)
    overlay = next
    const saved = writeOverlay(overlay)
    const after = snapshot()
    const changed = touched.filter((key) => before[key] !== after[key])
    return { changed, config, saved }
  }

  /** Drop every override and return to the row defaults. */
  function reset() {
    const before = snapshot()
    try {
      if (existsSync(file)) rmSync(file, { force: true })
    } catch (error) {
      logger?.warn?.('agentsoul: failed to remove settings.json: %s', error?.message ?? error)
    }
    overlay = {}
    applyInPlace(config, resolveConfig(withPath(deepMerge(baseRaw, {}))))
    const after = snapshot()
    const changed = Object.keys(before).filter((key) => before[key] !== after[key])
    return { changed, config }
  }

  /** Page-ready description of every field, grouped, with live values. */
  function descriptor() {
    const resolvedDefaults = resolveConfig({})
    const groups = FIELD_GROUPS.map((group) => ({
      id: group.id,
      title: group.title,
      hint: group.hint,
      fields: group.fields.map((field) => {
        const live = readPath(config, field.key)
        const entry = {
          key: field.key,
          label: field.label,
          type: field.type,
          effect: field.effect ?? 'live',
        }
        if (field.unit !== undefined) entry.unit = field.unit
        if (field.min !== undefined) entry.min = field.min
        if (field.max !== undefined) entry.max = field.max
        if (field.step !== undefined) entry.step = field.step
        if (field.options !== undefined) entry.options = field.options
        if (field.placeholder !== undefined) entry.placeholder = field.placeholder
        if (field.type === 'secret') {
          // The key itself never leaves the host; the page only learns whether
          // one is configured.
          entry.configured = typeof live === 'string' && live !== ''
          return entry
        }
        if (field.type === 'readonly') {
          entry.value = field.key === 'path' ? dir : String(live ?? '')
          return entry
        }
        entry.value = live
        entry.default = readPath(resolvedDefaults, field.key)
        return entry
      }),
    }))
    return {
      groups,
      file,
      dataPath: dir,
      overrides: Object.keys(overlay).length > 0,
      apiKeyConfigured: typeof config.distill.apiKey === 'string' && config.distill.apiKey !== '',
    }
  }

  return { config, dir, file, update, reset, descriptor, overlay: () => overlay }
}
