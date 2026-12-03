/**
 * Personality preset tests: the preset store, the workspace pin, the
 * injection precedence (workspace override > preset > global file), the
 * settings API routes, and the `agentsoul_preset` tool.
 *
 * Run: node tests/presets.test.js
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveConfig } from '../lib/config.js'
import { createPersonalityEngine } from '../lib/personality.js'
import { createContextBuilder } from '../lib/context.js'
import { createWorkspaceStore } from '../lib/workspaces.js'
import { createPresetStore, DEFAULT_PRESET_ID, PRESET_FILES } from '../lib/presets.js'
import { createSettingsApi, API_PREFIX } from '../lib/settings-api.js'
import { apply } from '../lib/index.js'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

function tempDir(label) {
  return mkdtempSync(join(tmpdir(), 'agentsoul-preset-' + label + '-'))
}

/** Data directory with the three global files already written. */
function seededDir(label, soul = 'global soul', identity = 'global identity') {
  const dir = tempDir(label)
  writeFileSync(join(dir, 'SOUL.md'), soul)
  writeFileSync(join(dir, 'IDENTITY.md'), identity)
  writeFileSync(join(dir, 'USER.md'), 'global user')
  return dir
}

function stackFor(dir) {
  const config = resolveConfig({ path: dir })
  const personality = createPersonalityEngine({ config, logger: silentLogger })
  const presets = createPresetStore({ config, personality, logger: silentLogger })
  const workspaces = createWorkspaceStore({ config, logger: silentLogger })
  return { config, personality, presets, workspaces }
}

// ───────────────────────────── preset store ─────────────────────────────

test('presets: a fresh data directory has only the built-in default', () => {
  const dir = seededDir('fresh')
  const { presets } = stackFor(dir)
  const rows = presets.list()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, DEFAULT_PRESET_ID)
  assert.equal(rows[0].builtin, true)
  assert.equal(rows[0].active, true)
  assert.equal(rows[0].files['SOUL.md'], 'global soul'.length)
  assert.equal(presets.activeId(), DEFAULT_PRESET_ID)
  // The built-in preset is the global files, so there is no preset layer.
  assert.deepEqual(presets.text(DEFAULT_PRESET_ID), {})
})

test('presets: create snapshots the live text and never mutates its source', () => {
  const dir = seededDir('create')
  const { presets } = stackFor(dir)
  const created = presets.create({ name: '爱弥斯' })

  assert.notEqual(created.id, DEFAULT_PRESET_ID)
  assert.equal(created.name, '爱弥斯')
  assert.equal(created.text['SOUL.md'], 'global soul')
  assert.equal(created.text['USER.md'], 'global user')
  // The active selection is untouched by creating a preset.
  assert.equal(presets.activeId(), DEFAULT_PRESET_ID)

  presets.save(created.id, { files: { 'SOUL.md': 'preset soul', 'IDENTITY.md': '' } })
  assert.equal(readFileSync(join(dir, 'SOUL.md'), 'utf8').trim(), 'global soul')
  assert.equal(presets.read(created.id).text['SOUL.md'], 'preset soul')
  // A preset that carries no text for a file leaves that file to the global layer.
  assert.equal(presets.text(created.id)['IDENTITY.md'], undefined)
})

test('presets: creation copies another preset by id and de-duplicates names', () => {
  const dir = seededDir('copy')
  const { presets } = stackFor(dir)
  const first = presets.create({ name: '甲', files: { 'SOUL.md': 'soul A' } })
  const copy = presets.create({ name: '甲', from: first.id })
  assert.equal(copy.name, '甲 (2)')
  assert.equal(copy.text['SOUL.md'], 'soul A')
})

test('presets: activation is selection-only, survives a reload and falls back', () => {
  const dir = seededDir('activate')
  const { config, personality, presets } = stackFor(dir)
  const created = presets.create({ name: 'B', files: { 'SOUL.md': 'soul B' } })

  presets.setActive(created.id)
  assert.equal(presets.activeId(), created.id)
  assert.equal(presets.list().find((row) => row.id === created.id).active, true)

  // A fresh store over the same directory reads the persisted activation.
  const reopened = createPresetStore({ config, personality, logger: silentLogger })
  assert.equal(reopened.activeId(), created.id)

  // Activation must not rewrite anything.
  assert.equal(readFileSync(join(dir, 'SOUL.md'), 'utf8').trim(), 'global soul')

  reopened.setActive(DEFAULT_PRESET_ID)
  assert.equal(reopened.activeId(), DEFAULT_PRESET_ID)
  assert.throws(() => reopened.setActive('p-doesnotexist'), /no such preset/)
})

test('presets: deleting the active preset clears the activation; default cannot be deleted', () => {
  const dir = seededDir('delete')
  const { presets } = stackFor(dir)
  const created = presets.create({ name: 'C' })
  presets.setActive(created.id)
  assert.equal(presets.remove(created.id), true)
  assert.equal(presets.activeId(), DEFAULT_PRESET_ID)
  assert.equal(presets.read(created.id), null)
  assert.throws(() => presets.remove(DEFAULT_PRESET_ID), /cannot be deleted/)
})

test('presets: rename updates the roster only', () => {
  const dir = seededDir('rename')
  const { presets } = stackFor(dir)
  const created = presets.create({ name: 'old' })
  const renamed = presets.rename(created.id, 'new name')
  assert.equal(renamed.name, 'new name')
  assert.equal(renamed.text['SOUL.md'], 'global soul')
  assert.throws(() => presets.rename(DEFAULT_PRESET_ID, 'nope'), /built-in preset/)
})

test('presets: a corrupt index degrades to the default preset', () => {
  const dir = seededDir('corrupt')
  mkdirSync(join(dir, 'presets'), { recursive: true })
  writeFileSync(join(dir, 'presets', 'index.json'), '{ not json')
  const { presets } = stackFor(dir)
  assert.equal(presets.activeId(), DEFAULT_PRESET_ID)
  assert.equal(presets.list().length, 1)
})

// ───────────────────────── injection precedence ─────────────────────────

test('context: workspace override beats preset, preset beats the global file', () => {
  const dir = seededDir('context')
  const { personality, config } = stackFor(dir)
  const builder = createContextBuilder({
    personality,
    memory: { recent: () => [], listDistilled: () => [] },
    config,
    logger: silentLogger,
  })

  assert.ok(builder.stableSection().includes('global soul'))
  assert.ok(builder.stableSection(undefined, { 'SOUL.md': 'preset soul' }).includes('preset soul'))
  assert.ok(!builder.stableSection(undefined, { 'SOUL.md': 'preset soul' }).includes('global soul'))
  const both = builder.stableSection({ 'SOUL.md': 'workspace soul' }, { 'SOUL.md': 'preset soul' })
  assert.ok(both.includes('workspace soul'))
  // Files the preset does not carry still come from the global layer.
  assert.ok(both.includes('global identity'))
})

test('workspaces: a pinned preset is stored and reported', () => {
  const dir = seededDir('pin')
  const { workspaces } = stackFor(dir)
  const target = join(dir, 'project')
  mkdirSync(target, { recursive: true })

  workspaces.write(target, { enabled: true, preset: 'p-some-preset' })
  const resolved = workspaces.resolve(target)
  assert.equal(resolved.preset, 'p-some-preset')
  assert.equal(workspaces.list()[0].preset, 'p-some-preset')

  // '' means "follow the globally active preset".
  workspaces.write(target, { preset: '' })
  assert.equal(workspaces.resolve(target).preset, '')
})

test('apply: activation and a workspace pin reach the injected section', () => {
  const dir = seededDir('apply')
  const { presets, workspaces } = stackFor(dir)
  const preset = presets.create({ name: 'pinned', files: { 'SOUL.md': 'preset soul' } })

  const sections = []
  const ctx = {
    logger: () => silentLogger,
    systemPrompt: {
      section: (entry) => sections.push(entry),
      context: () => {},
    },
    tools: { register: () => {} },
    on: () => {},
  }
  apply(ctx, { path: dir })

  const section = sections.find((s) => s.name === 'agentsoul:personality')
  assert.ok(section !== undefined)
  assert.ok(section.text({}).includes('global soul'))

  presets.setActive(preset.id)
  assert.ok(section.text({}).includes('preset soul'), 'the active preset is injected')
  assert.ok(!section.text({}).includes('global soul'))

  const workspace = join(dir, 'proj')
  mkdirSync(workspace, { recursive: true })
  workspaces.write(workspace, { preset: DEFAULT_PRESET_ID })
  const pinned = section.text({ agent: { session: { header: { cwd: workspace } } } })
  assert.ok(pinned.includes('global soul'), 'a workspace pin overrides the global activation')

  // A pin pointing at a preset that was deleted degrades to the global
  // activation — deleting a preset must never silently swap in other text.
  workspaces.write(workspace, { preset: 'p-doesnotexist' })
  const stale = section.text({ agent: { session: { header: { cwd: workspace } } } })
  assert.ok(stale.includes('preset soul'), 'a stale pin falls back to the active preset')
})

// ───────────────────────────── settings API ─────────────────────────────

function makeReq(method, url, body) {
  const handlers = {}
  const req = {
    method,
    url,
    on(event, handler) {
      ;(handlers[event] = handlers[event] || []).push(handler)
      if (event === 'end') {
        setImmediate(() => {
          const payload = body === undefined ? '' : JSON.stringify(body)
          if (payload !== '') for (const emit of handlers.data || []) emit(Buffer.from(payload))
          for (const emit of handlers.end || []) emit()
        })
      }
      return req
    },
    destroy() {},
  }
  return req
}

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    end(chunk) { this.body += chunk === undefined ? '' : String(chunk) },
    get headersSent() { return this.body !== '' },
    json() { return JSON.parse(this.body) },
  }
}

async function call(handle, method, path, body) {
  const res = makeRes()
  await handle(makeReq(method, path, body), res)
  return res
}

function apiFor(dir) {
  const stack = stackFor(dir)
  const handle = createSettingsApi({
    dataPath: dir,
    workspaces: stack.workspaces,
    presets: stack.presets,
    personality: stack.personality,
    config: stack.config,
    logger: silentLogger,
    knownWorkspaces: () => [],
    currentState: (cwd) => stack.workspaces.resolve(cwd),
  })
  return { handle, ...stack }
}

test('settings api: state reports the roster, the activation and the live text', async () => {
  const dir = seededDir('api-state')
  const { handle } = apiFor(dir)
  const res = await call(handle, 'GET', API_PREFIX + '/state')
  const body = res.json()
  assert.equal(res.statusCode, 200)
  assert.equal(body.activePreset, DEFAULT_PRESET_ID)
  assert.equal(body.editingPreset, null)
  assert.equal(body.files['SOUL.md'], 'global soul')
  assert.equal(body.presets.length, 1)
  assert.equal(body.presets[0].builtin, true)
})

test('settings api: save, activate, delete — and edits follow the active preset', async () => {
  const dir = seededDir('api-flow')
  const { handle, presets } = apiFor(dir)

  const saved = await call(handle, 'POST', API_PREFIX + '/preset/save', { name: '新人格', from: DEFAULT_PRESET_ID })
  assert.equal(saved.statusCode, 200)
  const id = saved.json().preset.id
  assert.equal(saved.json().presets.length, 2)

  const activated = await call(handle, 'POST', API_PREFIX + '/preset/activate', { id })
  assert.equal(activated.statusCode, 200)
  assert.equal(activated.json().activePreset, id)
  assert.equal(activated.json().editingPreset.name, '新人格')

  // With a preset active, /global edits the preset, not the global file.
  const written = await call(handle, 'POST', API_PREFIX + '/global', { file: 'SOUL.md', text: 'edited in page' })
  assert.equal(written.statusCode, 200)
  assert.equal(written.json().scope, id)
  assert.equal(readFileSync(join(dir, 'SOUL.md'), 'utf8').trim(), 'global soul')
  assert.equal(presets.read(id).text['SOUL.md'], 'edited in page')

  // STATE.md stays global even while a preset is active.
  await call(handle, 'POST', API_PREFIX + '/global', { file: 'STATE.md', text: 'task state' })
  assert.equal(readFileSync(join(dir, 'STATE.md'), 'utf8').trim(), 'task state')
  assert.equal(presets.read(id).text['STATE.md'], undefined)

  const removed = await call(handle, 'POST', API_PREFIX + '/preset/delete', { id })
  assert.equal(removed.statusCode, 200)
  assert.equal(removed.json().activePreset, DEFAULT_PRESET_ID)
  assert.equal(removed.json().files['SOUL.md'], 'global soul')
})

test('settings api: unknown preset ids and the read-only built-in surface as errors', async () => {
  const dir = seededDir('api-errors')
  const { handle } = apiFor(dir)
  const missing = await call(handle, 'POST', API_PREFIX + '/preset/activate', { id: 'p-nope' })
  assert.equal(missing.statusCode, 404)
  assert.match(missing.json().error, /no such preset/)

  const builtin = await call(handle, 'POST', API_PREFIX + '/preset/save', { id: DEFAULT_PRESET_ID, files: { 'SOUL.md': 'x' } })
  assert.equal(builtin.statusCode, 400)
  assert.match(builtin.json().error, /built-in preset/)

  const unknown = await call(handle, 'GET', API_PREFIX + '/nothing')
  assert.equal(unknown.statusCode, 404)
})

test('settings api: a workspace can pin a preset through the workspace route', async () => {
  const dir = seededDir('api-workspace')
  const { handle, presets } = apiFor(dir)
  const created = presets.create({ name: 'pinned', files: { 'SOUL.md': 'pinned soul' } })
  const target = join(dir, 'proj')
  mkdirSync(target, { recursive: true })

  const pinned = await call(handle, 'POST', API_PREFIX + '/workspace', { path: target, preset: created.id })
  assert.equal(pinned.statusCode, 200)
  assert.equal(pinned.json().workspace.preset, created.id)
  assert.equal(pinned.json().current.preset, created.id)
})

// ───────────────────────────── preset tool ─────────────────────────────

function toolContext() {
  const tools = []
  const ctx = {
    logger: () => silentLogger,
    systemPrompt: { section: () => {}, context: () => {} },
    tools: { register: (definition) => tools.push(definition) },
    on: () => {},
  }
  return { tools, ctx }
}

test('tool: agentsoul_preset lists, creates, activates and deletes', async () => {
  const dir = seededDir('tool')
  const { tools, ctx } = toolContext()
  apply(ctx, { path: dir })
  const tool = tools.find((t) => t.name === 'agentsoul_preset')
  assert.ok(tool !== undefined)

  const created = await tool.execute({ action: 'create', name: '工具预设' })
  assert.equal(created.presets.length, 2)
  const id = created.preset.id

  const activated = await tool.execute({ action: 'activate', id })
  assert.equal(activated.active, id)

  const listed = await tool.execute({ action: 'list' })
  assert.equal(listed.active, id)
  assert.equal(listed.presets.filter((row) => row.active).length, 1)

  const renamed = await tool.execute({ action: 'rename', id, name: '改名' })
  assert.equal(renamed.preset.name, '改名')

  const deleted = await tool.execute({ action: 'delete', id })
  assert.equal(deleted.active, DEFAULT_PRESET_ID)
  assert.equal(deleted.presets.length, 1)

  await assert.rejects(() => tool.execute({ action: 'nope' }), /unknown action/)
  // The built-in preset keeps its name and text; PRESET_FILES stays the scope.
  assert.deepEqual(PRESET_FILES, ['SOUL.md', 'IDENTITY.md', 'USER.md'])
})
