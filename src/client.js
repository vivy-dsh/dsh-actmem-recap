/**
 * dsh-actmem-recap 的浏览器半边：把这一轮写出来的记忆卡，贴在聊天窗口末尾、
 * 复制/赞踩那一行工具条的上方。
 *
 * 只做一件事：按（会话, 轮次）读 `GET /dsh-actmem-recap/api/cards`，找到这一轮的卡就
 * 渲染一张可展开的小卡（房间 + 编号 + 摘要，展开看六栏与工具行）；没找到且这一轮看起来
 * 还在写，就显示一行「写入中」占位；其余情况什么都不渲染。
 *
 * 为什么按会话整表读、不在每轮各发一次请求：一个长会话里每个已完成的轮次都会挂一次
 * 这个组件，逐个请求会把回看历史变成几十次往返。整表读 + 2.5 秒 TTL 的缓存，滚动时
 * 共用同一份结果。
 *
 * 挂载位点是 ui-chat 的 `conversation.chat.turnTail`（列表、按 order 排），它渲染在
 * `MessageIconActions` 之上，也就是用户要的「复制赞踩工具条上方」。
 */

window.__ModuleLoader__.load({
  id: 'dsh-actmem-recap',
  factory: (require) => {
    const React = require('react')
    const { createElement: h, useCallback, useEffect, useState } = React

    const API = '/dsh-actmem-recap/api'
    /** 会话卡表的共享缓存：滚动时几十个卡位共用一次读取。 */
    const LIST_TTL_MS = 2500
    /** 等卡的上限：写卡平均 ~9 秒，长轮次更久；超过就安静地不显示。 */
    const WAIT_LIMIT_MS = 45_000
    /** 第一轮还没写完时先别闪「写入中」，稍等一下。 */
    const WRITING_AFTER_MS = 2500

    /** 六栏的标签与顺序，与记忆卡正文一致。 */
    const FIELDS = [
      ['who', '他说'],
      ['did', '我做'],
      ['said', '我说'],
      ['saw', '我见'],
      ['fact', '事实'],
      ['meaning', '意义'],
    ]

    const CSS = `
      .arc-card{display:flex;flex-direction:column;gap:6px;padding:10px 14px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));border-radius:12px;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2f6fed) 4%,var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04)));color:var(--dsw-alias-label-primary,#1f2329);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 0px);line-height:1.6;text-align:left}
      .arc-card[data-pending='1']{min-height:84px;justify-content:center;gap:0}
      .arc-head{display:flex;align-items:center;gap:8px;min-width:0}
      .arc-room{flex:none;display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2f6fed) 14%,transparent);color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2f6fed) 70%,var(--dsw-alias-label-primary,#1f2329));font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1.5px);font-weight:600;line-height:1.7}
      .arc-id{flex:none;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1.5px);font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary,rgba(0,0,0,.45));cursor:help}
      .arc-meta{flex:none;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1.5px);font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary,rgba(0,0,0,.45));white-space:nowrap}
      .arc-toggle{flex:none;appearance:none;border:0;background:none;margin:0;margin-left:auto;padding:2px 6px;min-height:24px;font:inherit;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1.5px);color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2f6fed) 70%,var(--dsw-alias-label-primary,#1f2329));cursor:pointer;border-radius:4px}
      .arc-toggle:hover{text-decoration:underline}
      .arc-toggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2f6fed);outline-offset:2px}
      .arc-gist{margin:0;color:var(--dsw-alias-label-primary,#1f2329);word-break:break-word;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
      .arc-card[data-open='1'] .arc-gist{display:block;-webkit-line-clamp:unset}
      .arc-body{display:flex;flex-direction:column;gap:5px;margin-top:2px;padding-top:7px;border-top:1px dashed var(--dsw-alias-border-l2,rgba(127,127,127,.22))}
      .arc-field{display:flex;gap:8px;min-width:0}
      .arc-label{flex:none;width:2.3em;color:var(--dsw-alias-label-tertiary,rgba(0,0,0,.45));font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1.5px);line-height:1.75;user-select:none}
      .arc-text{margin:0;flex:1;min-width:0;white-space:pre-wrap;word-break:break-word;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:1.7;color:var(--dsw-alias-label-secondary,rgba(0,0,0,.64))}
      .arc-tools{display:flex;gap:8px;min-width:0}
      .arc-tools .arc-text{font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1.5px);color:var(--dsw-alias-label-secondary,rgba(0,0,0,.64))}
      .arc-writing{display:inline-flex;align-items:center;gap:7px;color:var(--dsw-alias-label-secondary,rgba(0,0,0,.64));font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);user-select:none}
      .arc-dot{width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-brand-primary,#2f6fed);animation:arc-pulse 1.6s ease-in-out infinite}
      @keyframes arc-pulse{0%,100%{opacity:.3}50%{opacity:1}}
      body[data-ds-dark-theme] .arc-card{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2f6fed) 9%,var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04)))}
      @media (prefers-reduced-motion: reduce){.arc-dot{animation:none;opacity:.7}}
      @media (pointer: coarse){.arc-toggle{min-height:28px;padding:3px 8px}}
    `

    /** 会话卡表：TTL + 并发合并。失败不缓存。 */
    const lists = new Map()

    function loadCards(sessionId) {
      const now = Date.now()
      const hit = lists.get(sessionId)
      if (hit !== undefined && now - hit.at < LIST_TTL_MS) return Promise.resolve(hit.value)
      if (hit !== undefined && hit.pending !== undefined) return hit.pending
      const entry = { at: 0, value: [], pending: undefined }
      entry.pending = fetch(`${API}/cards?session=${encodeURIComponent(sessionId)}&limit=50`, { credentials: 'same-origin' })
        .then(response => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
        .then(payload => {
          const value = Array.isArray(payload?.cards) ? payload.cards : []
          entry.at = Date.now()
          entry.value = value
          entry.pending = undefined
          return value
        })
        .catch(() => {
          entry.pending = undefined
          return []
        })
      lists.set(sessionId, entry)
      return entry.pending
    }

    function clockOf(record) {
      const ms = Number(record?.atMs)
      if (!Number.isFinite(ms)) return ''
      const date = new Date(ms)
      const pad = value => String(value).padStart(2, '0')
      return `${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    /**
     * 一张卡。
     * @param props.card - 读模型记录。
     */
    function Card({ card, open, onToggle }) {
      const points = card?.points !== null && typeof card?.points === 'object' ? card.points : {}
      const tools = Array.isArray(card?.tools) ? card.tools.filter(line => String(line).trim().length > 0) : []
      const fields = FIELDS
        .map(([key, label]) => [label, String(points[key] ?? '').trim()])
        .filter(([, text]) => text.length > 0)
      return h('section', { className: 'arc-card', 'data-open': open ? '1' : '0', 'aria-label': '本轮记忆卡' },
        h('div', { className: 'arc-head' },
          h('span', { className: 'arc-room' }, String(card?.room ?? '').trim() || '其他'),
          h('span', {
            className: 'arc-meta',
            title: card?.entryId ? `宫殿条目 #${card.entryId}：memory_browse action:"entry" id:"${card.entryId}"` : '',
          }, [card?.entryId ? `#${card.entryId}` : '', clockOf(card)].filter(Boolean).join(' · ')),
          h('button', {
            type: 'button',
            className: 'arc-toggle',
            'aria-expanded': open ? 'true' : 'false',
            onClick: onToggle,
          }, open ? '收起' : '展开'),
        ),
        h('p', { className: 'arc-gist' }, String(card?.gist ?? '')),
        open && (fields.length > 0 || tools.length > 0)
          ? h('div', { className: 'arc-body' },
            ...fields.map(([label, text]) => h('div', { className: 'arc-field', key: label },
              h('span', { className: 'arc-label' }, label),
              h('p', { className: 'arc-text' }, text),
            )),
            tools.length > 0
              ? h('div', { className: 'arc-tools' },
                h('span', { className: 'arc-label' }, '工具'),
                h('p', { className: 'arc-text' }, tools.join('\n')),
              )
              : null,
          )
          : null,
      )
    }

    function RecapTurnCard(props) {
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
      const turn = typeof props?.turn?.turn === 'number' ? props.turn.turn : undefined
      const [card, setCard] = useState(null)
      const [writing, setWriting] = useState(false)
      const [gap, setGap] = useState(null)
      const [open, setOpen] = useState(false)

      useEffect(() => {
        if (sessionId.length === 0 || !Number.isInteger(turn)) return undefined
        let stopped = false
        let timer
        const started = Date.now()
        const look = async () => {
          const cards = await loadCards(sessionId)
          if (stopped) return
          const exact = cards.find(record => record.turn === turn)
          if (exact !== undefined) {
            // 墓碑：这一轮被判 skip，不单独成卡（内容由下一张卡综合）。静默，不占位。
            if (exact.skipped === true) {
              setCard(null)
              setWriting(false)
              setGap(null)
              return
            }
            // 判定成卡但写卡失败：显示终态，不再假装还在写。
            if (exact.failed === true) {
              setCard(null)
              setWriting(false)
              setGap('failed')
              return
            }
            setGap(null)
            setCard(exact)
            setWriting(false)
            return
          }
          const newest = cards.find(record => Number.isInteger(record.turn))
          // 这一轮不是最新的：卡要么已经写过（但轮次对不上时这里会退化成精确匹配失败），
          // 要么这一轮没有卡。两种都不该占位，也不再轮询。
          if (newest !== undefined && newest.turn > turn) {
            setCard(null)
            setWriting(false)
            return
          }
          const elapsed = Date.now() - started
          if (elapsed >= WAIT_LIMIT_MS) {
            setWriting(false)
            return
          }
          if (elapsed >= WRITING_AFTER_MS) setWriting(true)
          timer = setTimeout(() => { void look() }, LIST_TTL_MS)
        }
        void look()
        return () => { stopped = true; clearTimeout(timer) }
      }, [sessionId, turn])

      const toggle = useCallback(() => setOpen(current => !current), [])

      if (card !== null) return h(Card, { card, open, onToggle: toggle })
      if (gap === 'failed') {
        // 终态：这一轮确实没有卡，不再显示「写入中」。下一轮会把这段材料补进新卡。
        return h('section', { className: 'arc-card', 'data-gap': 'failed', 'aria-label': '本轮未生成记忆卡' },
          h('span', { className: 'arc-writing', role: 'status' }, '本轮未生成记忆卡，下一轮会补'),
        )
      }
      if (!writing) return null
      // 与卡片同一张壳：卡到达时高度差压到十几像素，工具条不会整体跳一下。
      return h('section', { className: 'arc-card', 'data-pending': '1', 'aria-label': '本轮记忆卡写入中' },
        h('span', { className: 'arc-writing', role: 'status' },
          h('span', { className: 'arc-dot', 'aria-hidden': 'true' }),
          '记忆卡写入中…',
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        if (typeof document !== 'undefined') {
          // 每个轮次都挂一次，样式表全页一份。
          const existing = document.getElementById('dsh-actmem-recap-css')
          if (existing === null) {
            const sheet = document.createElement('style')
            sheet.id = 'dsh-actmem-recap-css'
            sheet.textContent = CSS
            document.head.appendChild(sheet)
            ctx.effect(() => () => { sheet.remove() }, 'actmem-recap: card sheet')
          }
        }
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          // 排在别的 tail 条目之前：卡片贴着这一轮的回答，工具条始终在它下面。
          id: 'actmem-card',
          order: 5,
        }, RecapTurnCard))
      },
    }
  },
})
