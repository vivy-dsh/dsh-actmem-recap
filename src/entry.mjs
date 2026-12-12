/**
 * 宫殿条目的成形：编号与正文。
 *
 * 编号是卡和宫殿之间唯一的指针：卡上写 `#e4k2p`，`memory_browse action:"entry" id:"e4k2p"`
 * 就能按主键取回全文——不经过任何相似度计算，所以永远搜不错。
 *
 * 编号必须**只由（会话 id, 轮次）决定**：重试、重启、补写都会算出同一个编号，
 * 归档端按 `archive_id` 幂等，不会因为重试多出一条。
 *
 * 正文按「字面优先」排：原话、路径、报错、命令原样留在正文里，检索才有东西可匹配。
 *
 * @module dsh-actmem-recap/entry
 */

import { createHash } from 'node:crypto'
import { POINT_FIELDS, POINT_LABELS } from './parse.mjs'

/** 编号字母表：去掉容易看错的 i / l / o / u。 */
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'

/** 编号长度。6 位 base32 ≈ 30 亿种组合，够用且能整段念出来。 */
export const ENTRY_ID_LENGTH = 6

/**
 * 造一个稳定编号。
 * @param sessionId - 完整会话 id。
 * @param turn - 这一轮的轮次。
 * @returns 6 位小写编号，如 `e4k2p`。
 */
export function mintEntryId(sessionId, turn) {
  const digest = createHash('sha256').update(`${String(sessionId ?? '')}|${String(turn ?? '')}`).digest()
  let id = ''
  for (let index = 0; index < ENTRY_ID_LENGTH; index += 1) id += ALPHABET[digest[index] % ALPHABET.length]
  return id
}

/** `MM-DD HH:mm`，本地时钟。 */
function stamp(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return '??-?? ??:??'
  const pad = n => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 渲染条目正文。
 *
 * @param options.room - 房间名（已洗净）。
 * @param options.points - 六栏（{@link module:dsh-actmem-recap/parse.normalizePoints}）。
 * @param options.tools - 工具行。
 * @param options.at - 这一轮的时间。
 * @param options.turn - 轮次。
 * @param options.sessionId - 完整会话 id，用来反查原始问答。
 * @returns 多行正文。
 */
export function renderEntryBody({ room, points, tools, at, turn, sessionId }) {
  const rest = [
    stamp(at),
    Number.isInteger(turn) ? `第 ${turn} 轮` : '',
    String(sessionId ?? '').trim(),
  ].filter(part => part.length > 0)
  const lines = [[`[${String(room ?? '').trim() || '其他'}]`, rest.join(' · ')].filter(Boolean).join(' ')]
  for (const field of POINT_FIELDS) {
    const value = String(points?.[field] ?? '').trim()
    if (value.length === 0) continue
    lines.push(`${POINT_LABELS[field]}：${value}`)
  }
  const toolLines = Array.isArray(tools) ? tools.map(line => String(line ?? '').trim()).filter(Boolean) : []
  if (toolLines.length > 0) lines.push('工具：', ...toolLines.map(line => `- ${line}`))
  return lines.join('\n')
}
