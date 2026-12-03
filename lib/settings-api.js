/**
 * Same-origin HTTP API behind the "AgentSoul" settings page.
 *
 * The browser half never touches RPC: it edits personality text and presets
 * through these routes and nothing else, which keeps the failure modes to
 * plain HTTP.
 *
 * Routes (all under API_PREFIX):
 *   GET  /state?cwd=<dir>        live text + preset roster + workspace roster
 *   POST /global                 { file, text }      write the live personality text
 *   GET  /preset?id=<id>         one preset with its full text
 *   POST /preset/activate        { id }              switch the active preset
 *   POST /preset/save            { id?, name?, files?, from? }
 *   POST /preset/delete          { id }
 *   POST /workspace              { path, title?, enabled?, preset?, files? }
 *   POST /workspace/remove       { path }
 *   GET  /config                 every configurable field with its live value
 *   POST /config                 { patch: { 'memory.recentLimit': 20 } }
 *   POST /config/reset           drop the settings.json overlay
 *   POST /reload                 drop caches and re-read from disk
 *
 * "Live text" means the text actually injected: the active preset when one is
 * selected, otherwise the built-in default backed by the global files. Editing
 * in the page therefore always edits what is running, never a hidden copy.
 *
 * @module @agentsoul/dsh-agentsoul/settings-api
 */

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { workspaceKey } from './workspaces.js'
import { DEFAULT_PRESET_ID, DEFAULT_PRESET_NAME } from './presets.js'

/** Prefix the client half fetches from. */
export const API_PREFIX = '/api/agentsoul'

/** Global files the page may edit. STATE is editable but never a workspace override. */
const EDITABLE_GLOBAL = ['SOUL.md', 'IDENTITY.md', 'USER.md', 'STATE.md']

/** Files a preset snapshots (STATE.md stays global by design). */
const PRESET_SCOPE = ['SOUL.md', 'IDENTITY.md', 'USER.md']

/** Upper bound on one submitted body, to keep a stray paste from filling the disk. */
const MAX_TEXT = 200_000

/** Read a JSON request body with a hard size cap. */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_TEXT * 4) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(parsed !== null && typeof parsed === 'object' ? parsed : {})
      } catch (error) {
        reject(new Error('invalid JSON body: ' + (error?.message ?? error)))
      }
    })
    req.on('error', reject)
  })
}

/** Send one JSON response. */
function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

/** Bounded text from a request field. */
function boundedText(value) {
  if (typeof value !== 'string') return undefined
  return value.length > MAX_TEXT ? value.slice(0, MAX_TEXT) : value
}

/**
 * Build the request handler.
 * @param options.dataPath - AgentSoul data directory (for display and writes).
 * @param options.workspaces - the workspace store.
 * @param options.presets - the preset store.
 * @param options.personality - the personality engine (read/reload).
 * @param options.config - resolved config, for limits shown in the page.
 * @param options.runtime - the runtime config store (settings.json overlay).
 * @param options.onConfigChanged - callback `(changedKeys) => void`, called
 *   after a config save so the host can rebuild the affected engines.
 * @param options.logger - plugin logger.
 * @param options.knownWorkspaces - callback returning the merged roster.
 * @param options.currentState - callback `(cwd) => resolved override | null`.
 */
export function createSettingsApi({ dataPath, workspaces, presets, personality, config, runtime, onConfigChanged, logger, knownWorkspaces, currentState }) {
  /**
   * The preset the page edits: the active one, or the built-in default. The
   * built-in entry carries `entry: null` because its text lives in the global
   * files and is written through the personality engine.
   */
  function editorTarget() {
    const active = presets?.activeId?.() ?? DEFAULT_PRESET_ID
    if (active === DEFAULT_PRESET_ID) return { id: DEFAULT_PRESET_ID, name: DEFAULT_PRESET_NAME, entry: null }
    const entry = presets?.read?.(active) ?? null
    if (entry === null) return { id: DEFAULT_PRESET_ID, name: DEFAULT_PRESET_NAME, entry: null }
    return { id: entry.id, name: entry.name, entry }
  }

  /** Text of the live personality, keyed by file name. */
  function editorFiles(target) {
    const files = {}
    if (target.entry === null) {
      for (const name of EDITABLE_GLOBAL) {
        const text = personality?.read?.(name)
        files[name] = typeof text === 'string' ? text : ''
      }
      return files
    }
    for (const name of EDITABLE_GLOBAL) {
      files[name] = typeof target.entry.text?.[name] === 'string' ? target.entry.text[name] : ''
    }
    return files
  }

  function stateOf(cwd) {
    const target = editorTarget()
    const current = typeof cwd === 'string' && cwd !== '' ? currentState(cwd) : null
    return {
      dataPath,
      files: editorFiles(target),
      activePreset: target.id,
      editingPreset: target.entry === null ? null : { id: target.id, name: target.name },
      presets: presets?.list?.() ?? [],
      limits: { maxChars: config.context.maxChars },
      workspaces: knownWorkspaces(),
      current: current === null
        ? { cwd: typeof cwd === 'string' ? cwd : '', key: '', configured: false, enabled: true, preset: '', overrides: {} }
        : {
            cwd: current.path,
            key: current.key,
            configured: true,
            enabled: current.enabled,
            preset: current.preset ?? '',
            overrides: Object.fromEntries(Object.entries(current.overrides).map(([name, text]) => [name, text.length])),
          },
    }
  }

  /** Write one file of the live personality (default preset or active preset). */
  function writeLiveFile(name, text) {
    const clean = text.replace(/\r\n/g, '\n').trimEnd()
    const target = editorTarget()
    // STATE.md is deliberately global: it is the running task state, not part
    // of the persona, so it never travels with a preset.
    if (target.entry === null || name === 'STATE.md') {
      writeFileSync(join(dataPath, name), clean + '\n')
      personality?.reload?.()
      return { scope: DEFAULT_PRESET_ID }
    }
    presets.save(target.id, { files: { [name]: clean } })
    return { scope: target.id }
  }

  /** Normalize a submitted file map to the preset scope only. */
  function presetFiles(value) {
    const files = {}
    if (value === null || typeof value !== 'object') return files
    for (const [name, body] of Object.entries(value)) {
      if (!PRESET_SCOPE.includes(name)) continue
      const text = boundedText(body)
      if (text !== undefined) files[name] = text
    }
    return files
  }

  async function route(req, res, pathname) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = pathname.slice(API_PREFIX.length) || '/'

    if (req.method === 'GET' && path === '/state') {
      sendJson(res, 200, stateOf(url.searchParams.get('cwd') ?? ''))
      return
    }

    if (req.method === 'GET' && path === '/preset') {
      const id = url.searchParams.get('id') ?? DEFAULT_PRESET_ID
      const entry = presets?.read?.(id) ?? null
      if (entry === null) {
        sendJson(res, 404, { error: 'no such preset: ' + id })
        return
      }
      sendJson(res, 200, { preset: entry })
      return
    }

    if (req.method === 'GET' && path === '/workspace') {
      const workspacePath = url.searchParams.get('path') ?? ''
      const entry = workspacePath === '' ? null : workspaces.read(workspacePath)
      sendJson(res, 200, {
        workspace: entry === null
          ? { path: workspacePath, configured: false, enabled: true, preset: '', text: { 'SOUL.md': '', 'IDENTITY.md': '', 'USER.md': '' } }
          : { ...entry, configured: true, text: entry.text },
      })
      return
    }

    if (req.method === 'POST' && path === '/global') {
      const body = await readJsonBody(req)
      const name = String(body.file ?? '')
      if (!EDITABLE_GLOBAL.includes(name)) {
        sendJson(res, 400, { error: 'not an editable personality file: ' + name })
        return
      }
      const text = boundedText(body.text)
      if (text === undefined) {
        sendJson(res, 400, { error: 'text must be a string' })
        return
      }
      const written = writeLiveFile(name, text)
      sendJson(res, 200, { saved: true, file: name, chars: text.length, scope: written.scope, ...stateOf('') })
      return
    }

    if (req.method === 'POST' && path === '/preset/activate') {
      const body = await readJsonBody(req)
      const id = String(body.id ?? '').trim()
      try {
        const result = presets.setActive(id === '' ? DEFAULT_PRESET_ID : id)
        sendJson(res, 200, { activated: true, active: result.active, ...stateOf(String(body.cwd ?? '')) })
      } catch (error) {
        sendJson(res, 404, { error: String(error?.message ?? error) })
      }
      return
    }

    if (req.method === 'POST' && path === '/preset/save') {
      const body = await readJsonBody(req)
      const id = String(body.id ?? '').trim()
      const name = typeof body.name === 'string' ? body.name : ''
      const files = presetFiles(body.files)
      try {
        let preset
        if (id !== '') {
          preset = presets.save(id, { name, files })
        } else {
          // Explicit text wins; otherwise snapshot the named source, or the
          // live personality when no source is named.
          const options = { name }
          if (Object.keys(files).length > 0) options.files = files
          else options.from = String(body.from ?? DEFAULT_PRESET_ID)
          preset = presets.create(options)
        }
        sendJson(res, 200, { saved: true, preset: { id: preset.id, name: preset.name }, ...stateOf(String(body.cwd ?? '')) })
      } catch (error) {
        sendJson(res, 400, { error: String(error?.message ?? error) })
      }
      return
    }

    if (req.method === 'POST' && path === '/preset/delete') {
      const body = await readJsonBody(req)
      const id = String(body.id ?? '').trim()
      try {
        const removed = presets.remove(id)
        sendJson(res, 200, { removed, ...stateOf(String(body.cwd ?? '')) })
      } catch (error) {
        sendJson(res, 400, { error: String(error?.message ?? error) })
      }
      return
    }

    if (req.method === 'POST' && path === '/workspace') {
      const body = await readJsonBody(req)
      const workspacePath = String(body.path ?? '').trim()
      if (workspacePath === '') {
        sendJson(res, 400, { error: 'path is required' })
        return
      }
      const files = {}
      const incoming = body.files !== null && typeof body.files === 'object' ? body.files : {}
      for (const [name, value] of Object.entries(incoming)) {
        const text = boundedText(value)
        if (text !== undefined) files[name] = text
      }
      const saved = workspaces.write(workspacePath, {
        title: typeof body.title === 'string' ? body.title : undefined,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
        preset: typeof body.preset === 'string' ? body.preset : undefined,
        files,
      })
      sendJson(res, 200, { saved: true, workspace: saved, ...stateOf(workspacePath) })
      return
    }

    if (req.method === 'POST' && path === '/workspace/remove') {
      const body = await readJsonBody(req)
      const workspacePath = String(body.path ?? '').trim()
      const removed = workspacePath === '' ? false : workspaces.remove(workspacePath)
      sendJson(res, 200, { removed, ...stateOf(workspacePath) })
      return
    }

    if (req.method === 'GET' && path === '/config') {
      if (runtime === undefined) {
        sendJson(res, 503, { error: 'runtime config is unavailable' })
        return
      }
      sendJson(res, 200, { config: runtime.descriptor() })
      return
    }

    if (req.method === 'POST' && path === '/config') {
      if (runtime === undefined) {
        sendJson(res, 503, { error: 'runtime config is unavailable' })
        return
      }
      const body = await readJsonBody(req)
      const patch = body.patch !== null && typeof body.patch === 'object' ? body.patch : null
      if (patch === null) {
        sendJson(res, 400, { error: 'patch must be an object of dotted config keys' })
        return
      }
      try {
        const result = runtime.update(patch)
        if (result.changed.length > 0) {
          try {
            onConfigChanged?.(result.changed)
          } catch (error) {
            logger?.warn?.('agentsoul: config apply failed: %s', error?.message ?? error)
          }
        }
        sendJson(res, 200, {
          saved: result.saved,
          changed: result.changed,
          ...stateOf(String(body.cwd ?? '')),
          config: runtime.descriptor(),
        })
      } catch (error) {
        sendJson(res, 400, { error: String(error?.message ?? error) })
      }
      return
    }

    if (req.method === 'POST' && path === '/config/reset') {
      if (runtime === undefined) {
        sendJson(res, 503, { error: 'runtime config is unavailable' })
        return
      }
      const body = await readJsonBody(req)
      try {
        const result = runtime.reset()
        try {
          onConfigChanged?.(result.changed)
        } catch (error) {
          logger?.warn?.('agentsoul: config apply failed: %s', error?.message ?? error)
        }
        sendJson(res, 200, {
          reset: true,
          changed: result.changed,
          ...stateOf(String(body.cwd ?? '')),
          config: runtime.descriptor(),
        })
      } catch (error) {
        sendJson(res, 400, { error: String(error?.message ?? error) })
      }
      return
    }

    if (req.method === 'POST' && path === '/reload') {
      personality?.reload?.()
      const body = await readJsonBody(req)
      sendJson(res, 200, { reloaded: true, ...stateOf(String(body.cwd ?? '')) })
      return
    }

    sendJson(res, 404, { error: 'unknown route: ' + path })
  }

  return async function handle(req, res) {
    try {
      await route(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)
    } catch (error) {
      logger?.warn?.('agentsoul: settings API failed: %s', error?.message ?? error)
      if (!res.headersSent) sendJson(res, 500, { error: String(error?.message ?? error) })
      else res.end()
    }
  }
}

/** Stable key helper re-exported for the roster merge in index.js. */
export { workspaceKey }
