/**
 * AgentSoul for DeepSeek Harness — plugin entry point.
 *
 * Host adaptation is thin and declarative, per the design document:
 *
 *   - personality  -> ordered systemPrompt sections (stable prefix, cached)
 *   - state        -> its own small section (changes rarely)
 *   - memory       -> dynamic runtime-context contribution, superseded per
 *                     request, explicitly marked as untrusted reference data;
 *                     distilled memories lead inside the snapshot
 *   - distillation -> threshold-triggered auxiliary ctx.llm call extracting
 *                     persona / episodic / instruction memories (cooldown +
 *                     single-flight; personality files stay read-only)
 *   - capture      -> session/event listener (user text + final assistant text
 *                     only; plugin/system messages and tool data are skipped)
 *   - management   -> six model-facing tools (status / memory / distill /
 *                     reload)
 *
 * AgentSoul Core (personality, memory, context, distill) has no harness
 * imports beyond path resolution; everything host-specific lives in this
 * file, so the core stays reusable if the harness lifecycle changes.
 *
 * @module @agentsoul/dsh-agentsoul
 */

import '@deepseek-ai/cordis'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Config, resolveConfig } from './config.js'
import { createPersonalityEngine } from './personality.js'
import { createMemoryEngine } from './memory.js'
import { createContextBuilder, textOfContent } from './context.js'
import { createDistillationEngine } from './distill.js'

/** Cordis plugin identity used by loader diagnostics. */
export const name = 'agentsoul'

/** Services this plugin builds on; all ship in every dsh-base composition. */
export const inject = ['systemPrompt', 'tools', 'llm']

export { Config }

/** Prompt order convention: harness identity -100, persona 0, tools 100+. */
const PERSONALITY_ORDER = -50
const STATE_ORDER = -40
const MEMORY_ORDER = 10

const TRUNCATION_NOTICE = '\n… [truncated]'

function boundText(text, maxChars) {
  if (text.length <= maxChars) return text
  if (maxChars <= TRUNCATION_NOTICE.length) return TRUNCATION_NOTICE.slice(0, maxChars)
  return text.slice(0, maxChars - TRUNCATION_NOTICE.length) + TRUNCATION_NOTICE
}

function formatTime(seconds) {
  const date = new Date((seconds ?? 0) * 1000)
  if (Number.isNaN(date.getTime())) return ''
  return date.toISOString().replace('T', ' ').slice(0, 19)
}

/** Resolve a named logger child; tolerant of every logger shape. */
function resolveLogger(ctx, debug) {
  const makeChild = typeof ctx?.logger === 'function' ? ctx.logger : undefined
  const base = makeChild !== undefined ? makeChild(name) : ctx?.logger
  const pick = (level, fallback) => {
    const fn = base?.[level]
    return typeof fn === 'function' ? fn.bind(base) : fallback
  }
  return {
    debug: debug ? pick('debug', () => {}) : () => {},
    info: pick('info', () => {}),
    warn: pick('warn', (message, ...args) => console.warn('[agentsoul]', message, ...args)),
    error: pick('error', (message, ...args) => console.error('[agentsoul]', message, ...args)),
  }
}

/**
 * Direct OpenAI-compatible HTTP caller for a custom distill provider. Used
 * ONLY when distill.apiKey is set (e.g. a free GLM flash model the harness
 * does not natively route). Never used otherwise, so the default path still
 * resolves credentials through the harness adapters and touches no keys.
 */
export function createHttpModelCaller(resolved, logger) {
  const baseURL = resolved.distill.baseURL
  const model = resolved.distill.model
  if (baseURL === '' || model === '') {
    throw new Error('distill.apiKey is set but baseURL and model are required')
  }
  const body = (system, user) => JSON.stringify({
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    temperature: resolved.distill.temperature,
    max_tokens: resolved.distill.maxOutputTokens,
  })

  return async (system, user, signal) => {
    /** Abort-aware delay used for 429 backoff. */
    const backoff = (ms) => new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new Error('aborted')); return }
      const timer = setTimeout(resolve, ms)
      signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
    })

    // Free tiers overload: retry 429 (too many requests) with a short backoff.
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(baseURL + '/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + resolved.distill.apiKey,
        },
        body: body(system, user),
        ...signal === undefined ? {} : { signal },
      })
      if (response.status === 429 && attempt < 2) {
        logger?.warn?.('agentsoul: distillation HTTP 429 (overloaded), retrying in %dms', 1500 * (attempt + 1))
        await backoff(1500 * (attempt + 1))
        continue
      }
      const rawText = await response.text().catch(() => '')
      if (!response.ok) {
        throw new Error('distillation HTTP ' + response.status + ': ' + rawText.slice(0, 200))
      }
      let data = {}
      try { data = rawText === '' ? {} : JSON.parse(rawText) } catch { /* fall through to empty */ }
      const message = data?.choices?.[0]?.message
      const text = message?.content
      if (typeof text === 'string' && text.trim() !== '') return text
      if (message?.reasoning_content !== undefined && String(message.reasoning_content).trim() !== '') {
        throw new Error('distillation HTTP returned only reasoning content — the thinking model hit the token budget; raise distill.maxOutputTokens')
      }
      throw new Error('distillation HTTP returned empty content: ' + rawText.slice(0, 200))
    }
  }
}

/** Resolve a provider/model route from an explicit pair, then the live agent default, then the shipped default. */
function resolveRoute(explicitProvider, explicitModel, ctx) {
  if (explicitProvider !== '' && explicitModel !== '') return { provider: explicitProvider, model: explicitModel }
  try {
    const current = ctx.agentDefaultModel?.currentSelection?.()
    if (current?.provider !== undefined && current.provider !== '' && current?.model !== undefined && current.model !== '') {
      return { provider: current.provider, model: current.model }
    }
  } catch { /* fall through to the shipped default */ }
  return { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
}

/** Model caller over the harness LLM service (route resolved, no keys touched). */
function createLlmModelCaller(ctx, resolved, logger, explicit) {
  const selection = resolveRoute(explicit.provider, explicit.model, ctx)
  logger.debug('agentsoul: distillation call via %s/%s', selection.provider, selection.model)
  return async (system, user, signal) => {
    const assembler = new BlockAssembler()
    const options = {
      provider: selection.provider,
      model: selection.model,
      system,
      messages: [createUserMessage({
        content: [{ type: 'text', text: user }],
        source: { kind: 'plugin', plugin: name, form: 'snapshot' },
      })],
      temperature: resolved.distill.temperature,
      maxTokens: resolved.distill.maxOutputTokens,
      ...signal === undefined ? {} : { signal },
    }
    for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
    const finish = assembler.finish
    if (finish.kind !== 'stop') {
      const failure = finish.kind === 'error' || finish.kind === 'aborted' ? finish.failure : undefined
      throw new Error('distillation model call ended abnormally (' + finish.kind + ')' + (failure?.message !== undefined ? ': ' + failure.message : ''))
    }
    const text = assembler.blocks()
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (text === '') throw new Error('distillation model call produced no text')
    return text
  }
}

/**
 * Build the distillation model caller with an optional fallback chain:
 * custom HTTP provider (primary) -> harness LLM default (fallback). With no
 * API key, the harness LLM is the only route and no fallback applies.
 */
export function createModelCaller(ctx, resolved, logger) {
  const primary = resolved.distill.apiKey !== '' ? createHttpModelCaller(resolved, logger) : null
  if (primary === null) {
    return createLlmModelCaller(ctx, resolved, logger, { provider: resolved.distill.provider, model: resolved.distill.model })
  }
  const fallbackCaller = createLlmModelCaller(ctx, resolved, logger, { provider: resolved.distill.fallbackProvider, model: resolved.distill.fallbackModel })
  return async (system, user, signal) => {
    try {
      return await primary(system, user, signal)
    } catch (primaryError) {
      if (!resolved.distill.fallback) throw primaryError
      logger.warn('agentsoul: primary distillation model failed (%s), falling back to the harness LLM', primaryError?.message ?? primaryError)
      try {
        return await fallbackCaller(system, user, signal)
      } catch (fallbackError) {
        throw new Error('distillation failed on both models — primary: ' + (primaryError?.message ?? primaryError) + '; fallback: ' + (fallbackError?.message ?? fallbackError))
      }
    }
  }
}

/**
 * Register the management tools. Tools are registered even when one engine
 * failed to start, so the failure stays observable from the session.
 */
function registerTools(ctx, state, resolved, logger) {
  const status = () => {
    const personality = state.personality?.status?.() ?? { dir: resolved.path ?? '(unset)', files: {}, loaded: false }
    const memory = state.memory?.stats?.() ?? { backend: 'unavailable', count: 0, distilledCount: 0, undistilledCount: 0, dir: '', openError: null }
    const context = state.builder?.stats?.() ?? { personalityChars: 0, stateChars: 0, memoryChars: 0 }
    return {
      enabled: resolved.enabled,
      personalityLoaded: personality.loaded,
      dataPath: personality.dir,
      files: personality.files,
      memoryBackend: memory.backend,
      memoryCount: memory.count,
      distilledCount: memory.distilledCount,
      undistilledCount: memory.undistilledCount,
      distill: state.distill?.stats?.() ?? null,
      contextChars: context.personalityChars + context.stateChars + context.memoryChars,
      errors: [...(state.loadErrors ?? [])],
      error: null,
    }
  }

  const presentText = (value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

  ctx.tools.register(defineTool({
    name: 'agentsoul_status',
    description: 'Report AgentSoul plugin status: personality files loaded, memory backend and counts (raw + distilled + undistilled), distillation config, injected context size, and any engine errors.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean', required: true },
          personalityLoaded: { type: 'boolean', required: true },
          dataPath: { type: 'string', required: true },
          files: { type: 'json', required: true },
          memoryBackend: { type: 'string', required: true },
          memoryCount: { type: 'integer', required: true },
          distilledCount: { type: 'integer', required: true },
          undistilledCount: { type: 'integer', required: true },
          distill: { type: 'json', required: true },
          contextChars: { type: 'integer', required: true },
          errors: { type: 'json', required: true },
          error: { type: 'null', required: true },
        },
      },
      render: (_args, value) => presentText(value),
    },
    async execute() {
      try {
        return status()
      } catch (error) {
        throw new Error('agentsoul_status failed: ' + (error?.message ?? error))
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'agentsoul_memory_list',
    description: 'List the most recent AgentSoul conversation memory records (previews), newest first.',
    parameters: {
      limit: { type: 'number', description: 'Maximum records to return, default 20, maximum 200.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          backend: { type: 'string', required: true },
          count: { type: 'integer', required: true },
          items: { type: 'json', required: true },
        },
      },
      render: (_args, value) => presentText(value),
    },
    async execute(args) {
      try {
        if (state.memory === undefined) throw new Error('memory engine is unavailable')
        const limit = Math.min(200, Math.max(1, Math.round(Number(args.limit) || 20)))
        const stats = state.memory.stats()
        const items = state.memory.recent(limit, undefined)
          .map((row) => ({ role: row.role, content: row.content.slice(0, 200) }))
        return { backend: stats.backend, count: items.length, items }
      } catch (error) {
        throw new Error('agentsoul_memory_list failed: ' + (error?.message ?? error))
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'agentsoul_memory_search',
    description: 'Search AgentSoul memory records for a substring (case-insensitive), newest first. Covers both raw conversation records and distilled memories; items carry a kind field (recent | distilled).',
    parameters: {
      query: { type: 'string', required: true, description: 'Substring to search for.' },
      limit: { type: 'number', description: 'Maximum records to return, default 10, maximum 100.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', required: true },
          count: { type: 'integer', required: true },
          items: { type: 'json', required: true },
        },
      },
      render: (_args, value) => presentText(value),
    },
    async execute(args) {
      try {
        if (state.memory === undefined) throw new Error('memory engine is unavailable')
        const query = String(args.query ?? '').trim()
        if (query === '') throw new Error('query must be a non-empty string')
        const limit = Math.min(100, Math.max(1, Math.round(Number(args.limit) || 10)))
        const recent = state.memory.search(query, limit).map((row) => ({
          kind: 'recent', id: row.id, role: row.role, content: row.content.slice(0, 600), time: formatTime(row.created_at),
        }))
        const distilled = state.memory.searchDistilled(query, limit).map((row) => ({
          kind: 'distilled', id: row.id, type: row.type, priority: row.priority, content: row.content.slice(0, 600), time: formatTime(row.created_at),
        }))
        const items = [...distilled, ...recent].slice(0, limit)
        return { query, count: items.length, items }
      } catch (error) {
        throw new Error('agentsoul_memory_search failed: ' + (error?.message ?? error))
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'agentsoul_memory_clear',
    description: 'Clear all AgentSoul memory records — both raw conversation memory and distilled memories. Personality files (SOUL.md etc.) are NOT affected.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          cleared: { type: 'integer', required: true },
          clearedDistilled: { type: 'integer', required: true },
          backend: { type: 'string', required: true },
        },
      },
      render: (_args, value) => presentText(value),
    },
    async execute() {
      try {
        if (state.memory === undefined) throw new Error('memory engine is unavailable')
        const cleared = state.memory.clear()
        const clearedDistilled = state.memory.clearDistilled()
        const stats = state.memory.stats()
        return { cleared, clearedDistilled, backend: stats.backend }
      } catch (error) {
        throw new Error('agentsoul_memory_clear failed: ' + (error?.message ?? error))
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'agentsoul_memory_distill',
    description: 'Run one AgentSoul memory distillation pass immediately: extract persona / episodic / instruction memories from undistilled conversation records via one model call and store them. Returns counts; raises an error if the model call fails.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          messages: { type: 'integer', required: true },
          stored: { type: 'integer', required: true },
          updated: { type: 'integer', required: true },
          skipped: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => presentText(value),
    },
    async execute() {
      try {
        if (state.distill === undefined) throw new Error('distillation engine is unavailable')
        return await state.distill.runDistillation()
      } catch (error) {
        throw new Error('agentsoul_memory_distill failed: ' + (error?.message ?? error))
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'agentsoul_personality_reload',
    description: 'Discard the cached personality files and re-read SOUL.md, IDENTITY.md, USER.md and STATE.md from disk.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          reloaded: { type: 'boolean', required: true },
          files: { type: 'json', required: true },
        },
      },
      render: (_args, value) => presentText(value),
    },
    async execute() {
      try {
        if (state.personality === undefined) throw new Error('personality engine is unavailable')
        state.personality.reload()
        const files = state.personality.status().files
        return { reloaded: true, files }
      } catch (error) {
        throw new Error('agentsoul_personality_reload failed: ' + (error?.message ?? error))
      }
    },
  }))
}

/** Capture one committed session event into memory. Never throws upward. */
function captureEvent(state, resolved, logger, session, event) {
  try {
    if (state.memory === undefined) return
    let captured = false
    if (event.type === 'user/message') {
      const message = event.data
      if (message?.source?.kind !== 'user') return
      const text = textOfContent(message.content)
      if (text !== undefined) {
        state.memory.capture({ sessionId: session.id, messageId: message.id, role: 'user', content: text })
        captured = true
      }
    } else if (event.type === 'assistant/message') {
      const message = event.data?.message
      const text = textOfContent(message?.content)
      if (text !== undefined) {
        state.memory.capture({ sessionId: session.id, messageId: message?.id, role: 'assistant', content: text })
        captured = true
      }
    }
    if (captured && state.distill !== undefined) {
      // Fire-and-forget: distillation never blocks the session, and its own
      // failure path logs and cools down instead of throwing upward.
      void state.distill.maybeDistill().catch(() => {})
    }
  } catch (error) {
    logger.warn('agentsoul: failed to capture message: %s', error?.message ?? error)
  }
}

/**
 * Plugin activation. Every stage is isolated: a personality or memory
 * failure disables only that contribution, never the harness agent loop.
 * @param ctx - cordis plugin context.
 * @param config - loader-normalized Config.
 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config)
  const logger = resolveLogger(ctx, resolved.debug)
  const state = { personality: undefined, memory: undefined, builder: undefined, distill: undefined, loadErrors: [] }

  if (!resolved.enabled) {
    logger.info('agentsoul is disabled by configuration')
    return
  }

  try {
    state.personality = createPersonalityEngine({ config: resolved, logger })
    state.personality.ensureFiles()
  } catch (error) {
    state.loadErrors.push('personality: ' + (error?.message ?? error))
    logger.warn('agentsoul: personality engine failed to start: %s', error?.message ?? error)
  }

  try {
    state.memory = createMemoryEngine({ config: resolved, logger })
  } catch (error) {
    state.loadErrors.push('memory: ' + (error?.message ?? error))
    logger.warn('agentsoul: memory engine failed to start: %s', error?.message ?? error)
  }

  if (state.personality !== undefined && state.memory !== undefined) {
    state.builder = createContextBuilder({ personality: state.personality, memory: state.memory, config: resolved, logger })
  }

  // Distillation: threshold-triggered, single-flight, cooldown-gated. The
  // model caller rides the harness LLM service with the user's own route.
  if (state.memory !== undefined && resolved.distill.enabled) {
    try {
      state.distill = createDistillationEngine({
        memory: state.memory,
        config: resolved.distill,
        callModel: createModelCaller(ctx, resolved, logger),
        logger,
      })
      // Drain any backlog left from before distillation existed.
      void state.distill.maybeDistill().catch(() => {})
    } catch (error) {
      state.loadErrors.push('distill: ' + (error?.message ?? error))
      logger.warn('agentsoul: distillation engine failed to start: %s', error?.message ?? error)
    }
  }

  // Stable personality prefix: identity, core behavior, user preferences.
  // STATE.md deliberately does NOT live here — it is dynamic and its edits
  // would invalidate the whole prefix cache (design document section 20);
  // it rides the runtime-context snapshot below instead.
  if (resolved.personality.enabled && state.builder !== undefined) {
    ctx.systemPrompt.section({
      name: 'agentsoul:personality',
      order: PERSONALITY_ORDER,
      text: () => state.builder.stableSection(),
    })
  }

  // Current task state rides the runtime-context snapshot: it is superseded
  // each request instead of accumulating, and sits after the user message so
  // STATE.md edits never invalidate the stable system-prompt prefix.
  if (resolved.personality.enabled && state.builder !== undefined) {
    ctx.systemPrompt.context({
      name: 'agentsoul:state',
      order: STATE_ORDER,
      text: (assemble) => state.builder.stateSection(),
    })
  }

  // Memory rides the harness runtime-context snapshot too: same supersede
  // semantics, same cache-friendly tail position. Both entries merge into
  // ONE snapshot message per request.
  if (resolved.memory.enabled && state.builder !== undefined) {
    ctx.systemPrompt.context({
      name: 'agentsoul:memory',
      order: MEMORY_ORDER,
      text: (assemble) => state.builder.memorySnapshot(assemble?.agent?.session?.id),
    })
  }

  // Capture plain user text and final assistant text for continuity.
  if (state.memory !== undefined) {
    ctx.on('session/event', (session, event) => {
      captureEvent(state, resolved, logger, session, event)
    })
  }

  registerTools(ctx, state, resolved, logger)
  logger.info('agentsoul initialized (personality: %s, memory: %s, distill: %s)',
    state.personality !== undefined ? 'ok' : 'failed',
    state.memory !== undefined ? 'ok' : 'failed',
    state.distill !== undefined ? 'ok' : 'failed')
}
