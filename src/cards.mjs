/**
 * 卡片读模型 —— 给「聊天窗口末尾那张可视化记忆卡」读的。
 *
 * 为什么另存一份、而不是让界面去查记忆卡或宫殿：卡的定义就是「摘要 + 指针」，六栏全文在
 * 宫殿条目里；界面要展示的是**这一轮生成了什么**，包括六栏与工具行。让浏览器依次去翻
 * 记忆卡文件、再跨插件查宫殿，既慢又多一层耦合。这里记的是同一次模型调用的产物，
 * 只读、只给本机面板看。
 *
 * 文件：`$DSH_HOME/actmem-recap/cards.jsonl`，一行一张，按时间追加。读取只读文件尾部
 * （默认 64 KB），所以文件变大也不会拖慢界面和每轮问答。
 *
 * @module dsh-actmem-recap/cards
 */

import { appendFileSync, existsSync, mkdirSync, openSync, closeSync, readSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 文件名，与 `recaps.jsonl` 同目录。 */
export const CARDS_FILE_NAME = 'cards.jsonl'

/** 读取时只取文件尾部多少字节。一轮卡约 2 KB，64 KB 够看最近三十来张。 */
export const TAIL_BYTES = 64 * 1024

/** 文件涨到这么大就压实成最近 2000 行。 */
const COMPACT_BYTES = 8 * 1024 * 1024
const COMPACT_KEEP = 2000

/** 文件末尾是不是换行：撕裂的末行会把下一条追加粘成一行，两条都丢。只读最后一个字节。 */
function endsWithNewline(file) {
  const size = statSync(file).size
  if (size === 0) return true
  const fd = openSync(file, 'r')
  try {
    const last = Buffer.allocUnsafe(1)
    readSync(fd, last, 0, 1, size - 1)
    return last[0] === 0x0a
  } finally {
    closeSync(fd)
  }
}

/**
 * 追加一张卡的读模型。
 *
 * 同一 `entryId` 只写一次：重试与「卡已存在但读模型没写成」的补写都会走这里，
 * 靠尾部扫描去重，不依赖调用方判断。
 *
 * @param stateDir - `$DSH_HOME/actmem-recap`。
 * @param record - `{ at, atMs, sessionId, turn, entryId, room, topic, gist, points, tools, truncated }`。
 * @returns 是否写入。
 */
export function appendCardRecord(stateDir, record) {
  const entryId = String(record?.entryId ?? '').trim()
  const gist = String(record?.gist ?? '').trim()
  if (entryId.length === 0 || gist.length === 0) return false
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const file = join(stateDir, CARDS_FILE_NAME)
  const exists = existsSync(file)
  if (exists && readCardRecords(stateDir, { limit: 40 }).some(item => item.entryId === entryId)) return false
  try {
    if (exists && statSync(file).size > COMPACT_BYTES) compact(file)
  } catch { /* 压实失败不影响写入 */ }
  if (exists) {
    try { if (!endsWithNewline(file)) appendFileSync(file, '\n', 'utf8') } catch { /* 读不了就按正常追加 */ }
  }
  appendFileSync(file, `${JSON.stringify({
    at: record.at,
    atMs: Number.isFinite(record.atMs) ? record.atMs : Date.now(),
    sessionId: String(record.sessionId ?? ''),
    turn: Number.isInteger(record.turn) ? record.turn : null,
    entryId,
    room: String(record.room ?? '').trim() || '其他',
    topic: String(record.topic ?? '').trim(),
    gist,
    points: record.points ?? {},
    tools: Array.isArray(record.tools) ? record.tools : [],
    truncated: record.truncated === true,
  })}\n`, 'utf8')
  return true
}

/**
 * 追加一条「这一轮没有成卡」的记录。
 *
 * 两种来源：
 *   · `skip`：判定器说这一轮不值得单独成卡——界面静默；
 *   · `failed`：判定成卡了，但写卡没成功——界面显示终态，不再白等 45 秒的「写入中」。
 *
 * 记录不是卡：没有编号、没有六栏、不进记忆。同一 `(session, turn)` 只写一次，
 * 与卡的编号去重同一个口径。
 *
 * @param stateDir - `$DSH_HOME/actmem-recap`。
 * @param record - `{ at, atMs, sessionId, turn, why, status }`。
 * @param kind - `'skip'`（判定跳过）或 `'failed'`（写卡失败）。
 * @returns 是否写入。
 */
function appendGapRecord(stateDir, record, kind) {
  const sessionId = String(record?.sessionId ?? '')
  const turn = Number.isInteger(record?.turn) ? record.turn : null
  if (sessionId.length === 0 || turn === null) return false
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const file = join(stateDir, CARDS_FILE_NAME)
  const exists = existsSync(file)
  if (exists && readCardRecords(stateDir, { limit: 40 }).some(item => item.sessionId === sessionId && item.turn === turn)) return false
  try {
    if (exists && statSync(file).size > COMPACT_BYTES) compact(file)
  } catch { /* 压实失败不影响写入 */ }
  if (exists) {
    try { if (!endsWithNewline(file)) appendFileSync(file, '\n', 'utf8') } catch { /* 读不了就按正常追加 */ }
  }
  appendFileSync(file, `${JSON.stringify({
    at: record.at,
    atMs: Number.isFinite(record.atMs) ? record.atMs : Date.now(),
    sessionId,
    turn,
    entryId: '',
    ...(kind === 'failed' ? { failed: true } : { skipped: true }),
    why: String(record.why ?? '').slice(0, 120),
    ...(typeof record.status === 'string' && record.status.length > 0 ? { status: record.status } : {}),
  })}\n`, 'utf8')
  return true
}

/** 判定 `skip`：这一轮不单独成卡，界面静默。 */
export function appendSkipRecord(stateDir, record) {
  return appendGapRecord(stateDir, record, 'skip')
}

/** 判定成卡但写卡失败：界面显示终态；覆盖游标没前移，下一轮会补。 */
export function appendFailedRecord(stateDir, record) {
  return appendGapRecord(stateDir, record, 'failed')
}

/** 读文件尾部。 */
function readTail(file, maxBytes = TAIL_BYTES) {
  const size = statSync(file).size
  const start = Math.max(0, size - maxBytes)
  const length = size - start
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(length)
    let read = 0
    while (read < length) {
      const bytes = readSync(fd, buffer, read, length - read, start + read)
      if (bytes <= 0) break
      read += bytes
    }
    const text = buffer.subarray(0, read).toString('utf8')
    // 从中间开始读时，第一行大概率是半截：丢掉它。
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text
  } finally {
    closeSync(fd)
  }
}

/**
 * 读最近的卡（新 → 旧）。
 *
 * @param stateDir - `$DSH_HOME/actmem-recap`。
 * @param options.limit - 最多几条。
 * @param options.sessionId - 只看一个会话。
 * @returns 记录数组；文件不存在时是空数组。
 */
export function readCardRecords(stateDir, { limit = 20, sessionId = '' } = {}) {
  const file = join(stateDir, CARDS_FILE_NAME)
  if (!existsSync(file)) return []
  let text = ''
  try { text = readTail(file) } catch { return [] }
  const records = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const record = JSON.parse(trimmed)
      if (sessionId.length > 0 && record.sessionId !== sessionId) continue
      // 墓碑（skip 轮）与失败标记没有编号，但要让界面知道这一轮「没有卡」，不能当坏行丢掉。
      if (record?.skipped === true || record?.failed === true) {
        if (!Number.isInteger(record.turn)) continue
        records.push(record)
        continue
      }
      if (typeof record?.entryId !== 'string' || record.entryId.length === 0) continue
      records.push(record)
    } catch {
      // 撕裂的末行不算数。
    }
  }
  records.sort((a, b) => (Number(b.atMs) || 0) - (Number(a.atMs) || 0))
  return records.slice(0, Math.max(1, limit))
}

/**
 * 找**这一轮**的卡（精确匹配轮次）。
 *
 * 不做「就近顶替」：聊天窗口里每个已完成的轮次都会挂一个卡位，旧轮次不该显示新卡，
 * 新轮次也不该显示旧卡。要判断「这一轮的卡还在写」，看 {@link latestCardRecord}。
 *
 * @param records - {@link readCardRecords} 的结果（新 → 旧）。
 * @param query - `{ turn }`。
 * @returns 记录，或 null。
 */
export function findCardRecord(records, { turn } = {}) {
  if (!Array.isArray(records) || records.length === 0) return null
  if (!Number.isInteger(turn)) return records[0] ?? null
  return records.find(record => record.turn === turn) ?? null
}

/**
 * 这个会话最新的一张卡。
 * @param records - {@link readCardRecords} 的结果（新 → 旧）。
 */
export function latestCardRecord(records) {
  return Array.isArray(records) && records.length > 0 ? records[0] : null
}

/** 把文件压成最近 `COMPACT_KEEP` 行。 */
function compact(file) {
  const lines = readTail(file, Number.MAX_SAFE_INTEGER).split('\n').filter(line => line.trim().length > 0)
  const kept = lines.slice(-COMPACT_KEEP)
  writeFileSync(file, `${kept.join('\n')}\n`, 'utf8')
}
