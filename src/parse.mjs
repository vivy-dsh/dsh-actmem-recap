/**
 * 记忆卡输出的解析。
 *
 * 契约是「一个 JSON 对象、两层内容」：`gist`（进卡，≤120 字）+ `points`（进宫殿，六栏）。
 * 解析全程宽容——坏一栏丢一栏，但**没有 gist 就整条作废**：卡就是靠 gist 才成立，
 * 一条没有摘要的卡等于没写。
 *
 * 超长按优先级裁：`who`（原话）> `saw`（证据）> `did` > `fact` > `said` > `meaning`。
 * 裁掉的是解释，先保住原话和字面证据——那是以后检索和溯源要用的。
 *
 * @module dsh-actmem-recap/parse
 */

import { normalizeRoomName } from './rooms.mjs'

/** 输出不合契约。 */
export class CardParseError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CardParseError'
  }
}

/** 六栏的字段名。 */
export const POINT_FIELDS = Object.freeze(['who', 'did', 'said', 'saw', 'fact', 'meaning'])

/** 每栏的字数上限。 */
export const POINT_CAPS = Object.freeze({ who: 1200, did: 600, said: 400, saw: 700, fact: 400, meaning: 300 })

/** 六栏合计上限；超出按 {@link SHED_ORDER} 从尾巴裁。 */
export const POINT_TOTAL_MAX = 4000

/** 摘要上限。卡要短，上下文才有位置。 */
export const GIST_MAX_CHARS = 120

/** 材料类型上限。 */
export const TOPIC_MAX_CHARS = 24

/** 一次最多收几条工具行。 */
export const TOOLS_MAX = 8

/** 单条工具行的上限。 */
export const TOOL_LINE_MAX_CHARS = 120

/** 超预算时的裁剪顺序：先砍解释，后砍证据。 */
const SHED_ORDER = Object.freeze(['meaning', 'said', 'fact', 'did', 'saw'])

const FENCE = /^```[a-zA-Z0-9]*\s*\n?|\n?```$/g

/** 压掉换行与多余空白，保留原词。 */
function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * 归一化 `points`：兼容对象与 `[{kind,text}]` 数组两种写法。
 * @returns `{ who, did, said, saw, fact, meaning }`，缺的栏是 ''。
 */
export function normalizePoints(raw) {
  const points = Object.fromEntries(POINT_FIELDS.map(field => [field, '']))
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item === null || typeof item !== 'object') continue
      const key = String(item.kind ?? item.field ?? '').trim()
      if (!POINT_FIELDS.includes(key)) continue
      if (typeof item.text === 'string') points[key] = item.text.trim()
    }
  } else if (raw !== null && typeof raw === 'object') {
    for (const field of POINT_FIELDS) {
      if (typeof raw[field] === 'string') points[field] = raw[field].trim()
    }
  }
  let truncated = false
  for (const field of POINT_FIELDS) {
    if (points[field].length > POINT_CAPS[field]) {
      points[field] = `${points[field].slice(0, POINT_CAPS[field] - 1)}…`
      truncated = true
    }
  }
  return { points, truncated }
}

/**
 * 六栏合计超预算时，按优先级从尾巴裁。
 * @returns 是否裁过。
 */
function fitPoints(points) {
  let total = POINT_FIELDS.reduce((sum, field) => sum + points[field].length, 0)
  if (total <= POINT_TOTAL_MAX) return false
  let trimmed = false
  for (const field of SHED_ORDER) {
    if (total <= POINT_TOTAL_MAX) break
    const value = points[field]
    if (value.length === 0) continue
    const overflow = total - POINT_TOTAL_MAX
    const keep = Math.max(0, value.length - overflow)
    points[field] = keep > 0 ? `${value.slice(0, Math.max(0, keep - 1))}…` : ''
    total -= value.length - points[field].length
    trimmed = true
  }
  return trimmed
}

/** 工具行归一：去列表符、压空白、限长、限量。 */
function normalizeTools(raw) {
  const items = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split('\n') : [])
  const tools = []
  let truncated = false
  for (const item of items) {
    const line = oneLine(item).replace(/^[-*]\s*/, '')
    if (line.length === 0) continue
    if (tools.length >= TOOLS_MAX) { truncated = true; break }
    if (line.length > TOOL_LINE_MAX_CHARS) {
      tools.push(`${line.slice(0, TOOL_LINE_MAX_CHARS - 1)}…`)
      truncated = true
    } else {
      tools.push(line)
    }
  }
  return { tools, truncated }
}

/**
 * 解析一次模型输出。
 *
 * @param raw - 模型原始文本。
 * @param options.gistMaxChars - 摘要上限（默认 120）。
 * @param options.topicMaxChars - 类型上限（默认 24）。
 * @returns `{ room, gist, topic, points, tools, truncated }`；`room` 可能为 ''（调用方回落「其他」）。
 * @throws {CardParseError} 没有可用的 gist。
 */
export function parseCard(raw, { gistMaxChars = GIST_MAX_CHARS, topicMaxChars = TOPIC_MAX_CHARS } = {}) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text.length === 0) throw new CardParseError('the model returned no text')
  const unfenced = text.startsWith('```') ? text.replace(FENCE, '').trim() : text
  const start = unfenced.indexOf('{')
  const end = unfenced.lastIndexOf('}')
  if (start < 0 || end <= start) throw new CardParseError('no JSON object in the model output')
  let parsed
  try {
    parsed = JSON.parse(unfenced.slice(start, end + 1))
  } catch (error) {
    throw new CardParseError(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CardParseError('the card must be a JSON object')
  }
  let truncated = false
  let gist = oneLine(parsed.gist)
  if (gist.length === 0) throw new CardParseError('gist must not be empty')
  if (gist.length > gistMaxChars) {
    // 摘要有硬上限是常态（模型总会写长一点），不算「契约被截断」：那个标记只留给
    // 六栏总量或工具行被削，否则它永远是 true，诊断时没有信息量。
    gist = `${gist.slice(0, gistMaxChars - 1)}…`
  }
  const room = normalizeRoomName(parsed.room)
  let topic = oneLine(parsed.topic).slice(0, topicMaxChars)
  if (topic.length === 0) topic = '日常'
  const normalized = normalizePoints(parsed.points)
  const points = normalized.points
  if (normalized.truncated || fitPoints(points)) truncated = true
  const normalizedTools = normalizeTools(parsed.tools)
  if (normalizedTools.truncated) truncated = true
  return { room, gist, topic, points, tools: normalizedTools.tools, truncated }
}

/** 六栏的渲染标签。卡与条目共用同一套词，模型才认得出。 */
export const POINT_LABELS = Object.freeze({
  who: '他说',
  did: '我做',
  said: '我说',
  saw: '我见',
  fact: '事实',
  meaning: '意义',
})
