/**
 * Runtime configuration tests: the settings.json overlay, clamping and
 * validation, the secret handling, the API routes, and the live effect of a
 * save on the injected prompt (through a mock web server so the handler is the
 * one `apply()` really registers).
 *
 * Run: node tests/config.test.js
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveConfig, DEFAULT_RECENT_LIMIT } from '../lib/config.js'
import { createRuntimeConfig, FIELD_GROUPS, deepMerge } from '../lib/runtime-config.js'
import { createPersonalityEngine } from '../lib/personality.js'
import { createMemoryEngine } from '../lib/memory.js'
import { createSettingsApi, API_PREFIX } from '../lib/settings-api.js'
import { apply } from '../lib/index.js'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

function tempDir(label) {
  const dir = mkdtempSync(join(tmpdir(), 'agentsoul-config-' + label + '-'))
  writeFileSync(join(dir, 'SOUL.md'), 'soul text')
  writeFileSync(join(dir, 'IDENTITY.md'), 'identity text')
  writeFileSync(join(dir, 'USER.md'), 'user text')
  return dir
}

function runtimeFor(dir, base) {
  return createRuntimeConfig({ base: Object.assign({ path: dir }, base), logger: silentLogger })
}

// ───────────────────────────── overlay ─────────────────────────────

test('runtime: every documented option is exposed to the page', () => {
  const dir = tempDir('catalog')
  const runtime = runtimeFor(dir)
  const fields = runtime.descriptor().groups.flatMap((group) => group.fields)
  const keys = fields.map((field) => field.key)
  const expected = [
    'enabled',
    'personality.enabled', 'personality.soul', 'personality.identity', 'personality.user', 'personality.state',
    'memory.enabled', 'memory.backend', 'memory.recentLimit', 'memory.maxCharsPerMemory', 'memory.excludeCurrentSession',
    'context.maxChars',
    'distill.enabled', 'distill.provider', 'distill.model', 'distill.apiKey', 'distill.baseURL', 'distill.fallback',
    'distill.fallbackProvider', 'distill.fallbackModel', 'distill.threshold', 'distill.batch', 'distill.maxChars',
    'distill.maxOutputTokens', 'distill.temperature', 'distill.cooldownMs', 'distill.timeoutMs', 'distill.topLimit',
    'path', 'debug',
  ]
  for (const key of expected) assert.ok(keys.includes(key), 'missing config field: ' + key)
  // The data path is shown but cannot be changed from the page.
  const pathField = fields.find((field) => field.key === 'path')
  assert.equal(pathField.type, 'readonly')
  assert.equal(pathField.value, dir)
  assert.ok(FIELD_GROUPS.length >= 5)
})

test('runtime: a save writes settings.json and mutates the live config', () => {
  const dir = tempDir('save')
  const runtime = runtimeFor(dir)
  assert.equal(runtime.config.memory.recentLimit, DEFAULT_RECENT_LIMIT)

  const result = runtime.update({ 'memory.recentLimit': 25, 'personality.state': false })
  assert.deepEqual(result.changed.sort(), ['memory.recentLimit', 'personality.state'])
  assert.equal(runtime.config.memory.recentLimit, 25)
  assert.equal(runtime.config.personality.state, false)

  const file = join(dir, 'settings.json')
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.memory.recentLimit, 25)
  // No-op values are still stored verbatim (the page shows them as overridden).
  assert.equal(saved.personality.state, false)
})

test('runtime: values are clamped and invalid ones rejected', () => {
  const dir = tempDir('clamp')
  const runtime = runtimeFor(dir)
  runtime.update({ 'memory.recentLimit': 9999 })
  assert.equal(runtime.config.memory.recentLimit, 100)
  runtime.update({ 'distill.temperature': -1 })
  assert.equal(runtime.config.distill.temperature, 0)

  assert.throws(() => runtime.update({ 'nope.key': 1 }), /unknown config key/)
  assert.throws(() => runtime.update({ path: '/elsewhere' }), /read-only/)
  assert.throws(() => runtime.update({ 'memory.backend': 'mysql' }), /must be one of/)
  assert.throws(() => runtime.update({ 'memory.recentLimit': 'abc' }), /must be a number/)
})

test('runtime: the overlay wins over the row config; deleting it restores the row', () => {
  const dir = tempDir('overlay')
  const runtime = runtimeFor(dir, { memory: { recentLimit: 7 } })
  assert.equal(runtime.config.memory.recentLimit, 7)

  runtime.update({ 'memory.recentLimit': 30 })
  const reopened = runtimeFor(dir, { memory: { recentLimit: 7 } })
  assert.equal(reopened.config.memory.recentLimit, 30)

  reopened.reset()
  assert.equal(reopened.config.memory.recentLimit, 7)
  assert.equal(existsSync(join(dir, 'settings.json')), false)
})

test('runtime: the API key is write-only', () => {
  const dir = tempDir('secret')
  const runtime = runtimeFor(dir)
  const before = runtime.descriptor().groups.flatMap((group) => group.fields).find((field) => field.key === 'distill.apiKey')
  assert.equal(before.configured, false)
  assert.equal(before.value, undefined)

  runtime.update({ 'distill.apiKey': 'sk-test-123' })
  assert.equal(runtime.config.distill.apiKey, 'sk-test-123')
  const after = runtime.descriptor().groups.flatMap((group) => group.fields).find((field) => field.key === 'distill.apiKey')
  assert.equal(after.configured, true)
  assert.equal(after.value, undefined)
  assert.equal(JSON.stringify(runtime.descriptor()).includes('sk-test-123'), false)

  // An omitted key means "leave it alone"; an empty string clears it.
  runtime.update({ 'distill.threshold': 20 })
  assert.equal(runtime.config.distill.apiKey, 'sk-test-123')
  runtime.update({ 'distill.apiKey': '' })
  assert.equal(runtime.config.distill.apiKey, '')
})

test('runtime: a corrupt settings.json degrades to the row config', () => {
  const dir = tempDir('corrupt')
  writeFileSync(join(dir, 'settings.json'), '{ nope')
  const runtime = runtimeFor(dir, { memory: { recentLimit: 9 } })
  assert.equal(runtime.config.memory.recentLimit, 9)
  assert.equal(runtime.descriptor().overrides, false)
})

test('runtime: deepMerge keeps nested defaults intact', () => {
  const merged = deepMerge({ a: { b: 1, c: 2 } }, { a: { c: 3 } })
  assert.deepEqual(merged, { a: { b: 1, c: 3 } })
})

// ─────────────────────────── API routes ───────────────────────────

function makeReq(method, url, body) {
  const handlers = {}
  return {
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
      return this
    },
    destroy() {},
  }
}

async function call(handle, method, path, body) {
  const res = {
    statusCode: 0,
    body: '',
    setHeader() {},
    end(chunk) { this.body += chunk === undefined ? '' : String(chunk) },
    get headersSent() { return this.body !== '' },
    json() { return JSON.parse(this.body) },
  }
  await handle(makeReq(method, API_PREFIX + path, body), res)
  return res
}

test('api: /config lists fields, /config saves a patch, /config/reset clears it', async () => {
  const dir = tempDir('api')
  const config = resolveConfig({ path: dir })
  const runtime = runtimeFor(dir)
  const handle = createSettingsApi({
    dataPath: dir,
    workspaces: undefined,
    presets: undefined,
    personality: createPersonalityEngine({ config, logger: silentLogger }),
    config,
    runtime,
    logger: silentLogger,
    knownWorkspaces: () => [],
    currentState: () => null,
  })

  const listed = await call(handle, 'GET', '/config')
  assert.equal(listed.statusCode, 200)
  const groups = listed.json().config.groups
  assert.ok(groups.length > 0)
  const recent = groups.flatMap((group) => group.fields).find((field) => field.key === 'memory.recentLimit')
  assert.equal(recent.value, DEFAULT_RECENT_LIMIT)
  assert.equal(recent.default, DEFAULT_RECENT_LIMIT)

  const saved = await call(handle, 'POST', '/config', { patch: { 'memory.recentLimit': 12 } })
  assert.equal(saved.statusCode, 200)
  assert.deepEqual(saved.json().changed, ['memory.recentLimit'])
  assert.equal(saved.json().config.groups.flatMap((group) => group.fields).find((field) => field.key === 'memory.recentLimit').value, 12)

  const bad = await call(handle, 'POST', '/config', { patch: { 'memory.nope': 1 } })
  assert.equal(bad.statusCode, 400)
  assert.match(bad.json().error, /unknown config key/)

  const reset = await call(handle, 'POST', '/config/reset', {})
  assert.equal(reset.statusCode, 200)
  assert.equal(runtime.config.memory.recentLimit, DEFAULT_RECENT_LIMIT)
  assert.equal(reset.json().config.overrides, false)
})

// ─────────────────── live effect through apply() ───────────────────

/** Mock context that captures the settings handler apply() registers. */
function applyHarness(dir) {
  const sections = []
  const contexts = []
  const listeners = {}
  let handler = null
  const ctx = {
    logger: () => silentLogger,
    systemPrompt: {
      section: (entry) => sections.push(entry),
      context: (entry) => contexts.push(entry),
    },
    tools: { register: () => {} },
    on: (event, fn) => { listeners[event] = fn },
    effect: (fn) => fn(),
    get: (name) => (name === 'webServer'
      ? { register: (options) => { handler = options.handler; return () => {} } }
      : undefined),
  }
  apply(ctx, { path: dir })
  return { ctx, sections, contexts, listeners, handler }
}

function fieldOf(payload, key) {
  return payload.config.groups.flatMap((group) => group.fields).find((field) => field.key === key)
}

test('apply: a saved switch changes the prompt on the next request', async () => {
  const dir = tempDir('live')
  const { sections, handler } = applyHarness(dir)
  assert.ok(handler !== null, 'apply() did not register the settings route')

  const section = sections.find((entry) => entry.name === 'agentsoul:personality')
  assert.ok(section.text({}).includes('soul text'))

  const off = await call(handler, 'POST', '/config', { patch: { 'personality.soul': false } })
  assert.equal(off.statusCode, 200)
  const text = section.text({})
  assert.ok(!text.includes('soul text'), 'SOUL is still injected after it was disabled')
  assert.ok(text.includes('identity text'), 'disabling SOUL also dropped IDENTITY')

  const on = await call(handler, 'POST', '/config', { patch: { 'personality.soul': true } })
  assert.equal(on.statusCode, 200)
  assert.ok(section.text({}).includes('soul text'))
})

test('apply: the master switch and per-layer switches gate every contribution', async () => {
  const dir = tempDir('gates')
  const { sections, contexts, listeners, handler } = applyHarness(dir)
  const personality = sections.find((entry) => entry.name === 'agentsoul:personality')
  const stateContext = contexts.find((entry) => entry.name === 'agentsoul:state')
  const memoryContext = contexts.find((entry) => entry.name === 'agentsoul:memory')
  assert.ok(personality !== undefined && stateContext !== undefined && memoryContext !== undefined)

  // The settings-page switch keeps the page reachable, so it must not be the
  // boot-time off switch.
  await call(handler, 'POST', '/config', { patch: { enabled: false } })
  assert.equal(personality.text({}), '')
  assert.equal(stateContext.text({}), '')
  assert.equal(memoryContext.text({}), '')

  await call(handler, 'POST', '/config', { patch: { enabled: true } })
  assert.ok(personality.text({}).includes('soul text'))

  await call(handler, 'POST', '/config', { patch: { 'personality.state': false } })
  assert.equal(stateContext.text({}), '')
  await call(handler, 'POST', '/config', { patch: { 'personality.state': true } })

  // Capture stops while memory is disabled: a message must not be recorded.
  await call(handler, 'POST', '/config', { patch: { 'memory.enabled': false } })
  listeners['session/event']({ id: 's1' }, { type: 'user/message', data: { id: 'u1', content: [{ type: 'text', text: 'hidden' }], source: { kind: 'user' } } })
  await call(handler, 'POST', '/config', { patch: { 'memory.enabled': true } })
  assert.equal(memoryContext.text({ agent: { session: { id: 's2' } } }), '', 'a disabled memory layer still recorded a message')
})

test('apply: the context budget is read live, and the settings file survives a reload', async () => {
  const dir = tempDir('budget')
  const { sections, handler } = applyHarness(dir)
  const section = sections.find((entry) => entry.name === 'agentsoul:personality')

  const small = await call(handler, 'POST', '/config', { patch: { 'context.maxChars': 1000 } })
  assert.equal(small.statusCode, 200)
  assert.ok(section.text({}).length <= 1000)

  // A fresh activation over the same directory sees the saved override.
  const listed = await call(handler, 'GET', '/config')
  assert.equal(fieldOf(listed.json(), 'context.maxChars').value, 1000)
  const { sections: sections2 } = applyHarness(dir)
  const section2 = sections2.find((entry) => entry.name === 'agentsoul:personality')
  assert.ok(section2.text({}).length <= 1000)
})
