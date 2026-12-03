/**
 * Per-workspace personality overrides.
 *
 * A workspace (one Harness project directory) may carry its own SOUL /
 * IDENTITY / USER text. The rules, per the product decision:
 *
 * - each of the three files is optional and overrides the global file of the
 *   same name independently; an empty or missing file falls back to global;
 * - a workspace may also switch injection off entirely for itself;
 * - a workspace may pin a personality preset, which replaces the globally
 *   active preset for its own sessions;
 * - a workspace that was never configured simply follows the global files.
 *
 * Storage lives beside the global files so a workspace folder can be copied,
 * diffed or deleted without touching the harness profile:
 *
 *   <data>/workspaces/<12-hex-key>/
 *     ├── meta.json      { path, title, enabled, preset, updatedAt }
 *     ├── SOUL.md
 *     ├── IDENTITY.md
 *     └── USER.md
 *
 * @module @agentsoul/dsh-agentsoul/workspaces
 */

import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { resolveDataPath } from './paths.js'

/** The three injectable personality files a workspace may override. */
export const OVERRIDE_FILES = ['SOUL.md', 'IDENTITY.md', 'USER.md']

const META_FILE = 'meta.json'
const KEY_LENGTH = 12

/**
 * Stable directory key for one workspace path. Case, slash direction and a
 * trailing separator must not produce two keys for the same project.
 * @param pathValue - absolute workspace directory.
 * @returns a short hex key, or '' when the path is empty.
 */
export function workspaceKey(pathValue) {
  const normalized = String(pathValue ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
  if (normalized === '') return ''
  return createHash('sha1').update(normalized, 'utf8').digest('hex').slice(0, KEY_LENGTH)
}

/** Trim one override body; an override that is only whitespace counts as absent. */
function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : ''
}

/**
 * Create the workspace store over one resolved AgentSoul config.
 * Every reader is failure-isolated: a corrupt meta.json or unreadable file
 * degrades to "no override", never to a thrown error inside prompt assembly.
 */
export function createWorkspaceStore({ config, logger }) {
  const root = join(resolveDataPath(config?.path), 'workspaces')
  /** path-key -> resolved override state, invalidated by stat signature. */
  const cache = new Map()

  const dirOf = (key) => join(root, key)

  function readMeta(key) {
    try {
      const parsed = JSON.parse(readFileSync(join(dirOf(key), META_FILE), 'utf8'))
      if (parsed === null || typeof parsed !== 'object') return null
      return {
        path: typeof parsed.path === 'string' ? parsed.path : '',
        title: typeof parsed.title === 'string' ? parsed.title : '',
        enabled: parsed.enabled !== false,
        // Pinned preset: '' means "follow the globally active preset".
        preset: typeof parsed.preset === 'string' ? parsed.preset : '',
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        logger?.warn?.('agentsoul: unreadable workspace meta %s: %s', key, error?.message ?? error)
      }
      return null
    }
  }

  function writeMeta(key, meta) {
    writeFileSync(join(dirOf(key), META_FILE), JSON.stringify(meta, null, 2) + '\n')
    cache.delete(key)
  }

  /** Create (or refresh) one workspace directory. Never overwrites file text. */
  function ensureWorkspace(pathValue, title) {
    const key = workspaceKey(pathValue)
    if (key === '') throw new Error('a workspace path is required')
    const dir = dirOf(key)
    mkdirSync(dir, { recursive: true })
    const previous = readMeta(key)
    const meta = {
      path: String(pathValue).trim(),
      title: typeof title === 'string' && title.trim() !== ''
        ? title.trim()
        : previous?.title || basename(String(pathValue).trim().replace(/[\\/]+$/, '')) || 'workspace',
      enabled: previous?.enabled !== false,
      preset: previous?.preset ?? '',
      updatedAt: new Date().toISOString(),
    }
    writeMeta(key, meta)
    return { key, meta }
  }

  /**
   * Resolve the effective override for one workspace path.
   * @returns null when the workspace was never configured, otherwise
   * `{ key, path, title, enabled, overrides }` where `overrides` holds only
   * the files that are actually set.
   */
  function resolve(pathValue) {
    const key = workspaceKey(pathValue)
    if (key === '') return null
    const meta = readMeta(key)
    if (meta === null) return null
    const dir = dirOf(key)
    let signature = key + '|' + String(meta.enabled) + '|' + meta.preset
    const texts = {}
    for (const name of OVERRIDE_FILES) {
      try {
        const stat = statSync(join(dir, name))
        if (!stat.isFile()) continue
        signature += '|' + name + ':' + stat.mtimeMs + ':' + stat.size
        const text = cleanText(readFileSync(join(dir, name), 'utf8'))
        if (text !== '') texts[name] = text
      } catch {
        // absent override: fall back to the global file
      }
    }
    const hit = cache.get(key)
    if (hit !== undefined && hit.signature === signature) return hit.value
    const value = {
      key,
      path: meta.path,
      title: meta.title,
      enabled: meta.enabled !== false,
      preset: meta.preset,
      overrides: texts,
    }
    cache.set(key, { signature, value })
    return value
  }

  /** Every stored workspace, newest edit first. */
  function list() {
    let names = []
    try {
      names = readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.length === KEY_LENGTH)
        .map((entry) => entry.name)
    } catch {
      return []
    }
    const entries = []
    for (const key of names) {
      const resolved = resolve(readMeta(key)?.path ?? '')
      if (resolved === null) continue
      entries.push(summarize(resolved))
    }
    return entries.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
  }

  /** Counts-only view of one resolved workspace, for lists and diagnostics. */
  function summarize(resolved) {
    const files = {}
    for (const name of OVERRIDE_FILES) {
      const text = resolved.overrides[name]
      files[name] = typeof text === 'string' ? text.length : 0
    }
    return {
      key: resolved.key,
      path: resolved.path,
      title: resolved.title,
      enabled: resolved.enabled,
      preset: resolved.preset ?? '',
      files,
      overridden: OVERRIDE_FILES.filter((name) => files[name] > 0),
      updatedAt: readMeta(resolved.key)?.updatedAt ?? '',
    }
  }

  /** Full text of one workspace's overrides plus its summary. */
  function read(pathValue) {
    const resolved = resolve(pathValue)
    if (resolved === null) return null
    const files = {}
    for (const name of OVERRIDE_FILES) files[name] = resolved.overrides[name] ?? ''
    return { ...summarize(resolved), text: files }
  }

  /**
   * Write one workspace: optional enable flag, optional pinned preset, plus
   * any of the three files. An empty string clears that override (the preset
   * or global file takes over again); an empty preset follows the global one.
   */
  function write(pathValue, { title, enabled, preset, files } = {}) {
    const { key } = ensureWorkspace(pathValue, title)
    const meta = readMeta(key)
    if (typeof enabled === 'boolean') {
      writeMeta(key, { ...meta, enabled, updatedAt: new Date().toISOString() })
    }
    if (typeof preset === 'string') {
      // '' = follow the globally active preset; 'default' pins the global files.
      writeMeta(key, { ...readMeta(key), preset: preset.trim(), updatedAt: new Date().toISOString() })
    }
    if (files !== undefined && files !== null && typeof files === 'object') {
      const dir = dirOf(key)
      for (const name of OVERRIDE_FILES) {
        const raw = files[name]
        if (typeof raw !== 'string') continue
        const text = raw.replace(/\r\n/g, '\n').trim()
        const file = join(dir, name)
        if (text === '') {
          if (existsSync(file)) rmSync(file, { force: true })
          continue
        }
        writeFileSync(file, text + '\n')
      }
      writeMeta(key, { ...readMeta(key), updatedAt: new Date().toISOString() })
    }
    cache.delete(key)
    return read(pathValue)
  }

  /** Forget one workspace entirely (its overrides stop applying). */
  function remove(pathValue) {
    const key = workspaceKey(pathValue)
    if (key === '') return false
    try {
      rmSync(dirOf(key), { recursive: true, force: true })
      cache.delete(key)
      return true
    } catch (error) {
      logger?.warn?.('agentsoul: failed to remove workspace %s: %s', key, error?.message ?? error)
      return false
    }
  }

  return { root, resolve, list, read, write, remove, ensureWorkspace, summarize }
}
