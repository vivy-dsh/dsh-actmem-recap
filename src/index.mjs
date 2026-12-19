/**
 * dsh-actmem-recap — 每轮一张记忆卡。
 *
 * 一轮结束就写三样东西，各归其位：
 *   1. **原始问答**（`raw/YYYY-MM.jsonl`）：他的原话 + 我说的话，全文不截断；不调模型、最先写，
 *      模型挂了也在。
 *   2. **宫殿条目**（MemPalace）：六栏全文 + 工具行 + 会话指针，走记忆插件的归档账本补投。
 *   3. **记忆卡**（ActMem）：`[房间 · 时间] #编号 摘要`，一行；下一会话开头读到的就是它。
 *
 * 为什么不用「每 30 分钟 / 至少 3 轮」那种门槛：那是给「偶尔补一份简报」设计的。现在要的是
 * 每轮都有记录，门槛只会让记录断在两条门槛之间。唯一的节流是「同一会话正在生成时不并发」。
 *
 * 覆盖游标（`recaps.jsonl` 里的 `turn`）保证不重不漏：模型失败或宫殿写失败时游标不动，
 * 下一轮把两轮的材料一起补；重试时条目编号只由（会话, 轮次）决定，归档端按 `archive_id` 幂等。
 *
 * @module dsh-actmem-recap
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { buildCardPrompt, DEFAULT_HISTORY_MAX_BYTES, DEFAULT_HISTORY_MAX_TURNS } from './prompt.mjs'
import { CardParseError, GIST_MAX_CHARS, parseCard } from './parse.mjs'
import { mintEntryId, renderEntryBody } from './entry.mjs'
import { rememberCard } from './remember.mjs'
import { appendCardRecord, appendFailedRecord, appendSkipRecord } from './cards.mjs'
import { DECIDE_DEFAULTS, decideTurn, normalizeDecideConfig } from './decide.mjs'
import { registerRecapHttp } from './http.mjs'
import { recentExchanges } from './history.mjs'
import { appendRawExchange } from './raw.mjs'
import {
  loadRoomTable, noteRoom, roomPromptLines, saveRoomTable,
  ROOM_IDLE_DAYS, ROOM_PROMPT_LIMIT,
} from './rooms.mjs'

export const name = 'dsh-actmem-recap'
export const inject = ['agents', 'commands', 'llm']

const COMMAND_NAME = 'recap'
const USAGE = '用法：/recap（现在补一张）或 /recap last（看上次存下的）'
/**
 * 一次调用的输出预算。
 *
 * 条目正文上限 4000 字（≈2800 token），加上 JSON 与工具行，1200 token 会把长轮次的
 * JSON 截断——2026-12-11 真机实测：17 轮里 4 轮没出卡，成功的那批最高 1178 token，
 * 正好贴着旧上限。给到 3000 留余量；只有长轮次才用得到。
 */
const DEFAULT_MAX_TOKENS = 3000
/** 一次补写的上限：连着一轮接一轮说的时候，最多追三次。 */
const MAX_CATCH_UP_RUNS = 3

/** 导出给测试：卡与房间的默认值不许悄悄漂。 */
export const DEFAULTS = Object.freeze({
  enabled: true,
  auto: true,
  historyMaxTurns: DEFAULT_HISTORY_MAX_TURNS,
  historyMaxBytes: DEFAULT_HISTORY_MAX_BYTES,
  maxTokens: DEFAULT_MAX_TOKENS,
  stateDir: '',
  card: Object.freeze({
    enabled: true,
    // `local` = 本机可见、绝不外发。卡上的内容是主人自己的对话，没有任何理由进 B站 公开回复。
    scope: 'local',
    importance: 60,
    tags: Object.freeze(['card']),
    gistMaxChars: GIST_MAX_CHARS,
    timeoutMs: 15_000,
  }),
  rooms: Object.freeze({ promptLimit: ROOM_PROMPT_LIMIT, idleDays: ROOM_IDLE_DAYS }),
  decide: DECIDE_DEFAULTS,
})

/**
 * 注册 `/recap` 与逐轮写卡。
 * @param ctx - cordis 上下文。
 * @param config - 见 {@link DEFAULTS}；未知键忽略。
 */
export function apply(ctx, config = {}) {
  const options = normalizeConfig(config)
  if (!options.enabled) return
  const home = homeDirectory()
  const card = options.card.enabled && home === undefined
    ? (ctx.logger?.warn?.('[actmem-recap] DSH_HOME is unset; card writes are off'), { ...options.card, enabled: false })
    : options.card
  const store = createStore(options.stateDir)
  const coverage = new Map(store.recapCoverage())
  // 生成失败的诊断账本：宿主的 stdout 不一定收得到，失败原因写盘更可靠。
  const failureFile = join(options.stateDir, 'failures.jsonl')
  const recordFailure = (sessionId, turn, reason, sample = '') => {
    try {
      appendFileSync(failureFile, `${JSON.stringify({
        at: new Date().toISOString(),
        sessionId,
        turn: Number.isInteger(turn) ? turn : null,
        reason: String(reason ?? '').slice(0, 300),
        sample: String(sample ?? '').slice(0, 300),
      })}\n`, 'utf8')
    } catch (error) {
      ctx.logger?.warn?.(`[actmem-recap] could not record the failure: ${describe(error)}`)
    }
  }
  const rooms = loadRoomTable(options.stateDir)
  const inFlight = new Set()
  // 同一轮只写一次原始账本：`turn/end` 正常只发一次，但重放事件时不该把同一句话记两遍。
  const rawWritten = new Set()

  const coveredTurn = sessionId => coverage.get(sessionId) ?? -1

  /**
   * 生成并写入一轮；成功后前移游标。
   *
   * @returns 写入的记录，或 undefined（没有可写的对话 / 写入失败，游标不动）。
   */
  async function run(session, { trigger = 'auto', signal, turn, status = 'completed' } = {}) {
    const sessionId = String(session.id ?? '')
    if (sessionId.length === 0) return undefined
    if (inFlight.has(sessionId)) return undefined
    inFlight.add(sessionId)
    try {
      let current = Number.isInteger(turn) ? turn : undefined
      let record
      for (let attempt = 0; attempt < MAX_CATCH_UP_RUNS; attempt += 1) {
        try {
          record = await generateAndStore(ctx, session, {
            options, home, card, store, coverage, rooms, turn: current, status,
            allowSkip: trigger === 'auto',
          })
        } catch (error) {
          const reason = describe(error)
          recordFailure(sessionId, current, reason, error?.sample ?? '')
          // 判定已过（要成卡）但写卡失败：留一条终态标记，界面不再白等「写入中」。
          // 覆盖游标没前移，下一轮会把这段材料补进下一张卡。
          try {
            appendFailedRecord(options.stateDir, {
              at: new Date().toISOString(), atMs: Date.now(), sessionId, turn: current, why: reason, status,
            })
          } catch { /* 标记失败不影响下一轮重试 */ }
          throw error
        }
        if (record === undefined) break
        // 这一轮交给下一张卡综合：不补写，覆盖游标已经在里面前移了。
        if (record.skipped === true) break
        // 生成期间又来了一轮：接着补，别把它留在门外。没有轮次的会话（测试替身、
        // 旧的会话日志）一次就够——拿不到「更新的一轮」就没有补的理由。
        const newest = latestTurn(session)
        if (!Number.isInteger(newest) || newest <= coveredTurn(sessionId)) break
        current = newest
      }
      return record
    } finally {
      inFlight.delete(sessionId)
    }
  }

  const handler = async invocation => {
    const rawInput = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : ''
    const session = invocation?.agent?.session
    if (session === undefined) return { kind: 'error', text: '这个命令需要会话上下文。' }
    const sessionId = String(session.id)
    if (rawInput === 'last') {
      const record = store.latest(sessionId)
      if (record === undefined) return { kind: 'success', text: '这个会话还没有存过卡。' }
      return { kind: 'success', text: formatCard(record, '上次') }
    }
    if (rawInput !== '' && rawInput !== 'now') return { kind: 'error', text: USAGE }
    try {
      const record = await run(session, { trigger: 'manual', signal: invocation.signal })
      if (record === undefined) return { kind: 'success', text: '这一轮还没有可以写成卡的对话（或上一次写入失败，等下一轮重试）。' }
      return { kind: 'success', text: formatCard(record, '手动') }
    } catch (error) {
      if (invocation?.signal?.aborted) return { kind: 'error', text: '记忆卡生成已取消。' }
      if (error instanceof CardParseError) return { kind: 'error', text: `模型没有按约定格式回答：${error.message}` }
      return { kind: 'error', text: `记忆卡生成失败：${describe(error)}` }
    }
  }

  /**
   * 一轮结束：先落原始问答（确定性、不调模型），再触发写卡。
   *
   * 原始账本放在 `auto` 之外：即使关了自动写卡，他说过的话仍然要留着。
   */
  const onSessionEvent = (session, event) => {
    if (event?.type !== 'turn/end') return
    const sessionId = String(session?.id ?? '')
    if (sessionId.length === 0) return
    // 内部自动化会话（做梦 / 执行器 / 路由器）与子 agent 不是主人说的话，不写。
    if (isSubagentSession(session) || isInternalSessionId(sessionId)) return
    const turn = typeof event.data?.turn === 'number' ? event.data.turn : undefined
    const reason = event.data?.reason
    const status = typeof reason?.kind === 'string' ? reason.kind : 'completed'
    captureRaw(session, turn)
    if (!options.auto) return
    if (turn !== undefined && turn <= coveredTurn(sessionId)) return
    void run(session, { trigger: 'auto', turn, status }).catch(error => {
      ctx.logger?.warn?.(`[actmem-recap] card write failed: ${describe(error)}`)
    })
  }

  /** 把这一轮的原话与回复写进原始账本；失败只告警。 */
  function captureRaw(session, turn) {
    try {
      const sessionId = String(session.id)
      const key = `${sessionId}:${Number.isInteger(turn) ? turn : '?'}`
      if (rawWritten.has(key)) return
      // 按轮次取：打断的轮次也要记「他的原话 + 我的半截回复」，不能拿上一轮顶替。
      const exchange = thisTurnExchange(session, turn)
      if (exchange.user.length === 0 && exchange.assistant.length === 0) return
      appendRawExchange({
        stateDir: options.stateDir,
        atMs: Date.now(),
        sessionId,
        turn,
        user: exchange.user,
        assistant: exchange.assistant,
        interrupted: exchange.interrupted,
      })
      if (rawWritten.size > 500) rawWritten.delete(rawWritten.keys().next().value)
      rawWritten.add(key)
    } catch (error) {
      ctx.logger?.warn?.(`[actmem-recap] could not append the raw transcript: ${describe(error)}`)
    }
  }

  ctx.effect(function* registerActmemRecap() {
    yield ctx.on('session/event', onSessionEvent)
    yield ctx.commands.register({
      definitionId: 'dsh-actmem-recap',
      name: COMMAND_NAME,
      description: 'Write this turn into the memory card',
      handler,
    })
  }, 'actmem-recap lifecycle')

  // 浏览器只读接口：聊天窗口末尾的卡片按（会话, 轮次）来取这一轮写出来的卡。
  // `ctx.inject` 缺能力时只是没有面板，插件其余部分照常。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], child => registerRecapHttp(child, { stateDir: options.stateDir, logger: ctx.logger }))
  }

  ctx.logger?.info?.(`[actmem-recap] ready (auto=${options.auto}, raw=${options.stateDir}/raw, rooms=${rooms.rooms.length})`)
}

/** 生成一次并写卡；成功返回记录，失败返回 undefined（游标不动）。 */
async function generateAndStore(ctx, session, { options, home, card, store, coverage, rooms, turn: eventTurn, status = 'completed', allowSkip = false }) {
  const sessionId = String(session.id)
  const cells = visibleCells(session)
  if (cells.length === 0) return undefined
  // 优先用事件给的轮次：它比「扫一遍会话日志」可靠，也不用每轮全文扫描。
  const turn = Number.isInteger(eventTurn) ? eventTurn : latestTurn(session)

  // 分诊：这一轮单独成卡（new），还是交给下一张卡综合（skip）。
  // 判定失败回退 new；没正常结束的轮次在 decideTurn 里直接 skip，不花模型调用。
  if (allowSkip) {
    const exchange = thisTurnExchange(session, turn)
    const previous = store.latestCard(sessionId)
    const decision = await decideTurn(ctx, {
      session,
      turn,
      status,
      exchange,
      // 世界网关的决策插槽（TypeSafe / 千问）优先；网关没接或没启用时判定器自己回退普通模型。
      hub: typeof ctx.get === 'function' ? ctx.get('capabilityHub') : undefined,
      previousGist: previous?.gist ?? '',
      skippedTurns: store.recentSkips(sessionId, 3),
      options: options.decide,
    })
    recordDecision(options.stateDir, { sessionId, turn, status, decision })
    if (decision.decision === 'skip') {
      const at = Date.now()
      try {
        appendSkipRecord(options.stateDir, {
          at: new Date(at).toISOString(), atMs: at, sessionId, turn, why: decision.why, status,
        })
      } catch (error) {
        ctx.logger?.warn?.(`[actmem-recap] could not write the skip mark: ${describe(error)}`)
      }
      store.append({
        at: new Date(at).toISOString(),
        sessionId,
        trigger: 'skip',
        turn,
        decision: 'skip',
        decisionCode: decision.code ?? '',
        why: decision.why ?? '',
        status,
      })
      if (Number.isInteger(turn) && turn > (coverage.get(sessionId) ?? -1)) coverage.set(sessionId, turn)
      return { skipped: true, turn, decision }
    }
  }

  const roomLines = roomPromptLines(rooms, { limit: options.rooms.promptLimit, idleDays: options.rooms.idleDays })
  const { prompt, historyBytes } = buildCardPrompt(cells, {
    roomLines,
    maxTurns: options.historyMaxTurns,
    maxBytes: options.historyMaxBytes,
  })
  if (prompt.length === 0) return undefined
  const target = resolveTarget(session)
  if (target === undefined) throw new Error('这个会话还没有路由过 provider/model，无法生成记忆卡')
  const started = Date.now()
  const collected = await collectStream(ctx, {
    provider: target.provider,
    model: target.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    maxTokens: options.maxTokens,
    sessionId,
  })
  const parsed = (() => {
    try {
      return parseCard(collected.text, { gistMaxChars: card.gistMaxChars })
    } catch (error) {
      // 把模型原文带回给调用方写诊断：截断、少字段、不是 JSON 都要能在盘上看到。
      if (error !== null && typeof error === 'object') error.sample = collected.text.slice(0, 300)
      throw error
    }
  })()
  const at = Date.now()
  const entryId = mintEntryId(sessionId, turn)
  const room = parsed.room || '其他'
  const entryText = renderEntryBody({ room, points: parsed.points, tools: parsed.tools, at, turn, sessionId })

  const remembered = card.enabled
    ? await rememberCard({
      home,
      card: { ...parsed, room },
      entry: { id: entryId, text: entryText },
      at,
      turn,
      sessionId,
      config: card,
    })
    : { stored: false, duplicate: false, reason: 'card disabled' }
  if (!remembered.stored && !remembered.duplicate) {
    ctx.logger?.warn?.(`[actmem-recap] could not write the card: ${remembered.reason}`)
    return undefined
  }

  const record = {
    at: new Date(at).toISOString(),
    sessionId,
    trigger: 'auto',
    turn,
    entryId,
    room,
    topic: parsed.topic,
    gist: parsed.gist,
    provider: target.provider,
    model: target.model,
    truncated: parsed.truncated,
    historyBytes,
    elapsedMs: Date.now() - started,
    cardStored: remembered.stored,
    ...(collected.usage === undefined ? {} : { usage: collected.usage }),
  }
  store.append(record)
  // 聊天窗口末尾那张可视化卡读的就是这一份：只读、本机、只给界面。
  // 写失败不影响记忆写入，所以失败只告警。
  try {
    appendCardRecord(options.stateDir, {
      at: record.at,
      atMs: at,
      sessionId,
      turn,
      entryId,
      room,
      topic: parsed.topic,
      gist: parsed.gist,
      points: parsed.points,
      tools: parsed.tools,
      truncated: parsed.truncated,
    })
  } catch (error) {
    ctx.logger?.warn?.(`[actmem-recap] could not write the card read model: ${describe(error)}`)
  }
  if (Number.isInteger(turn) && turn > (coverage.get(sessionId) ?? -1)) coverage.set(sessionId, turn)
  if (remembered.stored) {
    noteRoom(rooms, room, record.at)
    try { saveRoomTable(options.stateDir, rooms) } catch (error) {
      ctx.logger?.warn?.(`[actmem-recap] could not save the room table: ${describe(error)}`)
    }
  }
  return record
}

/**
 * 消费一次模型流。
 * @returns `{ text, usage, finish }`。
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

/** 会话当前路由的 provider/model —— 与主人当前使用的是同一个，不另配便宜模型。 */
function resolveTarget(session) {
  const header = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined
  const config = header?.config
  if (typeof config?.provider !== 'string' || config.provider.length === 0) return undefined
  if (typeof config?.model !== 'string' || config.model.length === 0) return undefined
  return { provider: config.provider, model: config.model }
}

/** 会话日志里最大的轮次。 */
function latestTurn(session) {
  const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
  let turn
  for (const event of events) {
    if (event?.type === 'turn/end' && typeof event.data?.turn === 'number') turn = event.data.turn
  }
  return turn
}

/**
 * 「这一轮」的家伙：按 `turn/start` 定位本轮，取他的原话与我的回复。
 *
 * 为什么不用 `recentExchanges` 猜「最后一对」：打断的轮次只有用户消息 + 半截回复，
 * 凑不成一对，它会退回去把上一轮完整问答又记一遍（2026-12-12 实测：raw 里 turn 4
 * 记成了 turn 3 的原文）。按轮次取之后，打断轮也记它自己的原话，并带上
 * `interrupted` 标记——写卡时那句半截回复不能被当成结论引用。
 *
 * 没有 `turn/start` 的旧日志或测试替身退回「最近一轮完整问答」，保证兼容。
 *
 * @param session - 会话（`snapshotEvents()`）。
 * @param turn - 轮次；缺失时用最近一轮。
 * @returns `{ user, assistant, interrupted, exact }`。
 */
export function thisTurnExchange(session, turn) {
  const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
  const target = Number.isInteger(turn) ? turn : undefined
  if (target !== undefined) {
    let start = -1
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'turn/start' && event.data?.turn === target) { start = index; break }
    }
    if (start >= 0) {
      const users = []
      let assistant = ''
      let interrupted = false
      for (let index = start; index < events.length; index += 1) {
        const event = events[index]
        if (event?.type === 'turn/end' && event.data?.turn === target) break
        if (event?.type === 'user/message') {
          if (event.data?.source?.kind !== 'user') continue
          const text = textOf(event.data?.content)
          if (text.length > 0) users.push(text)
        } else if (event?.type === 'assistant/message') {
          if (event.data?.turn !== target) continue
          const text = textOf(event.data?.message?.content)
          if (text.length > 0) assistant = text
          if (event.data?.interrupted === true) interrupted = true
        }
      }
      return { user: users.join('\n\n'), assistant, interrupted, exact: true }
    }
  }
  const [exchange] = recentExchanges(visibleCells(session), 1)
  if (exchange === undefined) return { user: '', assistant: '', interrupted: false, exact: false }
  return { user: exchange.user, assistant: exchange.assistant, interrupted: false, exact: false }
}

/**
 * 可见单元：他的原话、我说的话、我用过哪些工具。
 *
 * 注入的运行时上下文、工具结果正文不进来：前者不是对话，后者会把上下文撑爆（也不该被
 * 二次概括）。工具调用只留名字与参数摘要——「我做了什么」的字面锚点在这里。
 */
export function visibleCells(session) {
  const cells = []
  const nodes = session?.surface?.nodes
  if (Array.isArray(nodes) && typeof session.eventAt === 'function') {
    for (const seq of nodes) collectCell(cells, session.eventAt(seq))
    // `tool/call` 不是 surface 节点（surface 只有 user / assistant / tool-result 等消息事件），
    // 所以工具行要单独从事件日志里补。只留最近 32 条：提示里最多用 8 行。
    const calls = []
    for (const event of typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []) {
      if (event?.type !== 'tool/call') continue
      calls.push(event)
      if (calls.length > 32) calls.shift()
    }
    for (const event of calls) collectCell(cells, event)
    return cells
  }
  const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
  for (const event of events) collectCell(cells, event)
  return cells
}

/** 追加一个单元。 */
function collectCell(cells, event) {
  if (event === null || typeof event !== 'object') return
  if (event.type === 'user/message') {
    if (event.data?.source?.kind !== 'user') return
    const text = textOf(event.data.content)
    if (text.length > 0) cells.push({ kind: 'user', text })
    return
  }
  if (event.type === 'assistant/message') {
    const text = textOf(event.data?.message?.content)
    if (text.length > 0) cells.push({ kind: 'assistant', text })
    return
  }
  if (event.type === 'tool/call') {
    const toolName = String(event.data?.name ?? '').trim()
    if (toolName.length === 0) return
    const args = argumentsBrief(event.data?.arguments)
    cells.push({ kind: 'tool', text: args.length > 0 ? `工具 ${toolName}: ${args}` : `工具 ${toolName}` })
  }
}

/** 工具参数的一句话摘要：命令 / 路径优先，其次压平后的原文。 */
function argumentsBrief(raw) {
  if (typeof raw !== 'string') return raw === undefined || raw === null ? '' : JSON.stringify(raw).slice(0, 100)
  let parsed
  try { parsed = JSON.parse(raw) } catch { return raw.replace(/\s+/g, ' ').trim().slice(0, 100) }
  if (parsed === null || typeof parsed !== 'object') return String(parsed).slice(0, 100)
  const preferred = ['command', 'file_path', 'path', 'pattern', 'query', 'id', 'url', 'prompt']
  for (const key of preferred) {
    const value = parsed[key]
    if (typeof value === 'string' && value.trim().length > 0) return `${key}=${value.replace(/\s+/g, ' ').trim().slice(0, 90)}`
  }
  return JSON.stringify(parsed).slice(0, 100)
}

/** 文本投影。 */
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

/** 命令面板里的一行卡。 */
function formatCard(record, triggerLabel) {
  const when = new Date(record.at)
  const stamp = Number.isNaN(when.getTime()) ? record.at : formatStamp(when)
  const notes = []
  if (record.truncated === true) notes.push('已截断')
  if (record.cardStored === true) notes.push('已入卡')
  const head = `记忆卡 · ${stamp} · ${triggerLabel}${notes.map(note => ` · ${note}`).join('')}`
  const lines = [head, `[${record.room ?? '其他'}]${record.entryId ? ` #${record.entryId}` : ''} ${record.gist ?? ''}`]
  if (record.entryId) lines.push('', `详情：memory_browse action:"entry" id:"${record.entryId}"`)
  return lines.join('\n')
}

/** 本地 `YYYY-MM-DD HH:mm`。 */
function formatStamp(date) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 生成日志：每轮一条，也用来在重启后恢复覆盖游标。 */
function createStore(stateDir) {
  mkdirSync(stateDir, { recursive: true })
  const file = join(stateDir, 'recaps.jsonl')
  return {
    file,
    append(record) {
      appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
    },
    /** 每个会话已覆盖到的最高轮次。 */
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
          if (turn > (coverage.get(record.sessionId) ?? -1)) coverage.set(record.sessionId, turn)
        } catch {
          // 撕裂的末行不该藏起更早的记录。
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
          // 同上。
        }
      }
      return undefined
    },
    /** 这个会话最近一张真正的卡（跳过 skip 记录），给判定器做上下文。 */
    latestCard(sessionId) {
      if (!existsSync(file)) return undefined
      const lines = readFileSync(file, 'utf8').split('\n')
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index].trim()
        if (line.length === 0) continue
        try {
          const record = JSON.parse(line)
          if (String(record.sessionId) !== sessionId) continue
          if (typeof record.gist === 'string' && record.gist.length > 0) return record
        } catch {
          // 撕裂的末行不该藏起更早的记录。
        }
      }
      return undefined
    },
    /** 这个会话最近被跳过的轮次（旧 → 新），给下一张卡提示「这几轮要综合」。 */
    recentSkips(sessionId, limit = 3) {
      if (!existsSync(file)) return []
      const lines = readFileSync(file, 'utf8').split('\n')
      const turns = []
      for (let index = lines.length - 1; index >= 0 && turns.length < limit; index -= 1) {
        const line = lines[index].trim()
        if (line.length === 0) continue
        try {
          const record = JSON.parse(line)
          if (String(record.sessionId) !== sessionId) continue
          if (record.trigger === 'skip' && Number.isInteger(record.turn)) turns.push(record.turn)
        } catch {
          // 同上。
        }
      }
      return turns.reverse()
    },
  }
}

/** 收敛并校验配置。坏的配置直接抛，让插件加载失败响一声。 */
function normalizeConfig(config) {
  const merged = {
    ...DEFAULTS,
    ...(config ?? {}),
    card: { ...DEFAULTS.card, ...(config?.card ?? {}) },
    rooms: { ...DEFAULTS.rooms, ...(config?.rooms ?? {}) },
    decide: { ...DEFAULTS.decide, ...(config?.decide ?? {}) },
  }
  const stateDir = merged.stateDir.length > 0
    ? isAbsolute(merged.stateDir) ? merged.stateDir : resolve(merged.stateDir)
    : join(requireHome(), 'actmem-recap')
  for (const [key, low, high] of [['historyMaxTurns', 1, 20], ['historyMaxBytes', 1000, 200_000], ['maxTokens', 100, 8000]]) {
    const value = merged[key]
    if (!Number.isInteger(value) || value < low || value > high) {
      throw new TypeError(`dsh-actmem-recap: ${key} must be an integer between ${low} and ${high}`)
    }
  }
  const card = normalizeCardConfig(merged.card)
  const rooms = normalizeRoomsConfig(merged.rooms)
  const decide = normalizeDecideConfig(merged.decide)
  return Object.freeze({ ...merged, stateDir, card, rooms, decide })
}

/**
 * 校验卡的位置。
 *
 * `scope` 只允许 'local' 与 'qq'：'shared' / 'bili' 会把卡渲染进 B站 的上下文，
 * 那是公开回复。默认 'local'：本机所有会话可见，且明确不进 B站。
 */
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
  if (!Number.isInteger(card.gistMaxChars) || card.gistMaxChars < 20 || card.gistMaxChars > 400) {
    throw new TypeError('dsh-actmem-recap: card.gistMaxChars must be an integer between 20 and 400')
  }
  if (!Number.isInteger(card.timeoutMs) || card.timeoutMs < 1_000 || card.timeoutMs > 120_000) {
    throw new TypeError('dsh-actmem-recap: card.timeoutMs must be an integer between 1000 and 120000')
  }
  return Object.freeze({ ...card, tags: Object.freeze([...card.tags]) })
}

/** 校验房间表的使用参数。 */
export function normalizeRoomsConfig(rooms) {
  if (!Number.isInteger(rooms.promptLimit) || rooms.promptLimit < 1 || rooms.promptLimit > 60) {
    throw new TypeError('dsh-actmem-recap: rooms.promptLimit must be an integer between 1 and 60')
  }
  if (!Number.isInteger(rooms.idleDays) || rooms.idleDays < 1 || rooms.idleDays > 365) {
    throw new TypeError('dsh-actmem-recap: rooms.idleDays must be an integer between 1 and 365')
  }
  return Object.freeze({ ...rooms })
}

/** DSH home，运行时提供。 */
function homeDirectory() {
  const home = process.env.DSH_HOME
  return typeof home === 'string' && home.length > 0 ? home : undefined
}

/** 没有 DSH_HOME 也没有显式 stateDir 时才失败。 */
function requireHome() {
  const home = homeDirectory()
  if (home === undefined) throw new Error('dsh-actmem-recap: DSH_HOME is unset and no stateDir was configured')
  return home
}

/** 判定审计：每轮一条，skip/new、是否回退、耗时都留在盘上。 */
function recordDecision(stateDir, record) {
  try {
    appendFileSync(join(stateDir, 'decisions.jsonl'), `${JSON.stringify({
      at: new Date().toISOString(),
      sessionId: record.sessionId,
      turn: Number.isInteger(record.turn) ? record.turn : null,
      status: record.status,
      decision: record.decision?.decision,
      fallback: record.decision?.fallback === true,
      source: record.decision?.source ?? '',
      ...(Number.isFinite(record.decision?.confidence) ? { confidence: record.decision.confidence } : {}),
      code: record.decision?.code ?? '',
      why: record.decision?.why ?? '',
      elapsedMs: Number.isFinite(record.decision?.elapsedMs) ? record.decision.elapsedMs : null,
    })}\n`, 'utf8')
  } catch {
    // 审计坏掉不该影响分诊结果。
  }
}

/** 一行错误文本。 */
function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 子 agent：工具型短命会话，不该写记忆也不该被写。 */
export function isSubagentSession(session) {
  const header = session?.header
  if (header === undefined || header === null) return false
  if (header.origin === 'subagent') return true
  return Number(header.delegationDepth ?? 0) > 0
}

/** 内部自动化会话前缀：做梦 / 执行器。路由器（orchestrator-*）是主会话，必须有卡。 */
const INTERNAL_SESSION_PREFIXES = ['dream-', 'worker-']

/** 这个会话是否是内部自动化会话。 */
export function isInternalSessionId(sessionId) {
  const raw = String(sessionId ?? '')
  return INTERNAL_SESSION_PREFIXES.some(prefix => raw.startsWith(prefix))
}
