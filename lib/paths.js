/**
 * Data directory resolution. The default lives under the harness home so the
 * personality and memory follow the DeepSeek Harness installation; an
 * explicit config path or the legacy AGENTSOUL_DIR override wins.
 *
 * Personality files may live flat in the data directory or in a legacy
 * soul/ subdirectory; both layouts are supported.
 *
 * @module @agentsoul/dsh-agentsoul/paths
 */

import { join } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

/** Personality files injected into the prompt (order is the doc's structure). */
export const PERSONALITY_FILES = ['IDENTITY.md', 'SOUL.md', 'USER.md', 'STATE.md']

/** Maintenance files created on first boot but never injected. */
export const META_FILES = ['TUNING.md', 'CHANGELOG.md']

/** All files the plugin manages (create-if-missing, never overwrite). */
export const ALL_FILES = [...PERSONALITY_FILES, ...META_FILES]

/**
 * Resolve the AgentSoul data directory.
 * @param configured - the config path value, if any.
 * @returns the absolute directory to use.
 */
export function resolveDataPath(configured) {
  if (typeof configured === 'string' && configured.trim() !== '') return configured
  if (typeof process.env.AGENTSOUL_DIR === 'string' && process.env.AGENTSOUL_DIR.trim() !== '') {
    return process.env.AGENTSOUL_DIR
  }
  return dshHomePath('agentsoul')
}

/**
 * Candidate on-disk locations for one personality file: the flat layout
 * first, then the legacy soul/ subdirectory layout.
 * @param dir - the resolved data directory.
 * @param name - one personality file name.
 * @returns candidate absolute paths in lookup order.
 */
export function candidatePaths(dir, name) {
  return [join(dir, name), join(dir, 'soul', name)]
}
