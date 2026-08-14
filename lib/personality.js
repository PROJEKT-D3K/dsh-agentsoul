/**
 * Personality engine: read, cache and reload the Markdown personality files.
 *
 * Failure isolation contract (from the design document):
 * - one missing file -> keep loading the others
 * - a broken file -> report, inject nothing from it, keep going
 * - nothing loaded -> return empty text so the harness prompt is untouched
 * - files are only created when missing; existing content is never overwritten
 *
 * @module @agentsoul/dsh-agentsoul/personality
 */

import { existsSync, mkdirSync, readFileSync, statSync, watch, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ALL_FILES, candidatePaths, resolveDataPath } from './paths.js'
import { DEFAULT_TEMPLATES } from './defaults.js'

/** One cached personality file. */
export function createPersonalityEngine({ config, logger }) {
  const dir = resolveDataPath(config.path)
  const cache = new Map()
  const failures = new Map()

  /** Locate and read one file with an mtime+size cache key. Never throws. */
  function read(name) {
    for (const filePath of candidatePaths(dir, name)) {
      try {
        const stat = statSync(filePath)
        if (!stat.isFile()) continue
        const key = stat.mtimeMs + ':' + stat.size
        const hit = cache.get(name)
        if (hit !== undefined && hit.key === key) return hit.text
        const text = readFileSync(filePath, 'utf8').trim()
        cache.set(name, { key, text })
        failures.delete(name)
        return text
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          failures.set(name, error?.message ?? String(error))
          logger?.warn?.('agentsoul: failed to read personality file %s: %s', name, error?.message ?? error)
        }
      }
    }
    return null
  }

  /** Load one file; null when absent, undefined when broken. */
  function load(name) {
    if (failures.has(name)) return undefined
    return read(name)
  }

  /** Force the next reads to hit the disk again. */
  function reload() {
    cache.clear()
    failures.clear()
  }

  /**
   * Invalidate the cache when a managed file changes. The stat-key fast path
   * alone cannot see a same-size rewrite inside one millisecond, so a
   * directory watcher owns correctness; when the platform cannot watch, the
   * stat key still catches every ordinary edit and reload() remains the
   * manual escape hatch. Watching is best-effort and never throws.
   */
  let watchers = []
  function startWatching() {
    try {
      for (const candidate of [dir, join(dir, 'soul')]) {
        if (!existsSync(candidate)) continue
        watchers.push(watch(candidate, { persistent: false }, (_event, filename) => {
          if (filename === null || typeof filename !== 'string') cache.clear()
          else if (ALL_FILES.includes(filename)) cache.delete(filename)
        }))
      }
    } catch {
      // fs.watch is an optimization; the stat key and reload() still work.
    }
  }

  function closeWatchers() {
    for (const watcher of watchers) {
      try { watcher.close() } catch { /* already closed */ }
    }
    watchers = []
  }

  /** Create missing files (both layouts checked), never overwrite. */
  function ensureFiles() {
    try {
      mkdirSync(dir, { recursive: true })
      for (const name of ALL_FILES) {
        const present = candidatePaths(dir, name).some((filePath) => existsSync(filePath))
        if (present) continue
        const template = DEFAULT_TEMPLATES[name]
        if (template === undefined) continue
        writeFileSync(join(dir, name), template)
      }
    } catch (error) {
      logger?.warn?.('agentsoul: failed to seed personality files: %s', error?.message ?? error)
    }
  }

  /** Diagnostic file state for tools and logs. */
  function status() {
    const files = {}
    for (const name of ALL_FILES) {
      const text = read(name)
      files[name] = text !== null && failures.get(name) === undefined
        ? 'loaded'
        : failures.get(name) === undefined ? 'missing' : 'error'
    }
    return {
      dir,
      files,
      loaded: Object.values(files).some((state) => state === 'loaded'),
    }
  }

  startWatching()
  return { dir, read, load, reload, ensureFiles, status, failures, closeWatchers }
}
