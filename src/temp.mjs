/**
 * 临时记忆卡 —— 跨会话的短期连续性。
 *
 * 为什么是独立的一块、而不是写进衰减记忆卡：记忆卡有槽位上限、有清晰度阶梯、
 * 有 `retiredAt` 归档语义，这些都是为「长期记忆」设计的。十年级的短期连续性
 * 塞进去会挤掉真正该记住的东西，还要给卡加时间过滤与剪枝。这里另起一条只追加
 * 的账本，读取时按窗口过滤，卡的写者与渲染代码一个字节都不用动。
 *
 * 为什么冻结成「每会话一份、只算一次」：runtime context 每轮都会重新装配，若文本
 * 随新条目增长，会话的前缀每轮都变，前缀 KV cache 全废（现场实测过一次
 * cacheReadTokens 八千六百万）。冻结一次之后，一个会话在它整个生命周期里看到的
 * 是同一段文字——这也正好就是「老会话不同步」的实现，不需要再比创建时间。
 *
 * 判据是「这个会话有没有被 recap 过」，不是「轮次够不够」：`minCompletedTurns`
 * 只是「暂时不会 recap」的代理；一个有五轮、还没到 `delayMs` 的会话同样没进卡，
 * 它刚说的话也应该让新会话看见。
 *
 * @module dsh-actmem-recap/temp
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { recentExchanges } from './history.mjs'

/** 稳定的 context 名；与 `actmem:card` 并列，不遮蔽它。 */
export const TEMP_CONTEXT_NAME = 'actmem:temp'

/** 紧跟在记忆卡（130）之后、路径与端点（200）之前。 */
export const TEMP_CONTEXT_ORDER = 131

/** 账本文件名，与 `recaps.jsonl` 同目录。 */
export const TEMP_FILE_NAME = 'temp.jsonl'

/**
 * 历史遗留的省略标记。
 *
 * v1 用它表示「全文区有丢弃」。v2 改成全文 + 索引两档之后，索引区本身的遗漏
 * 由 `…（还有 N 轮）` 表示，这个常量不再被渲染使用；保留导出只因为它是既定
 * 对外名称，删掉会让引用它的外部脚本失败。
 */
export const TEMP_OMITTED = '[更早的会话片段已省略]'

/** 渲染块的抬头。 */
export const TEMP_INTRO = '【临时记忆卡 · 其他会话最近的近况】'

/** 索引区的抬头。 */
export const TEMP_INDEX_INTRO = '【更早的索引 · 需要细节时可按会话查全量】'

const DEFAULTS = Object.freeze({
  enabled: true,
  // 24 小时：「最近的对话」而不是「刚刚说过的话」。10 分钟窗口在真实节奏下
  // 几乎永远不会命中——实测从一句话说完到开下一个会话经常超过 10 分钟。
  windowMinutes: 1440,
  // 3 条全文（约 1050 字）+ 索引区，整体压在 1500 以内。
  maxChars: 1500,
  // 给全文的最近条数；其余一律进索引区，保证「全覆盖」而不是「只覆盖最近的」。
  fullEntries: 3,
  userMaxChars: 300,
  assistantHeadChars: 150,
  assistantTailChars: 100,
  // 索引区每条摘要的字符数。
  indexChars: 42,
  maxEntries: 200,
})

/** 未来时间的容忍上限：只挡真正的时钟跳变，不挡几秒抖动。 */
const FUTURE_TOLERANCE_MS = 60_000

/** 冻结文本的会话上限；现场 47 个会话，留十倍余量。 */
const FROZEN_LIMIT = 500

/**
 * 账本里「已被 recap 覆盖」的条目达到多少条就顺势清理。
 *
 * 读侧已经不看它们了（`selectTempEntries` 按轮次跳过），但文件只追加不删，
 * 一句「已退役」就只剩字面意思。现场实测 112 条里 70 条已覆盖——留着的唯一
 * 后果是排查时会误判。取 32 是为了不每轮都重写整个文件（约 85 KB）。
 */
export const COVERED_PRUNE_MIN = 32

/**
 * 归一化并校验 `temp` 配置。未知键忽略；非法值抛错让插件加载失败，
 * 与 `normalizeCardConfig` 同样的「配置错误要响」态度。
 * @param raw - cordis patch 里的 `temp` 段。
 * @returns 冻结后的配置对象。
 */
export function normalizeTempConfig(raw = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const merged = { ...DEFAULTS, ...source }
  if (typeof merged.enabled !== 'boolean') {
    throw new TypeError('dsh-actmem-recap: temp.enabled must be a boolean')
  }
  const ranges = {
    windowMinutes: [1, 1440],
    maxChars: [100, 8000],
    fullEntries: [0, 50],
    userMaxChars: [20, 2000],
    assistantHeadChars: [0, 2000],
    assistantTailChars: [0, 2000],
    indexChars: [10, 200],
    maxEntries: [10, 5000],
  }
  for (const [key, [low, high]] of Object.entries(ranges)) {
    const value = merged[key]
    if (!Number.isInteger(value) || value < low || value > high) {
      throw new TypeError(`dsh-actmem-recap: temp.${key} must be an integer between ${low} and ${high}`)
    }
  }
  return Object.freeze(merged)
}

/**
 * 会话 id 的短形态，用在索引区。
 *
 * 完整 id 是 40 字符（`session-588a64b4-2a89-4c47-a320-2e2df700676e`），
 * 十七条就吃掉 680 字符，正好是索引区的整个预算。前 8 位在实测的 47 个
 * 会话里唯一，够用；要查全量时按这个前缀去 `sessions/*​/session-<前缀>*` 匹配。
 *
 * @param sessionId - 完整会话 id，可能带 `session-` / `orchestrator-` 等前缀。
 * @returns 最多 8 个字符的短 id。
 */
export function shortSessionId(sessionId) {
  const raw = String(sessionId ?? '')
  for (const prefix of ['session-', 'orchestrator-', 'dream-', 'worker-']) {
    if (raw.startsWith(prefix)) return raw.slice(prefix.length, prefix.length + 8)
  }
  return raw.slice(0, 8)
}

/** 按码点切出头部不超过 `count` 个字符的前缀。 */
function headByChars(text, count) {
  if (count <= 0) return ''
  const characters = Array.from(text)
  return characters.length <= count ? text : characters.slice(0, count).join('')
}

/** 按码点切出末尾不超过 `count` 个字符的后缀。 */
function tailByChars(text, count) {
  if (count <= 0) return ''
  const characters = Array.from(text)
  return characters.length <= count ? text : characters.slice(-count).join('')
}

/**
 * 把一轮可见对话压成一条临时条目。
 *
 * 助手正文短的整段保留、不加记号；长的取头尾并在中间放一个省略号——单轮里
 * 开场与结论通常就是全部信息量，中间往往是工具过程的复述。
 *
 * @param exchange - `{ user, assistant }`（来自 `recentExchanges`）。
 * @param config - {@link normalizeTempConfig} 的结果。
 * @returns `{ user, assistant, truncated }`；user 为空时返回 undefined。
 */
export function composeTempEntry(exchange, config) {
  const user = typeof exchange?.user === 'string' ? exchange.user.trim() : ''
  if (user.length === 0) return undefined
  const budget = config.assistantHeadChars + config.assistantTailChars
  const full = typeof exchange?.assistant === 'string' ? exchange.assistant.trim() : ''
  let assistant = ''
  let truncated = false
  if (full.length > 0 && full.length <= budget) {
    assistant = full
  } else if (full.length > 0) {
    const head = headByChars(full, config.assistantHeadChars)
    const tail = tailByChars(full, config.assistantTailChars)
    assistant = `${head}…${tail}`
    truncated = true
  }
  const clippedUser = Array.from(user)
  const userFits = clippedUser.length <= config.userMaxChars
  const userText = userFits ? user : `${headByChars(user, config.userMaxChars - 1)}…`
  return { user: userText, assistant, truncated: truncated || !userFits }
}

/**
 * 只追加的临时账本。
 * @param stateDir - `$DSH_HOME/actmem-recap`。
 * @returns `{ file, append, read }`。
 */
export function createTempStore(stateDir) {
  mkdirSync(stateDir, { recursive: true })
  const file = join(stateDir, TEMP_FILE_NAME)

  /** Read every parseable line; a torn final line must not hide older entries. */
  function read() {
    if (!existsSync(file)) return []
    const entries = []
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const entry = JSON.parse(trimmed)
        if (typeof entry?.sessionId === 'string' && Number.isFinite(entry?.atMs)) entries.push(entry)
      } catch {
        // A torn write is dropped, not fatal.
      }
    }
    return entries
  }

  /** Whether the file ends without a newline, i.e. a torn append is sitting there. */
  function endsMidLine() {
    if (!existsSync(file)) return false
    const content = readFileSync(file, 'utf8')
    return content.length > 0 && !content.endsWith('\n')
  }

  return {
    file,
    read,
    /**
     * Append one entry, compacting first when the ledger grew past its bound.
     * @param entry - `{ atMs, sessionId, turn, user, assistant, truncated }`.
     * @param config - `{ maxEntries, windowMinutes, isCovered }`；`isCovered` 与读侧同一个判据。
     */
    append(entry, { maxEntries, windowMinutes, isCovered }) {
      const existing = read()
      const coveredBy = item => typeof isCovered === 'function'
        && Number.isInteger(item.turn)
        && isCovered(item.sessionId, item.turn)
      // 历史遗留的内部会话行（修好之前写进来的 Dream 指令）每写一次顺手清一次。
      // 读侧虽然已经挡住了，但它们留在盘上只会让下次排查时误以为还在生效。
      const legacy = existing.some(item => isInternalSessionId(item.sessionId))
      // 已被 recap 覆盖的条目同理：读侧已经不投递，留着只会让账本骗人。
      const covered = existing.filter(coveredBy).length
      if (legacy || existing.length + 1 > maxEntries || covered >= COVERED_PRUNE_MIN) {
        // Keep only what the window could still select; the read side filters
        // by age anyway, so this pass exists purely for disk hygiene.
        const cutoff = entry.atMs - windowMinutes * 60_000
        const kept = existing.filter(item => item.atMs >= cutoff
          && !isInternalSessionId(item.sessionId)
          && !coveredBy(item))
        writeFileSync(file, kept.map(item => `${JSON.stringify(item)}\n`).join(''), 'utf8')
      } else if (endsMidLine()) {
        // A torn final line without a newline would swallow the next append,
        // so close it off first; the torn line itself is dropped by `read`.
        appendFileSync(file, '\n', 'utf8')
      }
      appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
    },
  }
}

/**
 * 选出这次装配该让模型看见的条目。
 *
 * 退出池子按**轮次**判，不按会话：recap 只覆盖到它生成那一刻为止的轮次，
 * 之后的新轮次既不在 recap 里、也不该被它的存在挡在池子外面。所以
 * `isCovered(sessionId, turn)` 说「这一轮已经被 recap 吃下了」才跳过。
 *
 * 过期条目不在这删——读取时过滤就够了，删是压实器的事。
 *
 * @param entries - {@link createTempStore} 读出的全部条目。
 * @param options - `{ nowMs, windowMinutes, sessionId, isCovered }`。
 * @returns 正序（旧 → 新）的可用条目。
 */
export function selectTempEntries(entries, { nowMs, windowMinutes, sessionId, isCovered = () => false }) {
  const windowMs = windowMinutes * 60_000
  const oldest = nowMs - windowMs
  const newest = nowMs + FUTURE_TOLERANCE_MS
  const selected = []
  for (const entry of entries) {
    if (entry.atMs < oldest || entry.atMs > newest) continue
    if (entry.sessionId === sessionId) continue
    // 读侧也要挡：账本里可能已经躺着历史遗留的内部会话条目（修好之前写进去的
    // Dream 指令），只在写侧挡等于让它们永远留在池子里投毒。
    if (isInternalSessionId(entry.sessionId)) continue
    // 没有 turn 的条目（`turn/end` 缺轮次字段时写入的历史数据）无法证明已被
    // recap 覆盖，按「宁可多一条索引，不可漏」保留。
    if (Number.isInteger(entry.turn) && isCovered(entry.sessionId, entry.turn)) continue
    if (typeof entry.user !== 'string' || entry.user.length === 0) continue
    selected.push(entry)
  }
  selected.sort((a, b) => a.atMs - b.atMs)
  return selected
}

/** `HH:mm` 本地时间戳，按条目所属时区无关的纯时钟读取。 */
function clock(atMs) {
  const date = new Date(atMs)
  const pad = value => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 把一条条目渲染成块内的一段全文。 */
function renderEntry(entry) {
  const header = Number.isInteger(entry.turn) ? `${clock(entry.atMs)} · 第 ${entry.turn} 轮` : clock(entry.atMs)
  const lines = [`- ${header}`, `  主人：${entry.user}`]
  if (typeof entry.assistant === 'string' && entry.assistant.length > 0) lines.push(`  你：${entry.assistant}`)
  return lines.join('\n')
}

/**
 * 把一条条目渲染成一行索引。
 *
 * 不写「（记不清了）」：那是记忆卡 fuzzy 衰减的语义，表示真的忘了。这里的
 * 内容一直在账本里，只是没装进这次的预算；写「忘了」会诱导模型假装遗忘，
 * 而它其实查得到。
 */
function renderIndexLine(entry, indexChars) {
  const parts = [clock(entry.atMs), shortSessionId(entry.sessionId)]
  if (Number.isInteger(entry.turn)) parts.push(`第 ${entry.turn} 轮`)
  const excerpt = headByChars(entry.user, indexChars)
  const ellipsis = Array.from(entry.user).length > indexChars ? '…' : ''
  parts.push(`主人：${excerpt}${ellipsis}`)
  return `- ${parts.join(' · ')}`
}

/**
 * 渲染整个临时块：最近 `fullEntries` 条给全文，其余给一行索引。
 *
 * 为什么一开始就分两档，而不是「满了才压缩」：实测单条全文约 350 字，
 * 二十四小时十几轮，任何合理预算都装不下全部全文。索引区负责「全覆盖」，
 * 全文区负责「最近这几轮能直接读懂」。
 *
 * 预算分配从最新往回走：先装全文，装不下就降级成索引；剩下的位置全给索引。
 * 结尾的 `…（还有 N 轮）` 也吃预算。
 *
 * @param entries - {@link selectTempEntries} 的结果，正序（旧 → 新）。
 * @param config - `{ maxChars, fullEntries, indexChars }`。
 * @returns 块文本，或 ''（没有可用条目）。
 */
export function renderTempBlock(entries, config) {
  if (!Array.isArray(entries) || entries.length === 0) return ''
  const budget = config.maxChars
  const fullLimit = config.fullEntries
  const indexChars = config.indexChars

  // 最新的一批走全文；旧的一律走索引。都保持正序（旧 → 新）输出。
  const splitAt = Math.max(0, entries.length - fullLimit)
  const older = entries.slice(0, splitAt)
  const recent = entries.slice(splitAt)

  // 全文区从最新往回装，装不下就降级成索引（比整条丢掉更省心）。
  const fullBlocks = []
  let fullUsed = 0
  const demoted = []
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const piece = renderEntry(recent[index])
    if (fullUsed + piece.length + 2 > budget) {
      demoted.push(...recent.slice(0, index + 1))
      break
    }
    fullBlocks.push(piece)
    fullUsed += piece.length + 2
  }
  fullBlocks.reverse()

  const indexEntries = [...older, ...demoted.reverse()]
  const omittedCount = indexEntries.length

  const fullText = fullBlocks.join('\n\n')
  const header = TEMP_INTRO
  const indexHeader = TEMP_INDEX_INTRO
  // 预留「还有 N 轮」那一行（按最长的形态算：位数按实际遗漏数估算）。
  const footerFor = count => `…（还有 ${count} 轮）`
  const footerReserve = omittedCount > 0 ? footerFor(omittedCount).length + 1 : 0

  let used = header.length + (fullText.length > 0 ? fullText.length + 1 : 0)
  const lines = []
  let dropped = 0
  for (let index = indexEntries.length - 1; index >= 0; index -= 1) {
    const line = renderIndexLine(indexEntries[index], indexChars)
    // 第一次放索引行时要额外算上索引区抬头。
    const headerCost = lines.length === 0 ? indexHeader.length + 1 : 0
    if (used + headerCost + line.length + 1 + footerReserve > budget) {
      dropped = index + 1
      break
    }
    lines.push(line)
    used += headerCost + line.length + 1
  }
  lines.reverse()

  const parts = []
  if (fullText.length > 0) parts.push(header, fullText)
  if (lines.length > 0) {
    parts.push(indexHeader, lines.join('\n'))
  }
  if (dropped > 0) {
    parts.push(footerFor(dropped))
  }
  // 全文区一条都没有、索引区也没有：说明预算连一行索引都放不下。
  if (parts.length === 0) return ''
  const text = parts.join('\n')
  return text.length <= budget ? text : ''
}

const digest = text => createHash('sha256').update(text).digest('hex')

/**
 * 造一个「每会话冻结一次」的 context 文本 provider。
 *
 * 拿到内容之后该会话的文本就定死，前缀不再变化。**空文本不冻结**：否则一个
 * 「开的时候别的会话还没说话」的会话会被钉死在空上，之后别人再说什么它都看不见
 * ——这是 v1 的真实缺陷（2026-11-28 实测：20:56 装配得空、21:03 才有条目，
 * 于是永远看不到）。
 *
 * 代价是每个会话最多改写一次前缀（空 → 首次有内容），之后稳定。相比「什么都看不见」，
 * 一次缓存失效是可以接受的；而每轮重算会把前缀每次都打掉，那才是不能接受的。
 *
 * @param options.read - 现算文本：`(sessionId) => string`。
 * @param options.sessionIdOf - 从装配上下文取会话 id。
 * @param options.allow - 该装配方是否该拿到临时卡（子 agent 不该）。
 * @param options.warn - 读取失败时的告警出口。
 * @returns `{ text(agent), forget(sessionId), size }`。
 */
export function createTempProvider({ read, sessionIdOf, allow = () => true, warn = () => {} }) {
  const frozen = new Map()
  return {
    text(agent) {
      try {
        if (!allow(agent)) return ''
      } catch {
        return ''
      }
      let sessionId = ''
      try { sessionId = String(sessionIdOf(agent) ?? '').trim() } catch { sessionId = '' }
      if (sessionId.length === 0) return ''
      if (frozen.has(sessionId)) return frozen.get(sessionId)
      let text
      try {
        text = String(read(sessionId) ?? '')
      } catch (error) {
        // A broken ledger must not break assembly, and must not freeze '':
        // a transient read failure should be retried next turn.
        warn(`临时记忆卡注入读取失败：${error?.message ?? error}`)
        return ''
      }
      if (text.length === 0) return ''
      if (frozen.size >= FROZEN_LIMIT) frozen.delete(frozen.keys().next().value)
      frozen.set(sessionId, text)
      return text
    },
    /** Drop one session's frozen text (used by tests and disposal paths). */
    forget(sessionId) {
      frozen.delete(String(sessionId))
    },
    /** Number of frozen sessions, for diagnostics. */
    get size() {
      return frozen.size
    },
  }
}

/** A session is a subagent when it was created as one or delegates from a parent. */
export function isSubagentSession(session) {
  const header = session?.header
  if (header === undefined || header === null) return false
  if (header.origin === 'subagent') return true
  return Number(header.delegationDepth ?? 0) > 0
}

/**
 * 内部自动化会话的前缀。这些会话不是主人跟谁说的话，而是系统自己在干活：
 * `dream-` 是一次 AutoDream 精炼、`worker-` 是执行器、`orchestrator-` 是路由器。
 *
 * 为什么必须挡在临时记忆卡外面：Dream 会话的第一条用户消息，就是演化器写给
 * 执行模型的完整指令（"Use the diva-dream skill. Refine source evidence
 * request dream_…"）。它被当成「主人最近说的话」投递给所有新会话时，一来等于
 * 把做梦内容写进了别人的上下文，二来会挤掉真正的对话——而它本来就不需要
 * 被谁「看见」。执行器与路由器同理：那是系统的调度噪音，不是人的话。
 *
 * 判据用前缀而不是 `header.origin`：Dream 会话是**根**会话（origin 不是
 * subagent），靠 origin 挡不住它；前缀是这类会话唯一可靠的身份标记。
 */
const INTERNAL_SESSION_PREFIXES = ['dream-', 'worker-', 'orchestrator-']

/**
 * 这个会话是否是内部自动化会话（做梦 / 执行器 / 路由器）。
 * @param sessionId - 会话 id。
 * @returns 是则 true。
 */
export function isInternalSessionId(sessionId) {
  const raw = String(sessionId ?? '')
  return INTERNAL_SESSION_PREFIXES.some(prefix => raw.startsWith(prefix))
}

/** 会话 id，装配上下文里可能没有 agent（诊断装配）。 */
export function sessionIdOfAgent(agent) {
  return agent?.session?.id
}

/** Content fingerprint of a rendered block, for diagnostics. */
export function tempFingerprint(text) {
  return digest(String(text ?? ''))
}
