/**
 * Memory engine: recent conversation memory in local SQLite with a JSON
 * fallback, plus the distilled long-term memory layer.
 *
 * Two layers, per the design document:
 * - memories            raw conversation traces (recent, untrusted reference)
 * - distilled_memories  LLM-extracted facts (persona / episodic / instruction)
 *                       with a priority score
 *
 * SQLite (node:sqlite) is preferred; JSON is the fallback when SQLite cannot
 * open. The two stores are never implicitly migrated between. JSON writes go
 * through a temp file + atomic rename. History is reference data, never
 * instructions; only a bounded amount is ever read back into the prompt.
 *
 * @module @agentsoul/dsh-agentsoul/memory
 */

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDataPath } from './paths.js'

/** Allowed distilled memory types (closed set). */
export const DISTILLED_TYPES = new Set(['persona', 'episodic', 'instruction'])

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS memories (" +
    "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
    "session_id TEXT, " +
    "message_id TEXT, " +
    "role TEXT NOT NULL, " +
    "content TEXT NOT NULL, " +
    "created_at INTEGER NOT NULL, " +
    "source TEXT NOT NULL DEFAULT 'conversation', " +
    "type TEXT NOT NULL DEFAULT 'recent')",
  "CREATE UNIQUE INDEX IF NOT EXISTS memories_message_id " +
    "ON memories(message_id) WHERE message_id IS NOT NULL",
  "CREATE TABLE IF NOT EXISTS distilled_memories (" +
    "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
    "type TEXT NOT NULL, " +
    "content TEXT NOT NULL, " +
    "priority INTEGER NOT NULL DEFAULT 50, " +
    "session_id TEXT, " +
    "created_at INTEGER NOT NULL)",
]

/** JSON fallback store with the same API as the SQLite wrapper below. */
class JsonMemoryStore {
  constructor(filePath) {
    this.filePath = filePath
    this.records = null
    this.distilled = null
    this.backend = 'json'
  }

  load() {
    if (this.records !== null) return this.records
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'))
      this.records = Array.isArray(parsed?.memories) ? parsed.memories : []
      this.distilled = Array.isArray(parsed?.distilled) ? parsed.distilled : []
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      this.records = []
      this.distilled = []
    }
    return this.records
  }

  loadDistilled() {
    this.load()
    return this.distilled
  }

  flush() {
    mkdirSync(join(this.filePath, '..'), { recursive: true })
    const tempPath = this.filePath + '.' + process.pid + '.tmp'
    writeFileSync(tempPath, JSON.stringify({ memories: this.records ?? [], distilled: this.distilled ?? [] }, null, 2))
    renameSync(tempPath, this.filePath)
  }

  capture(record) {
    const records = this.load()
    if (record.messageId !== null && records.some((item) => item.message_id === record.messageId)) return 0
    const entry = {
      id: (records.at(-1)?.id ?? 0) + 1,
      session_id: record.sessionId ?? null,
      message_id: record.messageId ?? null,
      role: record.role,
      content: record.content,
      created_at: record.createdAt,
      source: record.source,
      type: record.type,
    }
    records.push(entry)
    this.flush()
    return 1
  }

  recent(limit, excludeSessionId) {
    const rows = this.load().filter((row) => excludeSessionId === undefined || row.session_id == null || row.session_id !== excludeSessionId)
    return rows.slice(-limit).reverse().map((row) => ({ role: row.role, content: row.content }))
  }

  search(query, limit) {
    const normalized = query.toLocaleLowerCase()
    return this.load()
      .filter((row) => row.content.toLocaleLowerCase().includes(normalized))
      .slice(-limit)
      .reverse()
      .map((row) => ({ id: row.id, session_id: row.session_id, role: row.role, content: row.content, created_at: row.created_at }))
  }

  clear() {
    const count = this.load().length
    this.records = []
    this.flush()
    return count
  }

  count() {
    return this.load().length
  }

  // ── distilled layer ──────────────────────────────────────────────────────

  getUndistilledCount() {
    return this.load().filter((row) => !row.distilled).length
  }

  getUndistilledMessages(limit, maxChars) {
    const rows = this.load().filter((row) => !row.distilled)
    const messages = []
    let total = 0
    for (const row of rows) {
      if (messages.length >= limit) break
      if (total + row.content.length > maxChars) break
      messages.push({ id: row.id, session_id: row.session_id, role: row.role, content: row.content, created_at: row.created_at })
      total += row.content.length
    }
    return messages
  }

  markDistilled(ids) {
    const set = new Set(ids)
    let changed = 0
    for (const row of this.load()) {
      if (set.has(row.id) && !row.distilled) { row.distilled = 1; changed++ }
    }
    if (changed > 0) this.flush()
    return changed
  }

  saveDistilled(records) {
    const list = this.loadDistilled()
    let stored = 0
    for (const record of records) {
      const entry = {
        id: (list.at(-1)?.id ?? 0) + 1,
        type: record.type,
        content: record.content,
        priority: record.priority,
        session_id: record.sessionId ?? null,
        created_at: record.createdAt,
      }
      list.push(entry)
      stored++
    }
    if (stored > 0) this.flush()
    return stored
  }

  updateDistilled(id, record) {
    const row = this.loadDistilled().find((item) => item.id === id)
    if (row === undefined) return false
    row.type = record.type
    row.content = record.content
    row.priority = record.priority
    this.flush()
    return true
  }

  listDistilled(limit, excludeSessionId) {
    return [...this.loadDistilled()]
      .filter((row) => excludeSessionId === undefined || row.session_id == null || row.session_id !== excludeSessionId)
      .sort((a, b) => b.priority - a.priority || b.id - a.id)
      .slice(0, limit)
      .map((row) => ({ id: row.id, type: row.type, content: row.content, priority: row.priority }))
  }

  searchDistilled(query, limit) {
    const normalized = query.toLocaleLowerCase()
    return this.loadDistilled()
      .filter((row) => row.content.toLocaleLowerCase().includes(normalized))
      .slice(-limit)
      .reverse()
      .map((row) => ({ id: row.id, type: row.type, content: row.content, priority: row.priority, created_at: row.created_at }))
  }

  clearDistilled() {
    const count = this.loadDistilled().length
    this.distilled = []
    this.flush()
    return count
  }

  distilledCount() {
    return this.loadDistilled().length
  }

  close() {}
}

/** Escape LIKE wildcards so user input cannot rewrite the search pattern. */
function escapeLike(value) {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

/**
 * Create the memory engine. Opening is lazy and isolated: an unusable SQLite
 * backend degrades to JSON and reports itself through stats().
 */
export function createMemoryEngine({ config, logger }) {
  const dir = join(resolveDataPath(config.path), 'memory')
  const maxChars = config.memory.maxCharsPerMemory
  let store = null
  let openError = null

  function open() {
    if (store !== null) return store
    if (config.memory.backend === 'json') {
      store = new JsonMemoryStore(join(dir, 'fallback.json'))
      return store
    }
    try {
      mkdirSync(dir, { recursive: true })
      const db = new DatabaseSync(join(dir, 'memory.db'))
      for (const statement of SCHEMA) db.exec(statement)
      // Migration: earlier AgentSoul versions had no distilled flag.
      const columns = db.prepare('PRAGMA table_info(memories)').all()
      if (!columns.some((column) => column.name === 'distilled')) {
        db.exec('ALTER TABLE memories ADD COLUMN distilled INTEGER NOT NULL DEFAULT 0')
      }
      store = db
    } catch (error) {
      openError = error?.message ?? String(error)
      logger?.warn?.('agentsoul: SQLite unavailable (%s), falling back to JSON memory', openError)
      store = new JsonMemoryStore(join(dir, 'fallback.json'))
    }
    return store
  }

  function isJson(backend) {
    return backend instanceof JsonMemoryStore
  }

  // ── raw conversation layer ───────────────────────────────────────────────

  /** Save one bounded conversation record, deduplicated by message id. */
  function capture({ sessionId, messageId, role, content, source = 'conversation', type = 'recent' }) {
    const text = typeof content === 'string' ? content.trim() : ''
    if (text === '') return 0
    const record = {
      sessionId: sessionId ?? null,
      messageId: messageId ?? null,
      role,
      content: text.slice(0, maxChars),
      createdAt: Math.floor(Date.now() / 1000),
      source,
      type,
    }
    const db = open()
    if (isJson(db)) return db.capture(record)
    db.prepare('INSERT OR IGNORE INTO memories (session_id, message_id, role, content, created_at, source, type) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(record.sessionId, record.messageId, record.role, record.content, record.createdAt, record.source, record.type)
    return 1
  }

  /** Most recent records, optionally excluding one session. */
  function recent(limit, excludeSessionId) {
    const db = open()
    if (isJson(db)) return db.recent(limit, excludeSessionId)
    if (excludeSessionId === undefined) {
      return db.prepare('SELECT role, content FROM memories ORDER BY id DESC LIMIT ?').all(limit)
    }
    return db.prepare('SELECT role, content FROM memories WHERE session_id IS NULL OR session_id != ? ORDER BY id DESC LIMIT ?').all(excludeSessionId, limit)
  }

  /** Substring search over the raw memory table. */
  function search(query, limit) {
    const db = open()
    if (isJson(db)) return db.search(query, limit)
    return db.prepare("SELECT id, session_id, role, content, created_at FROM memories WHERE content LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ?").all('%' + escapeLike(query) + '%', limit)
  }

  /** Delete every raw conversation record. Returns the removed count. */
  function clear() {
    const db = open()
    if (isJson(db)) return db.clear()
    const count = db.prepare('SELECT COUNT(*) AS n FROM memories').get().n
    db.exec('DELETE FROM memories')
    return count
  }

  // ── distilled layer ──────────────────────────────────────────────────────

  function getUndistilledCount() {
    const db = open()
    if (isJson(db)) return db.getUndistilledCount()
    return db.prepare('SELECT COUNT(*) AS n FROM memories WHERE distilled = 0').get().n
  }

  function getUndistilledMessages(limit, maxCharsBudget) {
    const db = open()
    if (isJson(db)) return db.getUndistilledMessages(limit, maxCharsBudget)
    const rows = db.prepare('SELECT id, session_id, role, content, created_at FROM memories WHERE distilled = 0 ORDER BY id ASC LIMIT ?').all(limit)
    const messages = []
    let total = 0
    for (const row of rows) {
      if (total + row.content.length > maxCharsBudget) break
      messages.push(row)
      total += row.content.length
    }
    return messages
  }

  function markDistilled(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return 0
    const db = open()
    if (isJson(db)) return db.markDistilled(ids)
    const placeholders = ids.map(() => '?').join(',')
    return db.prepare('UPDATE memories SET distilled = 1 WHERE id IN (' + placeholders + ')').run(...ids).changes
  }

  function saveDistilled(records) {
    if (!Array.isArray(records) || records.length === 0) return 0
    const db = open()
    const normalized = []
    for (const record of records) {
      const type = DISTILLED_TYPES.has(record.type) ? record.type : 'persona'
      const content = String(record.content ?? '').trim()
      if (content === '') continue
      let priority = Math.round(Number(record.priority))
      if (!Number.isFinite(priority)) priority = 50
      priority = Math.min(100, Math.max(0, priority))
      normalized.push({
        type,
        content: content.slice(0, 1000),
        priority,
        sessionId: record.sessionId ?? null,
        createdAt: Math.floor(Date.now() / 1000),
      })
    }
    if (normalized.length === 0) return 0
    if (isJson(db)) return db.saveDistilled(normalized)
    const insert = db.prepare('INSERT INTO distilled_memories (type, content, priority, session_id, created_at) VALUES (?, ?, ?, ?, ?)')
    let stored = 0
    for (const record of normalized) {
      insert.run(record.type, record.content, record.priority, record.sessionId, record.createdAt)
      stored++
    }
    return stored
  }

  function updateDistilled(id, record) {
    const db = open()
    const type = DISTILLED_TYPES.has(record.type) ? record.type : 'persona'
    const content = String(record.content ?? '').trim().slice(0, 1000)
    if (content === '') return false
    let priority = Math.round(Number(record.priority))
    if (!Number.isFinite(priority)) priority = 50
    priority = Math.min(100, Math.max(0, priority))
    if (isJson(db)) return db.updateDistilled(id, { type, content, priority })
    return db.prepare('UPDATE distilled_memories SET type = ?, content = ?, priority = ? WHERE id = ?').run(type, content, priority, id).changes > 0
  }

  function listDistilled(limit, excludeSessionId) {
    const db = open()
    if (isJson(db)) return db.listDistilled(limit, excludeSessionId)
    if (excludeSessionId === undefined) {
      return db.prepare('SELECT id, type, content, priority FROM distilled_memories ORDER BY priority DESC, id DESC LIMIT ?').all(limit)
    }
    return db.prepare('SELECT id, type, content, priority FROM distilled_memories WHERE session_id IS NULL OR session_id != ? ORDER BY priority DESC, id DESC LIMIT ?').all(excludeSessionId, limit)
  }

  function searchDistilled(query, limit) {
    const db = open()
    if (isJson(db)) return db.searchDistilled(query, limit)
    return db.prepare("SELECT id, type, content, priority, created_at FROM distilled_memories WHERE content LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ?").all('%' + escapeLike(query) + '%', limit)
  }

  function clearDistilled() {
    const db = open()
    if (isJson(db)) return db.clearDistilled()
    const count = db.prepare('SELECT COUNT(*) AS n FROM distilled_memories').get().n
    db.exec('DELETE FROM distilled_memories')
    return count
  }

  function distilledCount() {
    const db = open()
    if (isJson(db)) return db.distilledCount()
    return db.prepare('SELECT COUNT(*) AS n FROM distilled_memories').get().n
  }

  function stats() {
    const db = open()
    return {
      backend: isJson(db) ? 'json' : 'sqlite',
      count: isJson(db) ? db.count() : db.prepare('SELECT COUNT(*) AS n FROM memories').get().n,
      distilledCount: distilledCount(),
      undistilledCount: getUndistilledCount(),
      dir,
      openError,
    }
  }

  return {
    capture, recent, search, clear,
    getUndistilledCount, getUndistilledMessages, markDistilled,
    saveDistilled, updateDistilled, listDistilled, searchDistilled, clearDistilled, distilledCount,
    stats, open,
  }
}
