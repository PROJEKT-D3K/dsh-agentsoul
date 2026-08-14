/**
 * AgentSoul configuration: schemastery schema plus defensive resolution.
 * The Loader normalizes the row config through Config; apply() also
 * resolves defaults itself so direct calls (tests, standalone use) behave the
 * same way. All limits are enforced in code, not trusted from the file.
 *
 * @module @agentsoul/dsh-agentsoul/config
 */

import z from '@deepseek-ai/schemastery'

/** Default number of recent memory records injected per request. */
export const DEFAULT_RECENT_LIMIT = 10
/** Default maximum characters captured for one memory record. */
export const DEFAULT_MAX_CHARS_PER_MEMORY = 2000
/** Default maximum characters of the whole injected AgentSoul context. */
export const DEFAULT_CONTEXT_MAX_CHARS = 12000

/** Distillation defaults: trigger, batch, budget, cooldown. */
export const DEFAULT_DISTILL_THRESHOLD = 10
export const DEFAULT_DISTILL_BATCH = 20
export const DEFAULT_DISTILL_MAX_CHARS = 12000
export const DEFAULT_DISTILL_MAX_OUTPUT_TOKENS = 2000
export const DEFAULT_DISTILL_TEMPERATURE = 0.2
export const DEFAULT_DISTILL_COOLDOWN_MS = 10 * 60 * 1000
export const DEFAULT_DISTILL_TIMEOUT_MS = 60 * 1000
export const DEFAULT_DISTILL_TOP_LIMIT = 8

/** Schemastery schema the Loader normalizes the row config against. */
export const Config = z.object({
  /** Master switch: false mounts the row but contributes nothing. */
  enabled: z.boolean().default(true),
  /** AgentSoul data directory (SOUL.md etc.). Defaults to $DSH_HOME/agentsoul. */
  path: z.string(),
  personality: z.object({
    enabled: z.boolean().default(true),
    soul: z.boolean().default(true),
    identity: z.boolean().default(true),
    user: z.boolean().default(true),
    state: z.boolean().default(true),
  }),
  memory: z.object({
    enabled: z.boolean().default(true),
    backend: z.union([z.const('sqlite'), z.const('json')]).default('sqlite'),
    recentLimit: z.number().step(1).min(1).max(100).default(DEFAULT_RECENT_LIMIT),
    maxCharsPerMemory: z.number().step(1).min(100).max(100000).default(DEFAULT_MAX_CHARS_PER_MEMORY),
    excludeCurrentSession: z.boolean().default(true),
  }),
  context: z.object({
    maxChars: z.number().step(1).min(1000).max(200000).default(DEFAULT_CONTEXT_MAX_CHARS),
  }),
  distill: z.object({
    enabled: z.boolean().default(true),
    provider: z.string(),
    model: z.string(),
    apiKey: z.string(),
    baseURL: z.string(),
    fallback: z.boolean().default(true),
    fallbackProvider: z.string(),
    fallbackModel: z.string(),
    threshold: z.number().step(1).min(2).max(1000).default(DEFAULT_DISTILL_THRESHOLD),
    batch: z.number().step(1).min(1).max(100).default(DEFAULT_DISTILL_BATCH),
    maxChars: z.number().step(1).min(1000).max(100000).default(DEFAULT_DISTILL_MAX_CHARS),
    maxOutputTokens: z.number().step(1).min(256).max(8192).default(DEFAULT_DISTILL_MAX_OUTPUT_TOKENS),
    temperature: z.number().min(0).max(1).default(DEFAULT_DISTILL_TEMPERATURE),
    cooldownMs: z.number().step(1).min(0).max(3600000).default(DEFAULT_DISTILL_COOLDOWN_MS),
    timeoutMs: z.number().step(1).min(1000).max(300000).default(DEFAULT_DISTILL_TIMEOUT_MS),
    topLimit: z.number().step(1).min(1).max(50).default(DEFAULT_DISTILL_TOP_LIMIT),
  }),
  debug: z.boolean().default(false),
})

/** One fully resolved configuration with every default filled. */
export function resolveConfig(config) {
  const raw = config ?? {}
  const personality = raw.personality ?? {}
  const memory = raw.memory ?? {}
  const context = raw.context ?? {}
  const distill = raw.distill ?? {}
  return {
    enabled: raw.enabled !== false,
    path: typeof raw.path === 'string' ? raw.path : undefined,
    personality: {
      enabled: personality.enabled !== false,
      soul: personality.soul !== false,
      identity: personality.identity !== false,
      user: personality.user !== false,
      state: personality.state !== false,
    },
    memory: {
      enabled: memory.enabled !== false,
      backend: memory.backend === 'json' ? 'json' : 'sqlite',
      recentLimit: clampInt(memory.recentLimit, DEFAULT_RECENT_LIMIT, 1, 100),
      maxCharsPerMemory: clampInt(memory.maxCharsPerMemory, DEFAULT_MAX_CHARS_PER_MEMORY, 100, 100000),
      excludeCurrentSession: memory.excludeCurrentSession !== false,
    },
    context: {
      maxChars: clampInt(context.maxChars, DEFAULT_CONTEXT_MAX_CHARS, 1000, 200000),
    },
    distill: {
      enabled: distill.enabled !== false,
      provider: typeof distill.provider === 'string' ? distill.provider.trim() : '',
      model: typeof distill.model === 'string' ? distill.model.trim() : '',
      apiKey: typeof distill.apiKey === 'string' ? distill.apiKey.trim() : '',
      baseURL: typeof distill.baseURL === 'string' ? distill.baseURL.trim().replace(/\/$/, '') : '',
      fallback: distill.fallback !== false,
      fallbackProvider: typeof distill.fallbackProvider === 'string' ? distill.fallbackProvider.trim() : '',
      fallbackModel: typeof distill.fallbackModel === 'string' ? distill.fallbackModel.trim() : '',
      threshold: clampInt(distill.threshold, DEFAULT_DISTILL_THRESHOLD, 2, 1000),
      batch: clampInt(distill.batch, DEFAULT_DISTILL_BATCH, 1, 100),
      maxChars: clampInt(distill.maxChars, DEFAULT_DISTILL_MAX_CHARS, 1000, 100000),
      maxOutputTokens: clampInt(distill.maxOutputTokens, DEFAULT_DISTILL_MAX_OUTPUT_TOKENS, 256, 8192),
      temperature: clampNumber(distill.temperature, DEFAULT_DISTILL_TEMPERATURE, 0, 1),
      cooldownMs: clampInt(distill.cooldownMs, DEFAULT_DISTILL_COOLDOWN_MS, 0, 3600000),
      timeoutMs: clampInt(distill.timeoutMs, DEFAULT_DISTILL_TIMEOUT_MS, 1000, 300000),
      topLimit: clampInt(distill.topLimit, DEFAULT_DISTILL_TOP_LIMIT, 1, 50),
    },
    debug: raw.debug === true,
  }
}

function clampInt(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}
