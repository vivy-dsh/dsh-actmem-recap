/**
 * dsh-actmem-recap — time- and turn-scheduled conversation recaps.
 *
 * Modelled on OpenAI Codex's `/recap` (`codex-rs/tui/src/app/recap.rs`):
 * a short, human-facing catch-up generated for the *visible* conversation only,
 * on an isolated tool-free model call, under a strict bounded JSON contract.
 *
 * This plugin never touches compaction: it neither reads nor replaces the
 * compacted history, and it never writes into the model's context unless the
 * `deliver: inject` option is explicitly set.
 *
 * Generated recaps are appended to the decaying ActMem memory card in
 * `dsh-local-memory` (see remember.mjs for why the record is qq-scoped).
 *
 * @module dsh-actmem-recap
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import { buildRecapPrompt, DEFAULT_HISTORY_MAX_BYTES } from './prompt.mjs'
import { parseRecap, RecapParseError, renderRecap } from './parse.mjs'
import { CARD_TEXT_MAX_CHARS, rememberFacts, rememberRecap } from './remember.mjs'
import { recentExchanges } from './history.mjs'
import {
  composeTempEntry, createTempProvider, createTempStore, isInternalSessionId, isSubagentSession,
  normalizeTempConfig, renderTempBlock, selectTempEntries, sessionIdOfAgent,
  TEMP_CONTEXT_NAME, TEMP_CONTEXT_ORDER,
} from './temp.mjs'

export const name = 'dsh-actmem-recap'
export const inject = ['agents', 'commands', 'llm']

const COMMAND_NAME = 'recap'
const USAGE = '用法：/recap（现在生成一份简报）或 /recap last（看上次存下的简报）'
const DEFAULT_DELAY_MS = 30 * 60 * 1000
const DEFAULT_MIN_COMPLETED_TURNS = 3
const DEFAULT_MIN_TURNS_BETWEEN_RECAPS = 2
const DEFAULT_MAX_TOKENS = 2048
/** 空闲扫描周期：只决定「多久检查一次表」，不改任何门槛。0 = 关闭。 */
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 1000
const MAX_SWEEP_INTERVAL_MS = 10 * 60 * 1000

/** Exported for tests so the card placement default cannot silently drift back. */
export const DEFAULTS = Object.freeze({
  enabled: true,
  auto: true,
  delayMs: DEFAULT_DELAY_MS,
  // 空闲扫描：只在 auto 且 > 0 时注册。它不新增门槛，只是让「时间到了」也能触发。
  sweepIntervalMs: DEFAULT_SWEEP_INTERVAL_MS,
  minCompletedTurns: DEFAULT_MIN_COMPLETED_TURNS,
  minTurnsBetweenRecaps: DEFAULT_MIN_TURNS_BETWEEN_RECAPS,
  historyMaxTurns: 8,
  historyMaxBytes: DEFAULT_HISTORY_MAX_BYTES,
  summaryMaxChars: 700,
  nextActionMaxChars: 200,
  maxTokens: DEFAULT_MAX_TOKENS,
  deliver: 'store',
  stateDir: '',
  card: Object.freeze({
    // No 'owner' tag on purpose: the owner tag decides which section the
    // record lands in (「和主人（管理员）的记忆」) and makes it eligible for the
    // 「最初的日子」 lottery, which protects it from ever being forgotten.
    // A generated recap is a working note, not a memory of the owner.
    // (The old automatic first-meeting promotion is gone: that slot is now
    // manual-only, but the ownership semantics above still apply.)
    enabled: true,
    // `local` = 本机可见、绝不外发。旧值是 `qq`，但 qq 记录在没拿到 QQ 会话 key
    // 的会话里一律不可见（`cardPromptConversationKey` 只能反查 sessions.json），
    // 于是简报写进去也没人读得到。详见 remember.mjs 的头注释。
    scope: 'local',
    // 45 < 50 on purpose: the card's fast-forget rule needs `importance < 50`
    // ("超过 forgetAfterDays 且重要度 < 50 的非主人记忆可以彻底遗忘"), so a
    // working note actually becomes forgettable instead of fading for months.
    importance: 45,
    tags: Object.freeze(['recap']),
    maxChars: CARD_TEXT_MAX_CHARS,
    timeoutMs: 15_000,
    // 摘要进卡（2026-12-02 恢复默认）。
    //
    // 历史：11-30 曾因容量把摘要移出卡（决策 D-a），前提是「8 条摘要占满 recent 的 8 个位」。
    // 但摘要的归档路径只有一条——**先进卡，模糊后退役，才被 archive-out 投递进 MemPalace**；
    // 宫殿是只读归档（没有直接写入的接口），不进卡就永远不会退役，也就永远进不了归档。
    // 所以「摘要仍写 MemPalace」这句承诺从未成立过：那扇门只对退役记录开。
    //
    // 现在改由卡的渲染层做分工：摘要落在独立的「最近的归队简报」板块（限 3 条），
    // facts 落在「最近记得的」（限 10 条），互不挤占。
    // 真实卡离线渲染实测：全部板块合计 1605 / 2200 字（改前 884 字）。
    writeSummaries: true,
    /** 一次最多收几条事实；超出由 parse 截断。 */
    maxFacts: 5,
    /** 单条事实的缺省重要度；模型没给时用它。 */
    factImportance: 60,
  }),
  // 临时记忆卡：未 recap 的会话在窗口内的轮次，可以被新会话看见。
  // 详见 temp.mjs 与 README「临时记忆卡」一节。
  temp: Object.freeze({}),
})

/**
 * Register `/recap` and the automatic schedule.
 * @param ctx - cordis context carrying the command registry, agents, and LLM seam.
 * @param config - see {@link DEFAULTS}; unknown keys are ignored.
 */
export function apply(ctx, config = {}) {
  const options = normalizeConfig(config)
  if (!options.enabled) return
  const home = homeDirectory()
  const card = options.card.enabled && home === undefined
    ? (ctx.logger?.warn?.('[actmem-recap] DSH_HOME is unset; recap card writes are off'), { ...options.card, enabled: false })
    : options.card
  const store = createStore(options.stateDir)
  const sessions = new Map()
  const inFlight = new Set()

  // 临时记忆卡：按**轮次**决定某一轮要不要进池子、要不要被看见。recap 只覆盖到
  // 它生成那一刻为止的轮次，之后的新轮次既不在 recap 里、也不该被它的存在挡住。
  // 重启后从账本播种，否则已 recap 过的老轮次会重新开始往临时卡里写。
  const recapCoverage = new Map(store.recapCoverage())
  const tempStore = options.temp.enabled ? createTempStore(options.stateDir) : undefined
  // 读（selectTempEntries 跳过已覆盖轮次）与写（temp 压实时删掉已覆盖条目）
  // 共用这一处判据：两边各写一份，迟早漂成两个「已退役」的定义。
  const coveredByRecap = (sessionId, turn) => turn <= (recapCoverage.get(sessionId) ?? -1)

  const sessionState = sessionId => {
    const existing = sessions.get(sessionId)
    if (existing !== undefined) return existing
    // `session` / `lastTurnAt` / `lastAttemptAt` 只服务空闲扫描（sweepIdle）：
    // 没有这一份会话引用，时间到了也没有对象可以归纳。
    const created = {
      lastRecapAt: Date.now(), lastRecapTurn: undefined, seeded: false,
      session: undefined, lastTurnAt: undefined, lastAttemptAt: 0,
    }
    sessions.set(sessionId, created)
    return created
  }

  async function run(session, { trigger, agent, signal }) {
    if (inFlight.has(String(session.id))) throw new Error('这个会话已经有一份简报在生成中')
    inFlight.add(String(session.id))
    try {
      const result = await generate(ctx, session, options, signal)
      if (result === undefined) return undefined
      const at = new Date().toISOString()
      // 溯源：卡片记录要能反查回产生它的会话（`ctx.sessionQuery.readSession(id)`）。
      const sessionId = String(session.id)
      // D-a：摘要默认不进卡（见 DEFAULTS.card.writeSummaries 的注释）。
      // 仍可配 true 恢复旧行为，那时摘要与事实都会进卡。
      const remembered = card.enabled && card.writeSummaries
        ? await rememberRecap({ home, recap: result, at, turn: result.turn, sessionId, config: card })
        : { stored: false, duplicate: false, reason: '' }
      if (!remembered.stored && !remembered.duplicate && remembered.reason.length > 0) {
        ctx.logger?.warn?.(`[actmem-recap] could not write the recap into the memory card: ${remembered.reason}`)
      }
      // facts 逐条进卡，每条带自己的重要度与会话锚点。
      const factsWritten = card.enabled
        ? await rememberFacts({ home, facts: result.facts, at, sessionId, config: card })
        : { stored: 0, failed: [], skipped: 0 }
      for (const failure of factsWritten.failed.slice(0, 3)) {
        ctx.logger?.warn?.(`[actmem-recap] could not write a fact into the memory card: ${failure}`)
      }
      const record = {
        at,
        sessionId: String(session.id),
        trigger,
        turn: result.turn,
        provider: result.provider,
        model: result.model,
        summary: result.summary,
        nextAction: result.nextAction,
        truncated: result.truncated,
        historyBytes: result.historyBytes,
        visibleBytes: result.visibleBytes,
        elapsedMs: result.elapsedMs,
        cardStored: remembered.stored,
        ...remembered.reason.length > 0 ? { cardReason: remembered.reason } : {},
        ...result.usage === undefined ? {} : { usage: result.usage },
      }
      store.append(record)
      // The recap now owns every turn up to this one. Later turns re-enter the
      // temporary card; earlier ones never do again.
      if (Number.isInteger(record.turn) && record.turn > (recapCoverage.get(record.sessionId) ?? -1)) {
        recapCoverage.set(record.sessionId, record.turn)
      }
      const state = sessionState(record.sessionId)
      state.lastRecapAt = Date.now()
      state.lastRecapTurn = result.turn
      if (trigger === 'auto' && options.deliver === 'inject') {
        injectRecap(ctx, session, record, agent)
      }
      return record
    } finally {
      inFlight.delete(String(session.id))
    }
  }

  const handler = async invocation => {
    const rawInput = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : ''
    const session = invocation?.agent?.session
    if (session === undefined) return { kind: 'error', text: '这个命令需要会话上下文。' }
    const sessionId = String(session.id)
    if (rawInput === 'last') {
      const record = store.latest(sessionId)
      if (record === undefined) return { kind: 'success', text: '这个会话还没有存过简报。' }
      return { kind: 'success', text: formatRecap(record, '上次') }
    }
    if (rawInput !== '' && rawInput !== 'now') return { kind: 'error', text: USAGE }
    try {
      const record = await run(session, { trigger: 'manual', agent: invocation.agent, signal: invocation.signal })
      if (record === undefined) return { kind: 'success', text: '这个会话还没有可以归纳的可见对话。' }
      return { kind: 'success', text: formatRecap(record, '手动') }
    } catch (error) {
      if (invocation?.signal?.aborted) return { kind: 'error', text: '简报生成已取消。' }
      if (error instanceof RecapParseError) {
        return { kind: 'error', text: `模型没有按约定格式回答：${error.message}` }
      }
      return { kind: 'error', text: `简报生成失败：${describe(error)}` }
    }
  }

  // Automatic schedule: turn count and wall clock, never context pressure.
  const onSessionEvent = (session, event) => {
    if (event?.type !== 'turn/end') return
    const sessionId = String(session?.id ?? '')
    if (sessionId.length === 0) return
    captureTempEntry(session, event)
    if (!options.auto) return
    // 内部自动化会话不是主人说的话：Dream 的第一条用户消息是演化器写给执行模型的
    // 完整指令。临时卡一直挡着它们（captureTempEntry 里有同样的守卫），但 recap 的
    // 触发口没挡，于是 `orchestrator-*` 已经往卡里写过 6 条简报。
    if (isSubagentSession(session) || isInternalSessionId(sessionId)) return
    const state = sessionState(sessionId)
    const now = Date.now()
    const turn = typeof event.data?.turn === 'number' ? event.data.turn : undefined
    if (turn !== undefined) state.turn = turn
    state.session = session
    state.lastTurnAt = now
    if (!state.seeded) {
      // The first observed turn end defines the clock baseline, so a restart
      // does not immediately recap a long pre-existing conversation.
      state.seeded = true
      state.lastRecapAt = now
      state.lastRecapTurn = turn
      return
    }
    const completed = turn ?? state.turn
    if (completed === undefined || completed < options.minCompletedTurns) return
    if (state.lastRecapTurn !== undefined && completed - state.lastRecapTurn < options.minTurnsBetweenRecaps) return
    if (now - state.lastRecapAt < options.delayMs) return
    if (inFlight.has(sessionId)) return
    state.lastAttemptAt = now
    void run(session, { trigger: 'auto' }).catch(error => {
      ctx.logger?.warn?.(`[actmem-recap] automatic recap failed: ${describe(error)}`)
    })
  }

  /**
   * 会话空闲下来之后再补一份简报。
   *
   * 自动调度原本只在 `turn/end` 那一刻看表：门槛要 30 分钟，而一段话常常十几分钟
   * 就说完，之后不再有 `turn/end`，这份简报就永远不会生成。2026-12-02 实测：
   * 20:59–21:21 的 27 轮会话、0 份简报，内容只停留在临时卡的 24 小时窗口里。
   * 这里把「时间到了」本身也变成触发点，判据仍是原来那三条，只多一条「已经空闲」。
   *
   * 不新增语义：它跟下一个 `turn/end` 会做的事完全一样，只是不再要求「先说一句」。
   */
  const sweepIdle = () => {
    if (!options.auto) return
    const now = Date.now()
    for (const [sessionId, state] of sessions) {
      if (!state.seeded || state.session === undefined) continue
      if (inFlight.has(sessionId)) continue
      if (isSubagentSession(state.session) || isInternalSessionId(sessionId)) continue
      // 优先用 `turn/end` 记下的轮次：`latestTurn()` 要遍历整段事件日志，
      // 而扫描是每 60 秒一次的长跑，没必要每次都重扫（现场单会话上万事件）。
      const turn = state.turn ?? latestTurn(state.session)
      if (turn === undefined || turn < options.minCompletedTurns) continue
      if (state.lastRecapTurn !== undefined && turn - state.lastRecapTurn < options.minTurnsBetweenRecaps) continue
      // 空闲判据：最后一条对话必须已经停了 delayMs，否则就是聊天中途插播。
      if (state.lastTurnAt !== undefined && now - state.lastTurnAt < options.delayMs) continue
      if (now - state.lastRecapAt < options.delayMs) continue
      // 失败与空简报也按 delayMs 节流：没这一行，一个一直失败的会话会每分钟打一次模型。
      if (now - (state.lastAttemptAt ?? 0) < options.delayMs) continue
      state.lastAttemptAt = now
      void run(state.session, { trigger: 'auto' }).catch(error => {
        ctx.logger?.warn?.(`[actmem-recap] idle recap failed: ${describe(error)}`)
      })
    }
  }

  /**
   * Feed one finished turn into the temporary card.
   *
   * The gate is per turn, not per session: a recap only covers the turns it was
   * generated from. A session recap'd at turn 14 keeps contributing turns 15+,
   * because those turns are covered by neither the recap nor the card otherwise.
   * A write failure never affects the turn.
   */
  function captureTempEntry(session, event) {
    if (tempStore === undefined) return
    const sessionId = String(session?.id ?? '')
    if (sessionId.length === 0) return
    if (isSubagentSession(session)) return
    // 做梦 / 执行器 / 路由器都是系统自己开的会话，不是主人的话。Dream 会话
    // 的第一条用户消息是演化器写给执行模型的完整指令，投给新会话既污染上下文
    // 又挤掉真实对话。写在写侧，历史遗留由读侧再挡一道。
    if (isInternalSessionId(sessionId)) return
    const turn = typeof event.data?.turn === 'number' ? event.data.turn : undefined
    if (turn !== undefined && turn <= (recapCoverage.get(sessionId) ?? -1)) return
    try {
      const [exchange] = recentExchanges(visibleCells(session), 1)
      if (exchange === undefined) return
      const composed = composeTempEntry(exchange, options.temp)
      if (composed === undefined) return
      const atMs = Date.now()
      tempStore.append({
        atMs,
        sessionId,
        ...typeof event.data?.turn === 'number' ? { turn: event.data.turn } : {},
        user: composed.user,
        assistant: composed.assistant,
        ...composed.truncated ? { truncated: true } : {},
      }, { ...options.temp, isCovered: coveredByRecap })
    } catch (error) {
      ctx.logger?.warn?.(`[actmem-recap] could not write the temporary card: ${describe(error)}`)
    }
  }

  ctx.effect(function* registerActmemRecap() {
    yield ctx.on('session/event', onSessionEvent)
    yield ctx.commands.register({
      definitionId: 'dsh-actmem-recap',
      name: COMMAND_NAME,
      description: 'Summarize the current conversation as a short catch-up',
      handler,
    })
    // 空闲扫描：让「时间到了但会话已经说完」也能产出一份简报。
    // `unref()` 是为了不让这个定时器拖住进程退出（测试与 CLI 都受益）。
    if (options.auto && options.sweepIntervalMs > 0) {
      const timer = setInterval(sweepIdle, options.sweepIntervalMs)
      timer.unref?.()
      yield () => clearInterval(timer)
    }
  }, 'actmem-recap lifecycle')

  // The temporary card reaches the model as runtime context, not as a system
  // section: a `complete: true` section would shadow every other section, and a
  // section changing per turn would rewrite the cached prompt prefix.
  if (tempStore !== undefined) {
    const provider = createTempProvider({
      read: sessionId => {
        const entries = selectTempEntries(tempStore.read(), {
          nowMs: Date.now(),
          windowMinutes: options.temp.windowMinutes,
          sessionId,
          // 按轮次判：被 recap 覆盖过的轮次才跳过，之后的新轮次照常可见。
          isCovered: coveredByRecap,
        })
        return renderTempBlock(entries, options.temp)
      },
      sessionIdOf: sessionIdOfAgent,
      // 子 agent 不该拿到别的会话的近况：它的上下文会变成工具输出（也不该）。
      allow: agent => !isSubagentSession(agent?.session),
      warn: message => ctx.logger?.warn?.(`[actmem-recap] ${message}`),
    })
    // 没有 systemPrompt 能力就只是没有投递：账本照写、命令照用，不因此让插件失败。
    if (typeof ctx.inject === 'function') {
      ctx.inject(['systemPrompt'], scope => {
        scope.systemPrompt.context({
          name: TEMP_CONTEXT_NAME,
          order: TEMP_CONTEXT_ORDER,
          text: context => provider.text(context?.agent),
          // 条目里可能有 {{...}} 形态的文字，不要当提示词变量去插值。
          interpolate: false,
        })
      })
    } else {
      ctx.logger?.warn?.('[actmem-recap] 临时记忆卡投递不可用（缺少 systemPrompt 能力），账本继续记录')
    }
  }

  const tempNote = tempStore === undefined ? 'off' : `${options.temp.windowMinutes}min/${options.temp.maxChars}chars`
  ctx.logger?.info?.(`[actmem-recap] ready (auto=${options.auto}, deliver=${options.deliver}, store=${store.file}, temp=${tempNote})`)
}

/**
 * Generate one recap for a live session.
 * @returns the parsed result with provenance, or undefined when nothing is visible.
 */
async function generate(ctx, session, options, signal) {
  const target = resolveTarget(session)
  if (target === undefined) {
    throw new Error('这个会话还没有路由过 provider/model，无法生成简报')
  }
  const cells = visibleCells(session)
  if (cells.length === 0) return undefined
  const { prompt, historyBytes } = buildRecapPrompt(cells, {
    maxTurns: options.historyMaxTurns,
    maxBytes: options.historyMaxBytes,
  })
  if (prompt.length === 0) return undefined
  const visibleBytes = cells.reduce((sum, cell) => sum + Buffer.byteLength(cell.text, 'utf8'), 0)
  const started = Date.now()
  const collected = await collectStream(ctx, {
    provider: target.provider,
    model: target.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    maxTokens: options.maxTokens,
    sessionId: session.id,
    ...signal === undefined ? {} : { signal },
  })
  const recap = parseRecap(collected.text, {
    summaryMaxChars: options.summaryMaxChars,
    nextActionMaxChars: options.nextActionMaxChars,
  })
  return {
    ...recap,
    provider: target.provider,
    model: target.model,
    turn: latestTurn(session),
    historyBytes,
    visibleBytes,
    elapsedMs: Date.now() - started,
    usage: collected.usage,
  }
}

/**
 * Consume one LLM stream into text, usage, and finish reason.
 * @returns `{ text, usage, finish }`.
 */
async function collectStream(ctx, request) {
  let text = ''
  let authoritative
  let usage
  let finish
  for await (const chunk of ctx.llm.stream(request)) {
    if (chunk === null || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'block-end') {
      if (chunk.block?.type === 'text' && typeof chunk.block.text === 'string') authoritative = chunk.block.text
    } else if (chunk.type === 'usage') usage = chunk.usage
    else if (chunk.type === 'finish') finish = chunk.reason
  }
  if (finish?.kind === 'error') {
    throw new Error(`模型调用失败：${finish.failure?.message ?? '未知错误'}`)
  }
  return { text: typeof authoritative === 'string' ? authoritative : text, usage, finish }
}

/** The session's routed provider/model, if it has one. */
function resolveTarget(session) {
  const header = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined
  const config = header?.config
  if (typeof config?.provider !== 'string' || config.provider.length === 0) return undefined
  if (typeof config?.model !== 'string' || config.model.length === 0) return undefined
  return { provider: config.provider, model: config.model }
}

/** The highest turn number present in the session log, when reachable. */
function latestTurn(session) {
  const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
  let turn
  for (const event of events) {
    if (event?.type === 'turn/end' && typeof event.data?.turn === 'number') turn = event.data.turn
  }
  return turn
}

/**
 * Visible cells of the current model surface: human prompts and assistant
 * prose only. Injected runtime/time context, tool calls, and tool results are
 * excluded by construction, which is also the privacy boundary.
 */
export function visibleCells(session) {
  const cells = []
  const nodes = session?.surface?.nodes
  if (Array.isArray(nodes) && typeof session.eventAt === 'function') {
    for (const seq of nodes) collectCell(cells, session.eventAt(seq))
    return cells
  }
  const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
  for (const event of events) collectCell(cells, event)
  return cells
}

/** Append one cell when the event is a human prompt or assistant prose. */
function collectCell(cells, event) {
  if (event === null || typeof event !== 'object') return
  if (event.type === 'user/message') {
    if (event.data?.source?.kind !== 'user') return
    const text = textOf(event.data.content)
    if (text.length > 0) cells.push({ kind: 'user', text })
  } else if (event.type === 'assistant/message') {
    const text = textOf(event.data?.message?.content)
    if (text.length > 0) cells.push({ kind: 'assistant', text })
  }
}

/** Text-only projection of content blocks. */
function textOf(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/** Append a recap to the next step's context, when the operator asked for it. */
function injectRecap(ctx, session, record, agent) {
  try {
    const target = agent ?? ctx.agents?.get?.(session.id)
    if (target?.inject === undefined) return
    const text = `归队简报（${record.at}）：\n${renderRecap(record)}`
    target.inject({
      id: `recap_${randomUUID()}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: {
        kind: 'actmem-recap',
        form: 'snapshot',
        sections: [{ name: 'actmem-recap', text }],
      },
    })
  } catch (error) {
    ctx.logger?.warn?.(`[actmem-recap] could not inject the recap: ${describe(error)}`)
  }
}

/** Human-facing rendering for the command surface. */
function formatRecap(record, triggerLabel) {
  const when = new Date(record.at)
  const stamp = Number.isNaN(when.getTime()) ? record.at : formatStamp(when)
  const notes = []
  if (record.truncated === true) notes.push('已截断')
  if (record.cardStored === true) notes.push('已入记忆卡')
  else if (typeof record.cardReason === 'string' && record.cardReason.length > 0) {
    notes.push(`记忆卡未写入：${shortReason(record.cardReason)}`)
  }
  const header = `简报 · ${stamp} · ${triggerLabel}${notes.map(note => ` · ${note}`).join('')}`
  return `${header}\n\n${renderRecap(record)}`
}

/** Shorten a card-write failure for a one-line command header. */
function shortReason(reason) {
  if (/unavailable/i.test(reason)) return '记忆卡组件不可用'
  if (/disabled/i.test(reason)) return '记忆卡已停用'
  return reason.length > 40 ? `${reason.slice(0, 40)}…` : reason
}

/** Local `YYYY-MM-DD HH:mm` stamp. */
function formatStamp(date) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Append-only JSONL store, one record per generated recap. */
function createStore(stateDir) {
  mkdirSync(stateDir, { recursive: true })
  const file = join(stateDir, 'recaps.jsonl')
  return {
    file,
    append(record) {
      appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
    },
    /** Every session id with its highest recap'd turn; seeds the temp-card gate. */
    /** @returns `Map<sessionId, maxCoveredTurn>`; a recap without a turn counts as 0. */
    recapCoverage() {
      const coverage = new Map()
      if (!existsSync(file)) return coverage
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        const trimmed = line.trim()
        if (trimmed.length === 0) continue
        try {
          const record = JSON.parse(trimmed)
          if (typeof record?.sessionId !== 'string' || record.sessionId.length === 0) continue
          const turn = Number.isInteger(record.turn) ? record.turn : 0
          const previous = coverage.get(record.sessionId) ?? -1
          if (turn > previous) coverage.set(record.sessionId, turn)
        } catch {
          // A torn final line from an interrupted write must not hide older records.
        }
      }
      return coverage
    },
    latest(sessionId) {
      if (!existsSync(file)) return undefined
      const lines = readFileSync(file, 'utf8').split('\n')
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index].trim()
        if (line.length === 0) continue
        try {
          const record = JSON.parse(line)
          if (String(record.sessionId) === sessionId) return record
        } catch {
          // A torn final line from an interrupted write must not hide older records.
        }
      }
      return undefined
    },
  }
}

/** Resolve, default, and validate the plugin configuration. */
function normalizeConfig(config) {
  const merged = { ...DEFAULTS, ...(config ?? {}), card: { ...DEFAULTS.card, ...(config?.card ?? {}) } }
  const stateDir = merged.stateDir.length > 0
    ? isAbsolute(merged.stateDir) ? merged.stateDir : resolve(merged.stateDir)
    : join(requireHome(), 'actmem-recap')
  if (merged.deliver !== 'store' && merged.deliver !== 'inject') {
    throw new TypeError(`dsh-actmem-recap: deliver must be "store" or "inject", got "${String(merged.deliver)}"`)
  }
  for (const key of ['delayMs', 'sweepIntervalMs', 'minCompletedTurns', 'minTurnsBetweenRecaps', 'historyMaxTurns', 'historyMaxBytes', 'summaryMaxChars', 'nextActionMaxChars', 'maxTokens']) {
    if (!Number.isInteger(merged[key]) || merged[key] < 0) {
      throw new TypeError(`dsh-actmem-recap: ${key} must be a non-negative integer`)
    }
  }
  if (merged.sweepIntervalMs > MAX_SWEEP_INTERVAL_MS) {
    throw new TypeError(`dsh-actmem-recap: sweepIntervalMs must be at most ${MAX_SWEEP_INTERVAL_MS}`)
  }
  if (merged.historyMaxBytes === 0 || merged.maxTokens === 0) {
    throw new TypeError('dsh-actmem-recap: historyMaxBytes and maxTokens must be positive')
  }
  const card = normalizeCardConfig(merged.card)
  const temp = normalizeTempConfig(merged.temp)
  return Object.freeze({ ...merged, stateDir, card, temp })
}

/**
 * Validate the memory-card placement.
 *
 * `scope` is restricted to 'local' and 'qq' on purpose: the card renders
 * 'shared' and 'bili' scopes into the Bilibili context, so those would leak a
 * recap into a public reply. 'local' is the default — it is visible to every
 * local conversation and explicitly excluded from the Bilibili context ('qq'
 * is still accepted for a caller that wants session-scoped placement, but then
 * only QQ-keyed sessions can read it back).
 */
/** Exported for tests: the accepted card scopes are a privacy boundary. */
export function normalizeCardConfig(card) {
  if (typeof card.enabled !== 'boolean') throw new TypeError('dsh-actmem-recap: card.enabled must be a boolean')
  if (card.scope !== 'local' && card.scope !== 'qq') {
    throw new TypeError('dsh-actmem-recap: card.scope must be "local" or "qq" — shared/bili scopes reach the Bilibili context')
  }
  if (!Number.isInteger(card.importance) || card.importance < 1 || card.importance > 100) {
    throw new TypeError('dsh-actmem-recap: card.importance must be an integer between 1 and 100')
  }
  if (!Array.isArray(card.tags) || card.tags.some(tag => typeof tag !== 'string' || tag.length === 0) || card.tags.length > 8) {
    throw new TypeError('dsh-actmem-recap: card.tags must be at most 8 non-empty strings')
  }
  if (!Number.isInteger(card.maxChars) || card.maxChars < 100 || card.maxChars > CARD_TEXT_MAX_CHARS) {
    throw new TypeError(`dsh-actmem-recap: card.maxChars must be an integer between 100 and ${CARD_TEXT_MAX_CHARS}`)
  }
  if (!Number.isInteger(card.timeoutMs) || card.timeoutMs < 1_000 || card.timeoutMs > 120_000) {
    throw new TypeError('dsh-actmem-recap: card.timeoutMs must be an integer between 1000 and 120000')
  }
  if (typeof card.writeSummaries !== 'boolean') {
    throw new TypeError('dsh-actmem-recap: card.writeSummaries must be a boolean (false keeps the card for facts only)')
  }
  if (!Number.isInteger(card.maxFacts) || card.maxFacts < 0 || card.maxFacts > 20) {
    throw new TypeError('dsh-actmem-recap: card.maxFacts must be an integer between 0 and 20')
  }
  if (!Number.isInteger(card.factImportance) || card.factImportance < 1 || card.factImportance > 100) {
    throw new TypeError('dsh-actmem-recap: card.factImportance must be an integer between 1 and 100')
  }
  return Object.freeze({ ...card, tags: Object.freeze([...card.tags]) })
}

/** The DSH home directory, when the runtime provides one. */
function homeDirectory() {
  const home = process.env.DSH_HOME
  return typeof home === 'string' && home.length > 0 ? home : undefined
}

/** The DSH home directory owning plugin state and the memory component. */
function requireHome() {
  const home = homeDirectory()
  if (home === undefined) {
    throw new Error('dsh-actmem-recap: DSH_HOME is unset and no stateDir was configured')
  }
  return home
}

/** Compact error text for logs and command results. */
function describe(error) {
  return error instanceof Error ? error.message : String(error)
}
