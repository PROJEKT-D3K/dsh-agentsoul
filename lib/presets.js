/**
 * Personality presets: named, switchable snapshots of the personality text.
 *
 * Model (product decision):
 *
 * - a preset owns its own copy of SOUL.md / IDENTITY.md / USER.md; switching
 *   presets never rewrites another preset and never loses text;
 * - the global files in the data directory are the built-in preset
 *   `default` — an install that never creates a preset behaves exactly as
 *   before this feature existed;
 * - STATE.md is deliberately NOT part of a preset: it is the running task
 *   state, not part of who the agent is, so switching personas must not
 *   disturb it;
 * - the activation is global (one active preset for the whole profile), and a
 *   single workspace may pin a different preset for its own sessions.
 *
 * Layout, beside the global files:
 *
 *   <data>/presets/
 *     ├── index.json          { version, active, presets: [{ id, name, ... }] }
 *     └── <id>/
 *         ├── SOUL.md
 *         ├── IDENTITY.md
 *         └── USER.md
 *
 * Injection order per file: workspace override > pinned/active preset > the
 * global file (so a partially filled preset degrades gracefully).
 *
 * Every reader is failure-isolated: a corrupt index degrades to "no presets,
 * default active" rather than throwing inside prompt assembly.
 *
 * @module @agentsoul/dsh-agentsoul/presets
 */

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDataPath } from './paths.js'

/** The files a preset snapshots, in injection order. */
export const PRESET_FILES = ['SOUL.md', 'IDENTITY.md', 'USER.md']

/** Id and display name of the built-in preset backed by the global files. */
export const DEFAULT_PRESET_ID = 'default'
export const DEFAULT_PRESET_NAME = '默认（全局文件）'

const INDEX_FILE = 'index.json'
const MAX_NAME = 60
const MAX_FILE_CHARS = 200_000
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,40}$/i

/** Collapse whitespace and bound one preset name. */
function cleanName(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME)
}

/** Normalize one text body; whitespace-only counts as absent. */
export function cleanPresetText(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\r\n/g, '\n').trim().slice(0, MAX_FILE_CHARS)
}

function asString(value) {
  return typeof value === 'string' ? value : ''
}

/** Id for a new preset: sortable prefix plus random suffix. */
function newId() {
  const random = Math.random().toString(36).slice(2, 6)
  return 'p-' + Date.now().toString(36) + '-' + random
}

/** Append a numeric suffix until the name is unique among the given names. */
function uniqueName(name, taken) {
  const base = name === '' ? '新预设' : name
  const used = new Set(taken.map((item) => String(item?.name ?? '').toLowerCase()))
  if (!used.has(base.toLowerCase())) return base
  for (let index = 2; index < 1000; index++) {
    const candidate = base + ' (' + index + ')'
    if (!used.has(candidate.toLowerCase())) return candidate
  }
  return base
}

/**
 * Create the preset store over one resolved AgentSoul config.
 * @param options.config - resolved config (for the data directory).
 * @param options.personality - the personality engine; the built-in preset
 *   reads the global files through it, so a page edit is visible immediately.
 * @param options.logger - plugin logger.
 */
export function createPresetStore({ config, personality, logger }) {
  const root = join(resolveDataPath(config?.path), 'presets')
  const indexPath = join(root, INDEX_FILE)
  /** id -> { signature, text } resolved preset text cache. */
  const cache = new Map()

  const dirOf = (id) => join(root, id)

  function readIndex() {
    try {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf8'))
      const list = Array.isArray(parsed?.presets) ? parsed.presets : []
      const presets = []
      const seen = new Set()
      for (const entry of list) {
        const id = asString(entry?.id)
        if (id === '' || id === DEFAULT_PRESET_ID || !ID_PATTERN.test(id) || seen.has(id)) continue
        // An entry whose directory is gone is dropped, so a half-deleted
        // preset never shows up as a broken row in the page.
        if (!existsSync(dirOf(id))) continue
        seen.add(id)
        presets.push({
          id,
          name: cleanName(entry?.name) || id,
          createdAt: asString(entry?.createdAt),
          updatedAt: asString(entry?.updatedAt),
        })
      }
      return { version: 1, active: asString(parsed?.active), presets }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        logger?.warn?.('agentsoul: unreadable preset index: %s', error?.message ?? error)
      }
      return { version: 1, active: '', presets: [] }
    }
  }

  function writeIndex(index) {
    mkdirSync(root, { recursive: true })
    writeFileSync(indexPath, JSON.stringify({ version: 1, active: index.active, presets: index.presets }, null, 2) + '\n')
  }

  /** Normalized activation: an unknown or deleted id falls back to default. */
  function activeIn(index) {
    const id = asString(index.active)
    if (id === '' || id === DEFAULT_PRESET_ID) return DEFAULT_PRESET_ID
    return index.presets.some((entry) => entry.id === id) ? id : DEFAULT_PRESET_ID
  }

  /** The active preset id; the built-in default when nothing else is set. */
  function activeId() {
    return activeIn(readIndex())
  }

  /**
   * Activate one preset (or the built-in default). Never rewrites personality
   * text — switching is purely a selection.
   * @returns the resulting state; throws for an unknown id.
   */
  function setActive(id) {
    const index = readIndex()
    const wanted = asString(id).trim()
    if (wanted === '' || wanted === DEFAULT_PRESET_ID) {
      index.active = ''
      writeIndex(index)
      return { active: DEFAULT_PRESET_ID }
    }
    const target = index.presets.find((entry) => entry.id === wanted)
    if (target === undefined) throw new Error('no such preset: ' + wanted)
    index.active = target.id
    writeIndex(index)
    return { active: target.id }
  }

  /** Text of the built-in preset: the three global files. */
  function globalText() {
    const text = {}
    for (const name of PRESET_FILES) {
      const value = personality?.read?.(name)
      text[name] = typeof value === 'string' ? value : ''
    }
    return text
  }

  /**
   * Resolved text of one preset, keyed by file name. Only files that actually
   * carry text appear: the caller falls back to the global file per file.
   * The built-in default resolves to `{}` (the global files are the fallback).
   */
  function text(id) {
    const wanted = asString(id).trim()
    if (wanted === '' || wanted === DEFAULT_PRESET_ID) return {}
    const index = readIndex()
    if (!index.presets.some((entry) => entry.id === wanted)) return {}
    const dir = dirOf(wanted)
    const text = {}
    let signature = wanted
    for (const name of PRESET_FILES) {
      try {
        const stat = statSync(join(dir, name))
        if (!stat.isFile()) continue
        signature += '|' + name + ':' + stat.mtimeMs + ':' + stat.size
        const value = cleanPresetText(readFileSync(join(dir, name), 'utf8'))
        if (value !== '') text[name] = value
      } catch {
        // absent file: fall back to the global one
      }
    }
    const hit = cache.get(wanted)
    if (hit !== undefined && hit.signature === signature) return hit.value
    cache.set(wanted, { signature, value: text })
    return text
  }

  /** One preset as the page shows it. */
  function read(id) {
    const index = readIndex()
    if (id === '' || id === DEFAULT_PRESET_ID) {
      const body = globalText()
      return {
        id: DEFAULT_PRESET_ID,
        name: DEFAULT_PRESET_NAME,
        builtin: true,
        text: body,
        files: counts(body),
        active: activeIn(index) === DEFAULT_PRESET_ID,
        createdAt: '',
        updatedAt: '',
      }
    }
    const entry = index.presets.find((item) => item.id === id)
    if (entry === undefined) return null
    const body = {}
    for (const name of PRESET_FILES) body[name] = ''
    Object.assign(body, text(id))
    return {
      id: entry.id,
      name: entry.name,
      builtin: false,
      text: body,
      files: counts(body),
      active: activeIn(index) === entry.id,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    }
  }

  function counts(text) {
    const files = {}
    for (const name of PRESET_FILES) files[name] = typeof text?.[name] === 'string' ? text[name].length : 0
    return files
  }

  /** Summary row for the roster. */
  function summarize(entry, active) {
    const body = entry.builtin ? globalText() : text(entry.id)
    const files = counts(body)
    return {
      id: entry.id,
      name: entry.name,
      builtin: entry.builtin === true,
      active: active === entry.id,
      files,
      filled: PRESET_FILES.filter((name) => files[name] > 0),
      chars: PRESET_FILES.reduce((sum, name) => sum + files[name], 0),
      createdAt: entry.createdAt ?? '',
      updatedAt: entry.updatedAt ?? '',
    }
  }

  /** Every preset, built-in first, then creation order. */
  function list() {
    const index = readIndex()
    const active = activeIn(index)
    const rows = [
      summarize({
        id: DEFAULT_PRESET_ID,
        name: DEFAULT_PRESET_NAME,
        builtin: true,
        createdAt: '',
        updatedAt: '',
      }, active),
    ]
    for (const entry of index.presets) rows.push(summarize(entry, active))
    return rows
  }

  /** Write one file body for a stored preset; an empty body removes it. */
  function writeFile(id, name, value) {
    if (!PRESET_FILES.includes(name)) throw new Error('not a preset file: ' + name)
    const dir = dirOf(id)
    const file = join(dir, name)
    const clean = cleanPresetText(value)
    if (clean === '') {
      if (existsSync(file)) rmSync(file, { force: true })
    } else {
      writeFileSync(file, clean + '\n')
    }
    cache.delete(id)
  }

  /**
   * Snapshot text into a new preset.
   * @param options.name - display name (de-duplicated automatically).
   * @param options.files - explicit file bodies; when omitted, the text is
   *   copied from `options.from` (default: the built-in default preset).
   * @param options.from - source preset id for the copy.
   */
  function create(options = {}) {
    const index = readIndex()
    let id = newId()
    while (existsSync(dirOf(id))) id = newId()
    const name = uniqueName(cleanName(options.name), index.presets)

    let source
    if (options.files !== null && typeof options.files === 'object') {
      source = options.files
    } else {
      const from = asString(options.from).trim()
      source = from === '' || from === DEFAULT_PRESET_ID ? globalText() : text(from)
    }

    mkdirSync(dirOf(id), { recursive: true })
    for (const file of PRESET_FILES) {
      const value = cleanPresetText(source?.[file])
      if (value !== '') writeFileSync(join(dirOf(id), file), value + '\n')
    }
    const now = new Date().toISOString()
    index.presets.push({ id, name, createdAt: now, updatedAt: now })
    writeIndex(index)
    return read(id)
  }

  /**
   * Update one stored preset: rename and/or replace file bodies.
   * Unknown names are ignored; an empty body clears that file.
   */
  function save(id, { name, files } = {}) {
    const index = readIndex()
    const entry = index.presets.find((item) => item.id === id)
    if (entry === undefined) {
      throw new Error(id === DEFAULT_PRESET_ID
        ? 'the built-in preset is edited as the global personality text'
        : 'no such preset: ' + String(id))
    }
    const renamed = cleanName(name)
    if (renamed !== '') entry.name = renamed
    if (files !== null && typeof files === 'object') {
      for (const [file, value] of Object.entries(files)) {
        if (!PRESET_FILES.includes(file)) continue
        writeFile(entry.id, file, value)
      }
    }
    entry.updatedAt = new Date().toISOString()
    writeIndex(index)
    return read(entry.id)
  }

  /** Rename one stored preset; the built-in default is immutable. */
  function rename(id, name) {
    return save(id, { name })
  }

  /** Delete one stored preset. Deactivating first keeps the selection valid. */
  function remove(id) {
    if (id === '' || id === DEFAULT_PRESET_ID) throw new Error('the built-in preset cannot be deleted')
    const index = readIndex()
    const position = index.presets.findIndex((entry) => entry.id === id)
    if (position === -1) return false
    index.presets.splice(position, 1)
    if (index.active === id) index.active = ''
    writeIndex(index)
    cache.delete(id)
    try {
      rmSync(dirOf(id), { recursive: true, force: true })
    } catch (error) {
      logger?.warn?.('agentsoul: failed to remove preset directory %s: %s', id, error?.message ?? error)
    }
    return true
  }

  /** Whether a stored preset with that id exists (the built-in one included). */
  function has(id) {
    const wanted = asString(id).trim()
    if (wanted === '' || wanted === DEFAULT_PRESET_ID) return true
    return readIndex().presets.some((entry) => entry.id === wanted)
  }

  return { root, list, read, text, create, save, rename, remove, setActive, activeId, has }
}
