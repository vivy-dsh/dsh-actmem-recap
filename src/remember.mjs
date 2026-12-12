/**
 * 把一轮记忆卡写进 ActMem（卡 + 宫殿条目，同一个 IPC）。
 *
 * 为什么一次调用带两样东西：条目要先落归档账本、卡才能写；放在同一个请求里，
 * 记忆插件内部就能保证「先账本、后卡片」的顺序，不会出现卡指向一个不存在的编号。
 *
 * 为什么 scope 是 `local`：卡的可见性由卡自己的规则决定（记忆插件 `visibleFor`）。
 *   · `shared` / `bili` 会进 B站 上下文（公开回复），本机记录不该外发；
 *   · `qq` 只能在反查出 QQ conversation key 的会话里读到，而绝大多数会话反查不到；
 *   · `local` 是本机可见、绝不外发，正是这条记忆的身份。
 *
 * 为什么 `raw: true`：主人 2026-12-11 明确要求不做敏感处理——卡上的原话、命令、路径
 * 就是以后检索与溯源的字面依据，脱敏会把它们改掉。这条只作用于本机记录；B站 仍排除。
 *
 * @module dsh-actmem-recap/remember
 */

import { callComponent } from '../../_shared/ipc.mjs'

/** 卡摘要写进记忆插件后的硬上限（插件自己还会再截一次）。 */
export const CARD_TEXT_MAX_CHARS = 400

/** 标题上限：记忆插件保留 80 字。 */
const CARD_TITLE_MAX_CHARS = 80

/** `MM-DD HH:mm`，与卡头一致。 */
function stamp(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return '??-?? ??:??'
  const pad = n => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 卡记录标题：面板里按它排序、按它认。
 * @param options.at - 这一轮的时间。
 */
export function cardTitle({ at }) {
  return `记忆卡 · ${stamp(at)}`.slice(0, CARD_TITLE_MAX_CHARS)
}

/**
 * 写一轮卡。永不抛：写不进去由调用方记日志、下一轮补。
 *
 * @param options.home - DSH home（记忆组件 IPC 地址）。
 * @param options.card - `{ room, gist, topic }`。
 * @param options.entry - `{ id, text }` 宫殿条目。
 * @param options.at - 这一轮的时间。
 * @param options.turn - 轮次。
 * @param options.sessionId - 完整会话 id。
 * @param options.config - `{ scope, gistMaxChars, importance, tags, timeoutMs }`。
 * @returns `{ stored, duplicate, reason }`。
 */
export async function rememberCard({ home, card, entry, at, turn, sessionId, config }) {
  const text = String(card?.gist ?? '').trim()
  if (text.length === 0) return { stored: false, duplicate: false, reason: 'empty gist' }
  const entryId = String(entry?.id ?? '').trim()
  if (entryId.length === 0) return { stored: false, duplicate: false, reason: 'missing entry id' }
  try {
    await callComponent({
      home,
      name: 'memory',
      path: '/actmem/add',
      body: {
        scope: config.scope,
        raw: true,
        text: text.slice(0, Math.min(config.gistMaxChars, CARD_TEXT_MAX_CHARS)),
        title: cardTitle({ at }),
        importance: config.importance,
        tags: config.tags,
        room: String(card?.room ?? '').trim() || '其他',
        entryId,
        // 同一轮重试时按 sourceId 去重，不会在卡上堆两条一样的。
        sourceId: `card:${entryId}`,
        sensitive: false,
        ...(typeof sessionId === 'string' && sessionId.length > 0 ? { sessionId } : {}),
        entry: {
          id: entryId,
          text: String(entry?.text ?? ''),
          topic: String(card?.topic ?? ''),
          ...(Number.isInteger(turn) ? { turn } : {}),
        },
      },
      timeoutMs: config.timeoutMs,
    })
    return { stored: true, duplicate: false, reason: '' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/duplicat|empty|重复|为空/i.test(message)) return { stored: false, duplicate: true, reason: 'already in the card' }
    return { stored: false, duplicate: false, reason: message }
  }
}
