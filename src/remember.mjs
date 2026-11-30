/**
 * Card placement for dsh-actmem-recap: write a generated recap into the
 * decaying ActMem memory card (`dsh-local-memory`) over component IPC.
 *
 * Why `scope: 'local'` is the correct scope — the card's own visibility rule
 * decides where a record may travel (`card-engine.mjs`, `visibleFor`):
 *
 *   scope 'shared' or 'bili'  → lands in the B站 module, which the Bilibili
 *                               context renders (limit 8): it would cross into
 *                               public replies.
 *   scope 'qq'                → 关闭会话（`group:`/`private:`）才能看见；而
 *                               `cardPromptConversationKey` 只能在
 *                               `sessions.json` 里反查到会话时才给出 key，
 *                               于是绝大多数会话根本读不到这张卡。
 *   scope 'local'             → 本机可见、绝不外发：B站上下文显式排除它，
 *                               且不绑定任何 QQ 会话，所以任何本机会话都读得到。
 *
 * A recap is a working note about 大湿's own conversation: it belongs on this
 * machine, visible to every local conversation, and it has no business in a
 * public reply context. `local` states exactly that; anything that would cross
 * is refused here rather than silently exported.
 *
 * @module dsh-actmem-recap/remember
 */

import { callComponent } from '../../_shared/ipc.mjs'

/** `redactForMemory` default cap applied by the memory plugin's `add` action. */
export const CARD_TEXT_MAX_CHARS = 600

/** Largest title the memory plugin keeps after its own truncation. */
const CARD_TITLE_MAX_CHARS = 80

/**
 * Compose the card body, protecting the actionable tail from truncation.
 * @param recap - `{ summary, nextAction }`.
 * @param maxChars - hard cap the memory plugin will also apply.
 * @returns text no longer than `maxChars`.
 */
export function composeCardText(recap, maxChars = CARD_TEXT_MAX_CHARS) {
  const next = typeof recap.nextAction === 'string' && recap.nextAction.length > 0
    ? `\n下一步：${recap.nextAction}`
    : ''
  const room = Math.max(0, maxChars - next.length)
  const summary = typeof recap.summary === 'string' ? recap.summary : ''
  const head = summary.length > room ? `${summary.slice(0, Math.max(0, room - 1))}…` : summary
  return `${head}${next}`.slice(0, maxChars)
}

/**
 * Build the card title, which carries the provenance the body does not.
 * @param options - `{ at, turn }`.
 * @returns a title within the card's own title budget.
 */
export function cardTitle({ at, turn }) {
  const stamp = formatStamp(new Date(at))
  const parts = ['归队简报', stamp]
  if (Number.isInteger(turn)) parts.push(`第 ${turn} 轮`)
  return parts.join(' · ').slice(0, CARD_TITLE_MAX_CHARS)
}

/**
 * Store one recap in the memory card.
 *
 * Never throws: a recap is useful even when the card is unavailable, so every
 * failure is reported as data for the caller to surface and record.
 *
 * @param options - `{ home, recap, at, turn, sessionId, config }`.
 * @returns `{ stored, duplicate, reason }`.
 */
export async function rememberRecap({ home, recap, at, turn, sessionId, config }) {
  const text = composeCardText(recap, config.maxChars)
  if (text.length === 0) return { stored: false, duplicate: false, reason: 'empty recap text' }
  try {
    await callComponent({
      home,
      name: 'memory',
      path: '/actmem/add',
      body: {
        scope: config.scope,
        text,
        title: cardTitle({ at, turn }),
        // 溯源锚点。为什么是 `session:` 前缀而不是裸 uuid、更不是 `conversationKey`：
        //   · 卡上已有 `manual:<hash>` 与一个裸 uuid（pet 路径），带前缀才能一眼区分
        //     「这是会话引用」还是「这是内容哈希」；
        //   · `conversationKey` 有 `group:\d+` / `private:\d+` 的分区语义，
        //     DSH 的 `session-<uuid>` 落在那套规则之外，写进去会破坏可见性判断。
        ...(typeof sessionId === 'string' && sessionId.length > 0 ? { sessionId } : {}),
        importance: config.importance,
        tags: config.tags,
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

/**
 * 把一次简报里的 facts 逐条写进记忆卡。
 *
 * 为什么一条一个记录、而不是塞进摘要里：卡片是按记录渲染与排序的
 * （`sectionize` → `recent` / `anchors`），一条摘要里的多件事无法分别排序、
 * 分别遗忘、分别常驻。分开写之后，每条都带自己的 `importance` 与溯源锚点。
 *
 * 为什么每条都带 `sessionId`：溯源是硬要求（DV-MEM-003）——任何一条事实
 * 都应该能顺 `provenance.externalId` → `ctx.sessionQuery.readSession()` 追回原话。
 *
 * Never throws：一条写不进去不该让整次简报失败，失败按条累计在 `failed` 里。
 *
 * @param options - `{ home, facts, at, sessionId, config }`。
 * @returns `{ stored, failed, skipped }`。
 */
export async function rememberFacts({ home, facts, at, sessionId, config }) {
  const result = { stored: 0, failed: [], skipped: 0 }
  if (!Array.isArray(facts) || facts.length === 0) return result
  const limit = Number.isInteger(config.maxFacts) && config.maxFacts > 0 ? config.maxFacts : 5
  for (const fact of facts.slice(0, limit)) {
    const text = typeof fact?.text === 'string' ? fact.text.trim() : ''
    if (text.length === 0) { result.skipped += 1; continue }
    const importance = Number.isFinite(Number(fact?.importance))
      ? Math.round(Number(fact.importance))
      : (Number.isFinite(Number(config.factImportance)) ? Number(config.factImportance) : 60)
    try {
      await callComponent({
        home,
        name: 'memory',
        path: '/actmem/add',
        body: {
          scope: config.scope,
          text: text.slice(0, CARD_TEXT_MAX_CHARS),
          title: factTitle({ at, turn: fact?.sourceTurn }),
          importance,
          tags: ['fact', 'recap'],
          ...(typeof sessionId === 'string' && sessionId.length > 0 ? { sessionId } : {}),
        },
        timeoutMs: config.timeoutMs,
      })
      result.stored += 1
    } catch (error) {
      // 重复写入是正常情况（同一轮多次触发），不算失败。
      const message = error instanceof Error ? error.message : String(error)
      if (/duplicat|empty|重复|为空/i.test(message)) { result.skipped += 1; continue }
      result.failed.push(message)
    }
  }
  return result
}

/**
 * 事实条目的标题：带上轮次，人能看出它来自哪一段对话。
 * @param options - `{ at, turn }`。
 * @returns a title within the card's own title budget.
 */
export function factTitle({ at, turn }) {
  const stamp = formatStamp(new Date(at))
  const parts = ['记忆', stamp]
  if (Number.isInteger(turn)) parts.push(`第 ${turn} 轮`)
  return parts.join(' · ').slice(0, 80)
}

/** Local `YYYY-MM-DD HH:mm` stamp, matching the command surface. */
function formatStamp(date) {
  if (Number.isNaN(date.getTime())) return String(date)
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}
