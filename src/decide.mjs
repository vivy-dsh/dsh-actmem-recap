/**
 * 记忆卡判定器：这一轮该单独成卡（`new`），还是交给下一张卡综合（`skip`）。
 *
 * 只做分诊，不写卡。判 skip 的轮次不写 ActMem 卡、不写宫殿条目，内容留在原始账本里，
 * 由下一张卡的历史窗口吸收——这正是「往后合并」：不回头改旧卡，只让后面的卡综合。
 *
 * 两条纪律：
 *   · 判定失败**不伪装成 skip**：失败与超时一律回退 `new`（多一张卡是噪音，漏一张是记忆缺口）。
 *   · 没正常结束的轮次（`aborted` / `interrupted` / `error`）不花模型调用，直接 skip。
 *
 * @module dsh-actmem-recap/decide
 */

/** 判定器默认值。`provider` / `model` 留空表示跟会话当前路由。 */
export const DECIDE_DEFAULTS = Object.freeze({
  enabled: true,
  provider: '',
  model: '',
  maxTokens: 200,
  timeoutMs: 20_000,
  contextTurns: 3,
})

/** 判定器只认这两个答案。 */
export const DECISION_VALUES = Object.freeze(['skip', 'new'])

/**
 * 走世界网关决策插槽时用的具名问题。
 * 与 {@link DECIDE_INSTRUCTION} 同一份判断，只是换了 System One 的结构化形状。
 */
export const DECIDE_QUESTIONS = Object.freeze({
  triage: {
    type: 'choice',
    instructions: '这一轮要不要单独生成一张长期记忆卡？',
    criteria: {
      skip: '寒暄、确认、纯表情、重复上一轮，或被打断且没有实质内容',
      new: '有新事实、新决定、新的工作结果，或他提出了要留痕的要求/纠正',
    },
  },
})

/** 判定器指令块。语言跟对话走；这里用中文，因为对话是中文。 */
export const DECIDE_INSTRUCTION = `你在给对话做记忆分诊：判断「刚刚结束的这一轮」要不要单独生成一张长期记忆卡。

只输出一个 JSON 对象，不要代码块，不要额外字段：
{"decision":"skip|new","why":"≤30字"}

skip：这一轮没有值得长期记住的新信息——寒暄（你好 / 谢谢 / 嗯）、确认、纯表情、重复上一轮，或者被打断且没有实质内容。
new：这一轮产生了新事实、新决定、新的工作结果，或他提出了要留痕的要求 / 纠正。

判 skip 不等于丢弃：这一轮的原话会留在原始账本里，并被下一张记忆卡综合进去。`

const CLOSING = '\n只输出 JSON。'

/** 去掉 Markdown 代码围栏，只处理整段被包住的最常见形态。 */
function stripFence(text) {
  const match = /```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)```/.exec(text)
  return match ? match[1].trim() : text
}

/**
 * 组装一次判定请求。
 *
 * @param options.turn - 轮次。
 * @param options.status - `turn/end` 的 reason.kind（completed / aborted / interrupted / error）。
 * @param options.user - 这一轮他的原话。
 * @param options.assistant - 这一轮我的回复（可能被打断）。
 * @param options.interrupted - 回复是否被打断。
 * @param options.previousGist - 上一张卡的摘要，供判「是否只是碎片」。
 * @param options.skippedTurns - 之前被跳过、尚未被吸收的轮次。
 * @returns 完整提示词；没有对话内容时返回空串。
 */
export function buildDecidePrompt(options = {}) {
  const turn = Number.isInteger(options.turn) ? options.turn : undefined
  const status = String(options.status ?? 'completed')
  const user = String(options.user ?? '').trim().slice(0, 1_500)
  const assistant = String(options.assistant ?? '').trim().slice(0, 1_200)
  const previousGist = String(options.previousGist ?? '').trim().slice(0, 300)
  const skippedTurns = Array.isArray(options.skippedTurns)
    ? options.skippedTurns.filter(Number.isInteger).slice(-3)
    : []
  if (turn === undefined && user.length === 0 && assistant.length === 0) return ''
  const parts = [
    DECIDE_INSTRUCTION,
    '',
    '<本轮>',
    `轮次：第 ${turn ?? '?'} 轮`,
    `状态：${status}`,
    `他说：${user.length > 0 ? user : '（没有文字）'}`,
    `我说：${assistant.length > 0 ? assistant : '（没有回复）'}`,
  ]
  if (options.interrupted === true) parts.push('（这一轮的回复被打断，不是完整结论）')
  parts.push('</本轮>')
  if (previousGist.length > 0) {
    parts.push('', '<上一张卡摘要>', previousGist, '</上一张卡摘要>')
  }
  if (skippedTurns.length > 0) {
    parts.push('', `<未成卡的轮次>第 ${skippedTurns.join('、')} 轮没有单独成卡（寒暄 / 被打断 / 无新信息），内容已在原始账本里，下一张卡会综合。</未成卡的轮次>`)
  }
  parts.push(CLOSING)
  return parts.join('\n')
}

/**
 * 解析一次判定回复。
 *
 * 失败返回明确的 `code`，调用方按 `new` 回退——这里绝不返回一个「看起来像 skip」的兜底值。
 *
 * @param text - 模型返回的文本。
 * @returns `{ ok: true, decision, why }` 或 `{ ok: false, code, detail }`。
 */
export function parseDecision(text) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (raw === '') return { ok: false, code: 'empty', detail: '模型没有返回任何内容' }
  let parsed
  try {
    parsed = JSON.parse(stripFence(raw))
  } catch (error) {
    return { ok: false, code: 'invalid-json', detail: `判定回复不是 JSON：${error?.message ?? 'unknown'}` }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'bad-shape', detail: '判定回复不是 JSON 对象' }
  }
  const extra = Object.keys(parsed).filter(key => key !== 'decision' && key !== 'why')
  if (extra.length > 0) {
    return { ok: false, code: 'bad-shape', detail: `出现了未定义的键：${extra.join(', ')}` }
  }
  if (typeof parsed.decision !== 'string') {
    return { ok: false, code: 'bad-shape', detail: 'decision 必须是字符串' }
  }
  const decision = parsed.decision.trim()
  if (!DECISION_VALUES.includes(decision)) {
    return { ok: false, code: 'unknown-decision', detail: `「${decision}」不是 skip / new` }
  }
  const why = typeof parsed.why === 'string' ? parsed.why.trim().slice(0, 120) : ''
  return { ok: true, decision, why }
}

/**
 * 判定一轮。
 *
 * @param ctx - cordis 上下文（需要 `llm.stream`）。
 * @param options.session - 会话；`requestHeader()` 提供默认路由。
 * @param options.turn - 轮次。
 * @param options.status - `turn/end` 的 reason.kind。
 * @param options.exchange - `{ user, assistant, interrupted }`。
 * @param options.previousGist - 上一张卡的摘要。
 * @param options.skippedTurns - 之前被跳过的轮次。
 * @param options.options - {@link normalizeDecideConfig} 的结果或覆盖值。
 * @returns `{ decision, why, fallback, code, elapsedMs }`；`fallback: true` 表示判定失败后回退成 `new`。
 */
export async function decideTurn(ctx, options = {}) {
  const config = { ...DECIDE_DEFAULTS, ...(options.options ?? {}) }
  const status = String(options.status ?? 'completed')
  const turn = Number.isInteger(options.turn) ? options.turn : undefined
  if (config.enabled === false) {
    return { decision: 'new', why: '', fallback: false, code: 'disabled', source: 'none', elapsedMs: 0 }
  }
  // 没正常结束的一轮不花模型调用：内容留给下一张卡综合，raw 里仍留着原话。
  if (status !== 'completed') {
    return { decision: 'skip', why: '这一轮没有正常结束，交给下一张卡综合', fallback: false, code: 'turn-not-completed', source: 'status', elapsedMs: 0 }
  }
  // 优先走世界网关的决策插槽（TypeSafe System One / 千问）：结构化 choice + 概率，
  // 不用 chat 模型。网关没接、插槽没启用或调用失败时，回退到普通模型。
  const gateway = await tryGateway(options.hub, {
    turn,
    status,
    exchange: options.exchange ?? {},
    previousGist: options.previousGist,
    skippedTurns: options.skippedTurns,
    timeoutMs: config.timeoutMs,
  })
  if (gateway !== undefined) return gateway
  const target = resolveTarget(options.session, config)
  if (target === undefined) {
    return { decision: 'new', why: '', fallback: true, code: 'no-route', source: 'model', elapsedMs: 0 }
  }
  const exchange = options.exchange ?? {}
  const prompt = buildDecidePrompt({
    turn,
    status,
    user: exchange.user,
    assistant: exchange.assistant,
    interrupted: exchange.interrupted === true,
    previousGist: options.previousGist,
    skippedTurns: options.skippedTurns,
  })
  if (prompt.length === 0) {
    return { decision: 'new', why: '', fallback: true, code: 'empty-turn', source: 'model', elapsedMs: 0 }
  }
  const started = Date.now()
  try {
    const text = await withTimeout(
      readText(ctx, {
        provider: target.provider,
        model: target.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: config.maxTokens,
        ...(typeof options.session?.id === 'string' && options.session.id.length > 0 ? { sessionId: options.session.id } : {}),
      }),
      config.timeoutMs,
    )
    const parsed = parseDecision(text)
    if (!parsed.ok) {
      return { decision: 'new', why: '', fallback: true, code: parsed.code, detail: parsed.detail, source: 'model', elapsedMs: Date.now() - started }
    }
    return { decision: parsed.decision, why: parsed.why, fallback: false, code: '', source: 'model', elapsedMs: Date.now() - started }
  } catch (error) {
    return { decision: 'new', why: '', fallback: true, code: describe(error), source: 'model', elapsedMs: Date.now() - started }
  }
}

/**
 * 试一次世界网关的决策插槽。
 *
 * 只有成功拿到合法的 `choice` 才返回结果；网关没接、没启用、超时、形状不对都返回
 * `undefined`，让调用方回退普通模型——网关挂了不该让记忆卡停摆。
 *
 * @returns `{ decision, why, fallback, code, source: 'gateway', confidence?, elapsedMs }` 或 undefined。
 */
async function tryGateway(hub, { turn, status, exchange, previousGist, skippedTurns, timeoutMs }) {
  if (hub === undefined || hub === null || typeof hub.decide !== 'function') return undefined
  const started = Date.now()
  try {
    const result = await withTimeout(
      hub.decide('decision', {
        state: {
          turn: turn ?? null,
          status,
          user: exchange.user ?? '',
          assistant: exchange.assistant ?? '',
          interrupted: exchange.interrupted === true,
          previous_card_gist: previousGist ?? '',
          skipped_turns: Array.isArray(skippedTurns) ? skippedTurns : [],
        },
        questions: DECIDE_QUESTIONS,
        timeoutMs,
      }),
      timeoutMs,
    )
    const answer = result?.answers?.triage
    if (answer?.type !== 'choice' || !DECISION_VALUES.includes(answer.choice)) return undefined
    return {
      decision: answer.choice,
      why: '',
      fallback: false,
      code: '',
      source: 'gateway',
      ...(typeof answer.confidence === 'number' ? { confidence: answer.confidence } : {}),
      elapsedMs: Date.now() - started,
    }
  } catch {
    return undefined
  }
}

/** 判定配置的校验：坏值直接抛，让它响一声。 */
export function normalizeDecideConfig(config = {}) {
  const merged = { ...DECIDE_DEFAULTS, ...(config ?? {}) }
  if (typeof merged.enabled !== 'boolean') throw new TypeError('dsh-actmem-recap: decide.enabled must be a boolean')
  if (typeof merged.provider !== 'string' || typeof merged.model !== 'string') {
    throw new TypeError('dsh-actmem-recap: decide.provider / decide.model must be strings')
  }
  for (const [key, low, high] of [['maxTokens', 32, 2_000], ['timeoutMs', 1_000, 120_000], ['contextTurns', 1, 20]]) {
    const value = merged[key]
    if (!Number.isInteger(value) || value < low || value > high) {
      throw new TypeError(`dsh-actmem-recap: decide.${key} must be an integer between ${low} and ${high}`)
    }
  }
  return Object.freeze({ ...merged })
}

/** 默认路由：配置优先，其次跟会话当前请求头。 */
function resolveTarget(session, config) {
  const header = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined
  const provider = config.provider.length > 0 ? config.provider : header?.config?.provider
  const model = config.model.length > 0 ? config.model : header?.config?.model
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (typeof model !== 'string' || model.length === 0) return undefined
  return { provider, model }
}

/** 消费一次模型流，拿完整文本。 */
async function readText(ctx, request) {
  let text = ''
  for await (const chunk of ctx.llm.stream(request)) {
    if (chunk === null || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'block-end') {
      if (chunk.block?.type === 'text' && typeof chunk.block.text === 'string') text = chunk.block.text
    } else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
      throw new Error(`模型调用失败：${chunk.reason.failure?.message ?? '未知错误'}`)
    }
  }
  return text
}

/** 超时保护：到点就按失败处理（不取消底层流，判定本身是无害调用）。 */
async function withTimeout(promise, timeoutMs) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('判定超时')), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** 一行错误文本。 */
function describe(error) {
  return error instanceof Error ? error.message : String(error)
}
