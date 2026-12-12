/**
 * 浏览器侧的只读接口：给聊天窗口末尾的记忆卡读「这一轮生成了什么」。
 *
 * 只有 GET、只认本机 Host、只读 `cards.jsonl`，没有写入面。前缀挂在宿主自己的
 * Web 服务上（与记忆宫殿同一种注册方式），浏览器同源请求即可。
 *
 * @module dsh-actmem-recap/http
 */

import { findCardRecord, latestCardRecord, readCardRecords } from './cards.mjs'

/** 本插件唯一的浏览器 API 前缀。 */
export const RECAP_API_PREFIX = '/dsh-actmem-recap/api'

function send(res, status, value) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

/** 只接受本机来源：127.0.0.1 / localhost / [::1]。 */
function allowedHost(host) {
  const value = String(host ?? '').toLowerCase()
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(value)
}

function fail(res, status, code, error) {
  send(res, status, { ok: false, code, error })
}

/**
 * 注册读接口。
 *
 * @param ctx - 带 `webServer` 的 cordis 上下文。
 * @param options.stateDir - `$DSH_HOME/actmem-recap`。
 * @param options.logger - 告警出口。
 * @returns 注销函数；宿主没有 Web 服务时返回空函数（插件其余部分照常）。
 */
export function registerRecapHttp(ctx, { stateDir, logger = console } = {}) {
  if (typeof ctx?.webServer?.register !== 'function') {
    logger?.warn?.('[actmem-recap] 卡片面板不可用（缺少 webServer），记忆写入照常')
    return () => {}
  }
  return ctx.webServer.register({
    kind: 'prefix',
    path: RECAP_API_PREFIX,
    handler: (req, res) => {
      if (!allowedHost(req.headers.host)) return fail(res, 403, 'HOST_REJECTED', '只接受本机访问')
      if (req.method !== 'GET') return fail(res, 405, 'METHOD_NOT_ALLOWED', '只读接口')
      let url
      try { url = new URL(String(req.url ?? '/'), 'http://127.0.0.1') } catch { return fail(res, 400, 'BAD_URL', '请求地址无法解析') }
      const route = url.pathname.slice(RECAP_API_PREFIX.length)
      const sessionId = String(url.searchParams.get('session') ?? '').trim()
      const turnParam = Number.parseInt(String(url.searchParams.get('turn') ?? ''), 10)
      const limitParam = Number.parseInt(String(url.searchParams.get('limit') ?? ''), 10)
      const limit = Number.isFinite(limitParam) ? Math.min(50, Math.max(1, limitParam)) : 20

      if (route === '/card') {
        if (sessionId.length === 0) return fail(res, 400, 'SESSION_REQUIRED', '需要 session 参数')
        const records = readCardRecords(stateDir, { limit, sessionId })
        // `card` 只给精确匹配；`latest` 让界面判断「这一轮还在写」还是「这一轮没有卡」。
        return send(res, 200, {
          ok: true,
          card: findCardRecord(records, { turn: Number.isFinite(turnParam) ? turnParam : undefined }),
          latest: latestCardRecord(records),
        })
      }

      if (route === '/cards') {
        if (sessionId.length === 0) return fail(res, 400, 'SESSION_REQUIRED', '需要 session 参数')
        return send(res, 200, { ok: true, cards: readCardRecords(stateDir, { limit, sessionId }) })
      }

      return fail(res, 404, 'NOT_FOUND', `未知接口：${route}`)
    },
  })
}
