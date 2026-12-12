/**
 * 房间表 —— 模型每轮给一个房间名，这里记住已有的，让它优先复用。
 *
 * 房间是宫殿的 `project` 维度：`[记忆卡]`、`[皮肤]`、`[日常面板]`。它不是项目名，而是
 * 「这件事属于哪一摊」的名词短语（2–6 字）。表由写卡的一方独占：记忆卡只从这里读、只往
 * 这里写，不存在第二个写者。
 *
 * 为什么要有表、而不是让模型自由发挥：同一件事换个说法就会裂成两个房间，宫殿目录会
 * 越切越碎。表把「同义合并」变成一次比较，而不是指望模型每轮都记得上次用过什么词。
 *
 * 上限 60：超过就挤掉最久没活动的房间（只是从提示里消失，历史记录不动）。
 *
 * @module dsh-actmem-recap/rooms
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

/** 房间表文件名，与 `recaps.jsonl` 同目录。 */
export const ROOMS_FILE_NAME = 'rooms.json'

/** 表容量上限。 */
export const ROOM_LIMIT = 60

/** 提示里最多给多少个房间。 */
export const ROOM_PROMPT_LIMIT = 40

/** 超过这么多天没活动的房间不进提示（记录保留）。 */
export const ROOM_IDLE_DAYS = 30

/**
 * 洗一个房间名：去掉括号、引号、空白与标点，压到 2–6 个字。
 *
 * 保留中文、字母、数字——房间名本来就可以是「记忆卡」或「Live2D」。
 * 洗不出 2 个字就返回 ''，由调用方回落到「其他」。
 *
 * @param value - 模型给的房间名。
 * @returns 干净的房间名，或 ''。
 */
export function normalizeRoomName(value) {
  const raw = String(value ?? '')
    .replace(/[[\]【】「」『』"'`#]/g, '')
    .replace(/\s+/g, '')
    .replace(/[，。、；：？！,.;:?!/\\|<>()（）]/g, '')
    .trim()
  if (raw.length < 2) return ''
  // 按码点切，避免把 emoji / 代理对劈成半个字。
  const characters = Array.from(raw)
  const name = (characters.length > 6 ? characters.slice(0, 6) : characters).join('')
  return name.length >= 2 ? name : ''
}

/** 一个空表。 */
export function emptyRoomTable() {
  return { version: 1, rooms: [] }
}

/**
 * 读房间表。文件坏了就当空表（不阻塞写卡），并把坏文件改名留证。
 *
 * @param stateDir - `$DSH_HOME/actmem-recap`。
 * @returns `{ version, rooms: [{ name, count, firstAt, lastAt }] }`。
 */
export function loadRoomTable(stateDir) {
  const file = join(stateDir, ROOMS_FILE_NAME)
  if (!existsSync(file)) return emptyRoomTable()
  let data
  try {
    data = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    try { renameSync(file, `${file}.broken-${Date.now()}`) } catch { /* 留证失败不影响写卡 */ }
    return emptyRoomTable()
  }
  const rooms = []
  for (const item of Array.isArray(data?.rooms) ? data.rooms : []) {
    const name = normalizeRoomName(item?.name)
    if (!name || rooms.some(room => room.name === name)) continue
    rooms.push({
      name,
      count: Number.isInteger(item?.count) && item.count > 0 ? item.count : 0,
      firstAt: typeof item?.firstAt === 'string' ? item.firstAt : '',
      lastAt: typeof item?.lastAt === 'string' ? item.lastAt : '',
    })
  }
  return { version: 1, rooms }
}

/**
 * 原子写房间表。
 * @param stateDir - `$DSH_HOME/actmem-recap`。
 * @param table - {@link loadRoomTable} 的形状。
 */
export function saveRoomTable(stateDir, table) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const file = join(stateDir, ROOMS_FILE_NAME)
  const temp = `${file}.${randomUUID()}.tmp`
  writeFileSync(temp, `${JSON.stringify({ version: 1, rooms: table.rooms })}\n`, { mode: 0o600 })
  renameSync(temp, file)
}

/**
 * 记一次房间使用：已有就累加、没有就新增；超出上限挤掉最久没活动的。
 *
 * @param table - 就地修改的房间表。
 * @param name - 已洗过的房间名。
 * @param at - ISO 时间。
 */
export function noteRoom(table, name, at) {
  const room = table.rooms.find(item => item.name === name)
  if (room) {
    room.count += 1
    room.lastAt = at
    if (room.firstAt.length === 0) room.firstAt = at
  } else {
    table.rooms.push({ name, count: 1, firstAt: at, lastAt: at })
  }
  if (table.rooms.length > ROOM_LIMIT) {
    table.rooms.sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)))
    table.rooms.length = ROOM_LIMIT
  }
  return table
}

/**
 * 给提示词用的房间列表：最近活动的若干间，一行一个。
 *
 * @param table - 房间表。
 * @param options.now - 当前时间。
 * @param options.limit - 最多几行。
 * @param options.idleDays - 超过这么多天没活动就不列。
 * @returns `['- 记忆卡 · 124 张 · 最近 12-11', ...]`，没有房间时返回 `[]`。
 */
export function roomPromptLines(table, { now = Date.now(), limit = ROOM_PROMPT_LIMIT, idleDays = ROOM_IDLE_DAYS } = {}) {
  const idleMs = idleDays * 24 * 60 * 60 * 1000
  return table.rooms
    .filter(room => room.lastAt.length === 0 || now - Date.parse(room.lastAt) <= idleMs)
    .sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)))
    .slice(0, limit)
    .map(room => `- ${room.name} · ${room.count} 张 · 最近 ${monthDay(room.lastAt)}`)
}

/** `12-11`；解析不出就返回「未知」。 */
function monthDay(value) {
  const t = Date.parse(String(value ?? ''))
  if (!Number.isFinite(t)) return '未知'
  const d = new Date(t)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
