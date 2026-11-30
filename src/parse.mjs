/**
 * Strict recap-output parsing for dsh-actmem-recap.
 *
 * Follows Codex's contract (`GeneratedRecap`, `deny_unknown_fields`, 700/200
 * character caps) with one deliberate deviation: overlong text is truncated and
 * flagged instead of failing the run, because a recap that already answered
 * correctly should not be thrown away over a few words.
 *
 * @module dsh-actmem-recap/parse
 */

/** Raised when the model's answer does not match the recap contract. */
export class RecapParseError extends Error {
  constructor(message) {
    super(message)
    this.name = 'RecapParseError'
  }
}

const ALLOWED_KEYS = new Set(['summary', 'next_action', 'facts'])
const FENCE = /^```[a-zA-Z0-9]*\s*\n?|\n?```$/g

/** 一次简报最多收几条事实；超过就截断（模型很容易把什么都当事实）。 */
export const DEFAULT_MAX_FACTS = 5

/** 单条事实的字数上限。够写「他要求重启由他手动执行」，不够写一段总结。 */
export const FACT_MAX_CHARS = 200

/** 事实的缺省重要度：比简报的 45 高，但仍会被 60 天遗忘规则收走。 */
export const FACT_DEFAULT_IMPORTANCE = 60

/**
 * 归一化一条 fact。**没有可追溯的轮次就直接丢弃**——这是防编造的主闸门：
 * 模型给不出「这条来自第几轮用户原话」，就说明它多半是推测出来的。
 *
 * @param raw - 模型给出的单条 fact。
 * @param maxChars - 正文上限。
 * @returns `{ text, importance, sourceTurn }`，或 undefined（该条被丢弃）。
 */
export function normalizeFact(raw, maxChars = FACT_MAX_CHARS) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const text = typeof raw.text === 'string' ? raw.text.trim() : ''
  if (text.length === 0) return undefined
  // source_turn 是必填的溯源锚：给不出就丢，宁可少记不可乱记。
  const turn = Number(raw.source_turn)
  if (!Number.isInteger(turn) || turn < 1) return undefined
  const rawImportance = Number(raw.importance)
  const importance = Number.isFinite(rawImportance)
    ? Math.min(100, Math.max(1, Math.round(rawImportance)))
    : FACT_DEFAULT_IMPORTANCE
  return {
    text: text.length > maxChars ? text.slice(0, maxChars) : text,
    importance,
    sourceTurn: turn,
  }
}

/**
 * Parse one model answer into the recap contract.
 * @param raw - the model's raw text output.
 * @param options - `summaryMaxChars` (700), `nextActionMaxChars` (200), `maxFacts`, `factMaxChars`.
 * @returns `{ summary, nextAction, facts, truncated }`.
 * @throws {RecapParseError} when the answer is not one JSON object with a usable summary.
 */
export function parseRecap(raw, {
  summaryMaxChars = 700, nextActionMaxChars = 200,
  maxFacts = DEFAULT_MAX_FACTS, factMaxChars = FACT_MAX_CHARS,
} = {}) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text.length === 0) throw new RecapParseError('the model returned no text')
  const unfenced = stripFence(text)
  const start = unfenced.indexOf('{')
  const end = unfenced.lastIndexOf('}')
  if (start < 0 || end <= start) throw new RecapParseError('no JSON object in the model output')
  let parsed
  try {
    parsed = JSON.parse(unfenced.slice(start, end + 1))
  } catch (error) {
    throw new RecapParseError(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RecapParseError('the recap must be a JSON object')
  }
  const unknown = Object.keys(parsed).filter(key => !ALLOWED_KEYS.has(key))
  if (unknown.length > 0) throw new RecapParseError(`unknown recap fields: ${unknown.join(', ')}`)

  if (typeof parsed.summary !== 'string') throw new RecapParseError('summary must be a string')
  let truncated = false
  let summary = parsed.summary.trim()
  if (summary.length === 0) throw new RecapParseError('summary must not be empty')
  if (summary.length > summaryMaxChars) {
    summary = summary.slice(0, summaryMaxChars)
    truncated = true
  }

  const rawNext = parsed.next_action
  if (rawNext !== undefined && rawNext !== null && typeof rawNext !== 'string') {
    throw new RecapParseError('next_action must be a string or null')
  }
  let nextAction = typeof rawNext === 'string' ? rawNext.trim() : null
  if (nextAction !== null && nextAction.length === 0) nextAction = null
  if (nextAction !== null && nextAction.length > nextActionMaxChars) {
    nextAction = nextAction.slice(0, nextActionMaxChars)
    truncated = true
  }
  // facts 全程宽容：坏一条丢一条，绝不因为它让整份简报失败。
  // 一份丢了 facts 的简报仍然有用；一份因为 facts 格式错误整份作废的简报，
  // 等于这一轮的对话没人接手。
  const rawFacts = Array.isArray(parsed.facts) ? parsed.facts : []
  const facts = []
  for (const item of rawFacts) {
    if (facts.length >= maxFacts) break
    const fact = normalizeFact(item, factMaxChars)
    if (fact === undefined) continue
    if (fact.text.length === factMaxChars && typeof item.text === 'string' && item.text.trim().length > factMaxChars) {
      truncated = true
    }
    facts.push(fact)
  }

  return { summary, nextAction, facts, truncated }
}

/** Remove one surrounding Markdown code fence, if present. */
function stripFence(text) {
  return text.startsWith('```') ? text.replace(FENCE, '').trim() : text
}

/**
 * Render a stored recap for a human-facing surface.
 * @param recap - a record produced by the plugin, or `{ summary, nextAction }`.
 * @returns the recap text without any JSON framing.
 */
export function renderRecap(recap) {
  const lines = [recap.summary]
  if (typeof recap.nextAction === 'string' && recap.nextAction.length > 0) {
    lines.push('', `下一步：${recap.nextAction}`)
  }
  return lines.join('\n')
}
