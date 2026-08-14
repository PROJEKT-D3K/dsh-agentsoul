/**
 * L1 memory distillation: extract structured long-term memories
 * (persona / episodic / instruction) from raw conversation traces through one
 * auxiliary LLM call, then store them in the distilled memory layer.
 *
 * Host-agnostic core: the model call itself is injected by the adapter
 * (the Harness side provides ctx.llm), so this module has no harness imports.
 * Engineering details: threshold trigger, batch budget, failure cooldown,
 * single-flight mutex, new/skip/update dedup semantics (update actually
 * rewrites the target memory).
 *
 * Safety: distillation only writes the DISTILLED layer. Personality files
 * (SOUL/IDENTITY/USER/STATE) stay read-only — memory growth never rewrites
 * core personality without explicit user confirmation (design doc sections
 * 16, 32, 33).
 *
 * @module @agentsoul/dsh-agentsoul/distill
 */

import { DISTILLED_TYPES } from './memory.js'

const SYSTEM_PROMPT = [
  '你是专业的"记忆提取专家"。分析用户提供的对话，提取结构化的核心记忆。',
  '',
  '【提取原则】',
  '1. 宁缺毋滥：过滤琐碎闲聊、临时性指令和一次性操作；剔除不可靠的边缘信息。',
  '2. 独立完整：每条记忆必须"跳出当前对话依然成立"，无上下文也能看懂。',
  '3. 归纳合并：强关联或因果关系的多条消息，必须合并为一条完整记忆，不可碎片化。',
  '4. 只从新消息提取，不要重复已有记忆。',
  '',
  '【三大类型】（必须严格遵守）',
  '1. persona — 用户的稳定属性、偏好、技能、价值观、习惯（如住所、职业、喜好）。句式："用户喜欢/是/擅长..."',
  '2. episodic — 客观发生的动作、决定、计划或达成结果，绝不包含纯主观感受。句式："用户在 [时间] [做了某事]"',
  '3. instruction — 用户对 AI 提出的长期行为规则、格式偏好、语气控制。句式："用户要求 AI 以后回答时..."',
  '',
  '【优先级打分】',
  '- persona: 80-100（健康/禁忌/核心特质）；50-70（一般喜好）；<50（模糊次要，丢弃）',
  '- episodic: 80-100（重要事件/计划）；60-70（一般活动）；<60（琐碎，丢弃）',
  '- instruction: -1（极其严格的死命令）；90-100（核心行为规则）；70-80（重要要求）；<70（临时要求，丢弃）',
  '',
  '【不应该提取的内容】',
  '- 问候、寒暄、玩笑',
  '- 一次性操作指令（如"这次帮我翻译一下"）',
  '- AI 自身的行为或输出',
  '- 纯主观感受（不带客观事件的情绪表达）',
  '',
  '【与已有记忆去重】',
  '对照【已有记忆列表】：若新信息与已有记忆重复或冲突，action 填 "skip"；若是对已有记忆的补充修正，action 填 "update" 并给出 target_id；其余填 "new"。',
  '',
  '【输出格式】',
  '只返回一个合法 JSON 对象，不要输出任何 Markdown 代码块或解释文本：',
  '{"memories": [{"content": "完整、独立的记忆陈述", "type": "persona|episodic|instruction", "priority": 80, "action": "new|skip|update", "target_id": null}]}',
  '',
  '如果整段对话没有值得提取的记忆，返回 {"memories": []}。',
].join('\n')

/** Format one raw conversation record for the extraction prompt. */
function formatMessages(messages) {
  return messages
    .map((message) => '[' + message.id + '] [' + message.role + '] [' + new Date(message.created_at * 1000).toISOString() + ']: ' + message.content)
    .join('\n\n')
}

/** Compose the extraction request around the new messages and existing memories. */
export function buildUserPrompt(messages, existing) {
  const existingText = existing.length > 0
    ? existing.map((memory) => '[' + memory.id + '] (' + memory.type + ', priority=' + memory.priority + ') ' + memory.content).join('\n')
    : '（无）'
  return [
    '【待分析的新消息】（只从这里提取记忆）：',
    formatMessages(messages),
    '',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '',
    '【已有记忆列表】（用于去重判断，不要重复提取）：',
    existingText,
  ].join('\n')
}

/**
 * Parse a model reply into normalized records. Tolerates markdown fences and
 * stray prose around the JSON object; rejects silently ([]) on malformed
 * output so a bad reply is a no-op, not a crash.
 */
export function parseDistillationResult(raw) {
  let cleaned = String(raw ?? '').trim()
  if (cleaned === '') return []
  const fenceMatch = cleaned.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/)
  if (fenceMatch) cleaned = fenceMatch[1].trim()
  const objectMatch = cleaned.match(/\{[\s\S]*\}/)
  if (!objectMatch) return []
  const parsed = JSON.parse(objectMatch[0])
  if (!Array.isArray(parsed.memories)) return []
  return parsed.memories
    .filter((memory) => memory !== null && typeof memory === 'object' && typeof memory.content === 'string' && memory.content.trim().length > 0)
    .map((memory) => ({
      content: String(memory.content).trim(),
      type: String(memory.type ?? 'persona').toLowerCase(),
      priority: Number(memory.priority),
      action: String(memory.action ?? 'new').toLowerCase(),
      target_id: memory.target_id ?? null,
    }))
}

/**
 * Create the distillation engine.
 * @param memory - the memory engine holding both layers.
 * @param config - the resolved distill config section.
 * @param callModel - async (systemPrompt, userPrompt, signal) => model text.
 * @param logger - diagnostics sink.
 */
export function createDistillationEngine({ memory, config, callModel, logger }) {
  let distilling = false
  let lastFailureAt = 0

  /** One distillation pass. Throws on failure; the caller owns the cooldown. */
  async function runDistillation() {
    const messages = memory.getUndistilledMessages(config.batch, config.maxChars)
    if (messages.length === 0) {
      return { messages: 0, stored: 0, updated: 0, skipped: 0 }
    }
    const existing = memory.listDistilled(20)
    const userPrompt = buildUserPrompt(messages, existing)
    const signal = AbortSignal.timeout(config.timeoutMs)
    const raw = await callModel(SYSTEM_PROMPT, userPrompt, signal)
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new Error('empty model response')
    }
    let records
    try {
      records = parseDistillationResult(raw)
    } catch (error) {
      throw new Error('failed to parse distillation result: ' + (error?.message ?? error))
    }

    const toStore = records
      .filter((record) => record.action === 'new' && DISTILLED_TYPES.has(record.type))
      .map((record) => ({ type: record.type, content: record.content, priority: record.priority, sessionId: messages[0].session_id ?? null }))
    const updates = records.filter((record) => record.action === 'update' && Number.isSafeInteger(record.target_id))
    let updated = 0
    for (const record of updates) {
      try {
        if (memory.updateDistilled(record.target_id, record)) updated++
      } catch (error) {
        logger?.warn?.('agentsoul: distilled update failed for id %s: %s', record.target_id, error?.message ?? error)
      }
    }
    const stored = memory.saveDistilled(toStore)
    memory.markDistilled(messages.map((message) => message.id))
    const skipped = records.length - toStore.length - updates.length
    lastFailureAt = 0
    logger?.info?.('agentsoul: distilled %d messages -> %d stored, %d updated, %d skipped', messages.length, stored, updated, skipped)
    return { messages: messages.length, stored, updated, skipped }
  }

  /**
   * Trigger a distillation pass when enough new material accumulated.
   * Single-flight, cooldown-gated after failures; never throws upward.
   */
  async function maybeDistill() {
    if (!config.enabled) return { skipped: 'disabled' }
    if (distilling) return { skipped: 'busy' }
    if (Date.now() - lastFailureAt < config.cooldownMs) return { skipped: 'cooldown' }
    let undistilled
    try {
      undistilled = memory.getUndistilledCount()
    } catch (error) {
      logger?.warn?.('agentsoul: distillation count failed: %s', error?.message ?? error)
      return { skipped: 'error' }
    }
    if (undistilled < config.threshold) return { skipped: 'below-threshold', undistilled }
    distilling = true
    try {
      return await runDistillation()
    } catch (error) {
      lastFailureAt = Date.now()
      logger?.warn?.('agentsoul: distillation failed (cooldown %dms): %s', config.cooldownMs, error?.message ?? error)
      return { skipped: 'error', message: error?.message ?? String(error) }
    } finally {
      distilling = false
    }
  }

  /** Diagnostic state for the status tool. */
  function stats() {
    return {
      enabled: config.enabled,
      threshold: config.threshold,
      batch: config.batch,
      maxChars: config.maxChars,
      provider: config.provider,
      model: config.model,
      cooldownMs: config.cooldownMs,
      timeoutMs: config.timeoutMs,
      topLimit: config.topLimit,
      fallback: config.fallback,
      fallbackProvider: config.fallbackProvider,
      fallbackModel: config.fallbackModel,
      distilling,
      lastFailureAt,
    }
  }

  return { maybeDistill, runDistillation, stats, isDistilling: () => distilling }
}

export { SYSTEM_PROMPT }
