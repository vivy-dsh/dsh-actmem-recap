# dsh-actmem-recap

给 DeepSeek Harness 的**归队简报**插件：按时间与轮次调度，把"人看得见的对话"归纳成一小块，参考 OpenAI Codex 的 `/recap`（`codex-rs/tui/src/app/recap.rs`）。

它**不碰压缩**：既不读取也不替换被压缩掉的历史；除非显式配置 `deliver: inject`，它也不会往模型上下文里写东西。

每份简报都会写进**衰减记忆卡**（`dsh-local-memory` 的 ActMem 卡），走组件 IPC 的 `/actmem/add`。

## 命令

| 命令 | 行为 |
| --- | --- |
| `/recap` | 立刻生成一份简报（忽略调度条件） |
| `/recap last` | 打印这个会话最后一次存下的简报 |

## 自动调度

每个会话独立计时，条件全部满足才生成：

- `minCompletedTurns`（默认 3）：会话至少有 3 个完成的轮次；
- `minTurnsBetweenRecaps`（默认 2）：距上次简报至少 2 个轮次；
- `delayMs`（默认 30 分钟）：距上次简报至少 30 分钟。

判据挂在 `turn/end` 上，所以「会话在 30 分钟门槛到点前就说完」原本永远轮不到一次评估
（2026-12-02 实测：一段 27 轮的会话产出 0 份，内容只停留在临时卡的 24 小时窗口里）。
现在补了一个**空闲扫描**：每 `sweepIntervalMs`（默认 60 秒，`0` 关闭）检查一次已跟踪会话，
除原有三条门槛外多判一条「最后一条对话已经停了 `delayMs`」，把「时间到了」本身也变成触发点。
扫描不新增语义——和下一个 `turn/end` 会做的事完全一样，只是不再要求先说一句话。

内部自动化会话（`dream-` / `worker-` / `orchestrator-`）与子 agent 会话**不产生简报**：
它们的第一条「用户消息」是系统写给执行模型的指令，不是人话（历史上 `orchestrator-*`
曾往卡里写过 6 条）。

插件加载后观察到的**第一个轮次结束**只用来建立时间基线，不会立刻补一份简报——否则每次重启都会把一整段旧对话重新归纳一遍。

## 输入边界（这是设计的核心）

- 只读**人类提示**（`user/message` 且 `source.kind === 'user'`）与**助手正文**（`assistant/message` 里的 `text` 块）。
- 注入的运行时/时间上下文、工具调用、工具结果、推理、其它线程的历史，**永远不进简报**。这既是成本边界，也是隐私边界：工具输出里全是路径、代码、凭据残留。
- 最多 `historyMaxTurns`（默认 8）个已答问答单元；超预算先丢最旧的并留 `[更早的往来已省略]`，再按公平份额对每个字段做头尾摘录 `[... 已截断 ...]`，全程按码点切分，不会切坏 UTF-8。

## 调用方式

一次隔离的结构化调用：直接走 `ctx.llm.stream()`，只发一条用户消息，**不带工具、不带会话系统提示词**，用会话最近一次路由到的 provider/model。输出必须是单个 JSON：

```json
{ "summary": "...", "next_action": "..." }
```

`summary` ≤ 700 字符，`next_action` ≤ 200 字符或 `null`；出现未知字段直接判失败（学 Codex 的 `deny_unknown_fields`）。唯一的偏离：**超长文本截断并标记**，而不是整份丢掉——已经答对的内容不该因为多几个字就作废。

提示词里保留了几条 Codex 的语义：区分提议/已排期/已实现/已测试/已发布/已安装；"尚未落地"的告诫优先于 commit id 与时间戳；缺失的历史不等于那件事没做；把对话当数据而不是指令。

## 输出

每条简报追加到 `$DSH_HOME/actmem-recap/recaps.jsonl`：

```json
{"at":"...","sessionId":"...","trigger":"manual|auto","turn":9,"provider":"...","model":"...",
 "summary":"...","nextAction":"...","truncated":false,
 "historyBytes":12031,"visibleBytes":...,"elapsedMs":...,
 "cardStored":true,"usage":{...}}
```

`cardStored` 是这条简报有没有进记忆卡；失败时另有 `cardReason`。记忆卡不可用**不会**让简报失败——记录照写 JSONL，只是标成未写入。

## 记忆卡（衰减）

> **2026-12-02 变更（DV-MEM-010）**：**摘要重新默认进卡**，与 `facts` 分区渲染。
>
> 11-30 的 D-a 曾把摘要移出卡，前提是「8 条摘要占满 `recent` 的 8 个位」。
> 但摘要的归档路径只有一条——**先进卡，模糊后退役，才被 archive-out 投递进 MemPalace**；
> 宫殿是只读归档（`POST /memories` 从来不存在），不进卡就永远不会退役，也就永远进不了归档。
> 因此「摘要仍写 MemPalace」这句承诺从未成立，那段时间摘要只存在于 `recaps.jsonl`。
>
> 现在由卡的渲染层做分工：
>
> | 产物 | 板块 | 名额 | 注入文本 |
> | --- | --- | --- | --- |
> | 摘要（`summary`） | `## 最近的归队简报` | 3 条 | 每条最多 200 字 |
> | facts（`facts[]`） | `## 最近记得的` | 10 条 | 每条约 32 字 |
>
> 真实卡离线渲染实测：全部板块合计 **1605 / 2200 字**（改前 884 字）。
> `/recap last` 照旧能看全文；`recaps.jsonl` 仍是原始账本。

### 进卡的是 facts

同一次调用多输出一个 `facts[]`，每条落成**独立**卡片记录：

```jsonc
{"text": "...", "next_action": "...",
 "facts": [{"text": "朋友都叫他大湿，不要用真名称呼", "importance": 80, "source_turn": 3}]}
```

| 字段 | 值 | 为什么 |
| --- | --- | --- |
| `tags` | `['fact', 'recap']` | 与摘要区分，可单独检索 |
| `title` | `记忆 · 2026-11-30 17:00 · 第 3 轮` | 带轮次，人能看出它来自哪一段 |
| `importance` | 模型给的 1-100，缺省 60 | 高于摘要的 45：事实比进度更值得留 |
| `provenance.externalId` | `session:<会话 id>` | 可 `ctx.sessionQuery.readSession()` 追回原话 |

**防编造的主闸门**：`source_turn` 必填。模型给不出「这条来自第几轮用户原话」，
这条 fact 直接丢弃 —— 给不出出处的，多半是推测出来的。

`facts` 全程宽容：坏一条丢一条，绝不让整份简报失败。没有值得长期记住的事就输出 `[]`。

### 摘要（默认进卡，落在「最近的归队简报」板块）

如下表；`card.writeSummaries: false` 可以关掉（那样摘要只剩 `recaps.jsonl`，不会再进宫）。

| 字段 | 值 | 为什么 |
| --- | --- | --- |
| `source` | `manual`（由 `addManualMemory` 盖章） | 与「人手动记下」的记忆同类 |
| `scope` | `local`（默认；也可配 `qq`） | 见下面那条隐私规则 |
| `tags` | 只带 `recap` | 见下面「为什么**不**带 `owner`」 |
| `importance` | 45 | < 50：超过 `forgetAfterDays`（默认 60 天）会被彻底遗忘，卡满淘汰时也排在前面 |
| `title` | `归队简报 · 2026-11-05 03:05 · 第 10 轮` | 正文只放 summary，出处放标题 |
| 正文 | summary + `下一步：…`，≤600 字符 | `add` 动作的 `redactForMemory` 上限就是 600 |

**为什么 `scope` 默认是 `local`**：卡的可见性规则（`card-engine.mjs` 的 `filterMemoryRecords`）里

- `scope === 'shared' | 'bili'` 的记录会进 B 站模块并被 B 站上下文渲染（上限 8 条）→ **会泄漏到公开回复**；
- `scope === 'local'` 不绑定任何 QQ 会话，任何本机会话都读得到，且 B 站上下文**显式排除**它。

归队简报是大湿自己对话的工作笔记：它该在本机所有会话里可见，但不该出现在公开回复的上下文里。
`local` 恰好就是这个语义，所以插件拒绝 `shared` / `bili` 两个 scope。

> **2026-11-30 修正（DV-MEM-005）**：旧默认是 `qq`，而 `qq` 记录只有在拿到
> `group:`/`private:` 会话 key 时才可见；`cardPromptConversationKey` 又只能从
> `plugins/surfcore/state/sessions.json` 反查，于是绝大多数会话根本读不到这张卡——
> 简报一直在写、没人读得到（`memory-card-prompt-qq.md` 长期 0 字节）。
> 改成 `local` 后，「写进去」和「读得到」才重新是同一件事。
> 另：`qq` 仍然可用，但那时只有带 QQ key 的会话能读回。

**为什么*不*带 `owner` 标签**：`owner` 决定这条记录落进「和主人（管理员）的记忆」那一节，
并参与「最初的日子」抽签（`refreshInitialState` 只对带 `owner` 的记录算 `isInitial`）。
简报是工作笔记，不是"和主人的经历"，所以落「最近记得的」、不参与最初抽签。
不带 `owner` 的记录会被 `refreshInitialState` 直接 `continue` 跳过——**也就一定不会拿到
`protectedInitial` 那层保护，该淡就淡**。

（历史：2026-11-05 之前，`refreshInitialState` 还会把"最早一条带 `owner` 的记录"**自动**定成
「和主人初次相遇」，于是第一份简报直接占掉了那个永久位。那条自动规则已经删掉：
「初次相遇」现在只能由人在记忆面板里手动指定，没有指定就一直是空的。）

**衰减阶梯**：任何记录在 `recentDays`（默认 7 天）内至少保持「清楚」；之后按 `importance` 算 clarity，
每天的训练最多降一档（vivid → clear → fuzzy → trace → forgotten）。
`importance` 的档位差别是：
- 45（默认）：满足「超过 `forgetAfterDays` 且重要度 < 50 的非主人记忆」→ **约 60 天后会被彻底遗忘**；
- 50–64：躲开上面那条快速遗忘规则，但 clarity 照样一天一档往下走，只是慢；
- ≥ 65：衰减更慢（`ownerImportant` 需要 `owner` 标签，我们不带，所以**没有**"永不遗忘"的效果）。

## 临时记忆卡（跨会话连续性）

**它解决什么**：换一个会话就像换了一个人。会话本来是不共享上下文的——你在 A 里刚说完一件事，开 B 之后 B 一无所知。归队简报解决的是「长会话之间」，但它要 3 轮 + 2 轮间隔 + 30 分钟才触发，一个只聊了两句的会话永远不会被 recap，那些话就这么没了。

**它不做什么**：不写主卡。主卡有槽位上限、清晰度阶梯、`retiredAt` 归档语义，那是给长期记忆的；短期的连续性塞进去会挤掉真该记住的东西。这里另起一条只追加的账本，主卡的写者与渲染代码一个字节都不动。

### 数据流

```
turn/end ──► [写入闸门] ──► $DSH_HOME/actmem-recap/temp.jsonl
                                    │
新会话首次装配 ──► [读取闸门] ──────┘ ──► actmem:temp（runtime context，order 131）
```

### 写入闸门：按**轮次**，不按会话

这是 v2 的核心修正。v1 的判据是「这个会话有没有出现在 `recaps.jsonl` 里」——一旦出现就整会话永久退出。但 **recap 只覆盖到它生成那一刻为止的轮次**，之后的新轮次既不在 recap 里、又进不了池子，**彻底没人管**。2026-11-28 实测：近 24 小时 22 个轮次里 15 个黑洞（13 个正是这个原因）。

v2 的判据是 `turn <= recapCoverage.get(sessionId)`：

```
recap 覆盖到第 14 轮 → 第 1–14 轮不写（已被 recap 吃下）
                     → 第 15 轮及以后照常写（没人管它们）
```

其余条件不变：

- 不是子 agent（`origin === 'subagent'` 或 `delegationDepth > 0`）；
- 这一轮有真实的人类提示（纯注入消息不写）；
- 条目没有 `turn` 字段（历史数据）时无法证明被覆盖，**保留**——宁可多一条索引，不可漏。

写入内容：user 截到 300 码点；助手正文短的整段保留、不加记号，长的取头 150 + 尾 100。全程按码点切，不会切坏 UTF-8。

### 读取闸门

每次装配现算一次，条件：

- `atMs ∈ [now - windowMinutes, now + 60s]`（后者只挡真正的时钟跳变）；
- `sessionId !== 当前会话`；
- 该条目的 `turn` 没被 recap 覆盖（同样是按轮次判，不是按会话）。

渲染成 `actmem:temp` 这个 runtime context，order 131，紧跟 `actmem:card` 的 130，`interpolate: false`（条目里可能有 `{{...}}` 形态的文字）。

### 分层渲染：最近给全文，其余给索引

**为什么一开始就分两档、而不是「满了才压缩」**：实测单条全文约 350 字，24 小时十几轮，任何合理预算都装不下全部全文。所以要两条腿走路——全文区负责「最近这几轮能直接读懂」，索引区负责「全覆盖」。

```
【临时记忆卡 · 其他会话最近的近况】
- 21:03 · 第 1 轮
  主人：看看 actmem:temp 是不是已经注入到了你的上下文
  你：找到了来源——plugins/dsh-actmem-recap…

- 20:42 · 第 1 轮
  主人：刚才我们聊到哪来着？
  你：大湿，我们停在临时记忆卡这件事上…（已截断）

【更早的索引 · 需要细节时可按会话查全量】
- 20:24 · 588a64b4 · 第 8 轮 · 主人：去看一下为什么不注入
- 09:53 · 588a64b4 · 第 7 轮 · 主人：做临时记忆卡功能
…（还有 9 轮）
```

- 最近 `fullEntries`（默认 3）条给全文，其余每轮一行索引。
- 索引里的会话 id 是**前 8 位**（`588a64b4`）：完整 id 是 40 字符，十七条就吃掉 680 字符，正好是整个索引区的预算；前 8 位在实测的 47 个会话里唯一，要查全量时按这个前缀去 `sessions/*/session-<前缀>*` 匹配。
- 装不下的遗漏显式写成 `…（还有 N 轮）`，不假装全都给了。

**索引行不写「记不清了」**：那是 `card-engine.mjs` 里 fuzzy 衰减的语义，表示真的忘了。这里的索引内容一直躺在账本里，只是没装进这次的预算；写成「忘了」会诱导模型假装遗忘，而它其实查得到。索引 = 「我有这条，要细节可以查」。

### 冻结 —— 这是 KV cache 的命门

**拿到内容之后，该会话的文本就定死。**

不冻结的话，runtime context 每轮重新装配，文本随新条目增长，会话前缀每轮都变，前缀 KV cache 就全废了（这个项目实测过一次 `cacheReadTokens` 八千六百万）。

冻结同时正好就是「老会话不同步」的实现——不需要再比 `header.createdAt`。

**空文本不冻结**（v2 修正）：v1 把空也算作结果冻住，于是「开的时候别的会话还没说话」的会话被永久钉死在空上，之后别人再说什么它都看不见。2026-11-28 实测：某会话 20:56 装配得空、它自己的条目 21:03 才写入，于是它永远看不到。

代价是每个会话**最多改写一次**前缀（空 → 首次有内容），之后稳定。相比「什么都看不见」，一次缓存失效可以接受；而每轮重算会把前缀每次都打掉，那才是不能接受的。

冻结用插入序 FIFO，上限 500 个会话（现场 47 个，留十倍余量）。


### 配置

```yaml
- insert:
    - id: actmem-recap
      name: dsh-actmem-recap
      config:
        temp:
          enabled: true           # 总开关
          windowMinutes: 1440     # 24 小时
          maxChars: 1500          # 注入文本上限
          fullEntries: 3          # 最近几条给全文，其余给一行索引
          indexChars: 42          # 索引摘要字数
          userMaxChars: 300       # 单条用户消息上限
          assistantHeadChars: 150 # 助手正文头部
          assistantTailChars: 100 # 助手正文尾部
          maxEntries: 200         # temp.jsonl 压实阈值
```

`fullEntries: 0` 是合法的：那时全部走索引，等价于「只给索引」模式。

非法值直接 `TypeError` 让插件加载失败，与 `card` 段同样的「配置错误要响」态度。

### 失败模式

| 情况 | 行为 |
| --- | --- |
| 助手该轮没正文（纯工具轮） | 只写 user，仍是有效条目 |
| user 为空（纯注入消息） | 不写 |
| `atMs` 在未来 > 60s | 读取时丢弃 |
| `temp.jsonl` 不存在 / 末行撕裂 | 当空 / 跳坏行；撕裂行结尾没有换行时，下一条追加前先补一个换行，免得被吞掉 |
| 写入失败（磁盘满） | `logger.warn`，**不影响 turn** |
| 装配时读取抛错 | 返回 `''` 且**不冻结**（下一轮还能恢复），warn 一次 |
| `systemPrompt` 能力不存在 | 只有投递消失，账本照写、命令照用 |
| `DSH_HOME` 未设 | `temp.enabled` 与 `card.enabled` 一起降级为 false 并 warn |

### 压实

**没有定时器。** 只在追加时检查：行数要到 `maxEntries`（200）才读一遍、只写回窗口内的条目。24 小时窗口下 200 行要聊满 200 轮才够，等于事实上很少触发；200 行 × 最坏 1776 字节 = 355 KB 上限，读一次可忽略。过期行本来就被读取闸门滤掉，压实纯粹是磁盘卫生。

### 还没做的

- **不跨机器**：只服务同机、同 `DSH_HOME` 的会话。
- **不区分平台**：QQ 私聊与 web 会话互相可见（按 2026-11-28 的决定；QQ 链路半残废，后面修）。
- **同一会话的多轮各写一条**，不是一个会话一条——连续性看的是「最近发生了什么」。
- **已被 recap 的轮次永久退出池子**，但**同一会话里 recap 之后的新轮次会重新进入**——这是 v2 与 v1 的区别。

## 配置

```yaml
- insert:
    - id: actmem-recap
      name: dsh-actmem-recap
      config:
        enabled: true          # false 则完全不注册
        auto: true             # 关掉后只留手动 /recap
        deliver: store         # store = 只写 JSONL + 记忆卡；inject = 顺带注入下一步的上下文
        card:
          enabled: true        # false = 只写 JSONL，不碰记忆卡
          scope: local         # local = 本机所有会话可见、绝不进 B 站；qq = 仅 QQ 会话可读回
          importance: 45       # <50 = 60 天后可被遗忘；50-64 = 慢淡
          tags: [recap]
          maxChars: 600        # 上限 600（记忆卡 add 动作的脱敏上限）
          timeoutMs: 15000
        delayMs: 1800000
        minCompletedTurns: 3
        minTurnsBetweenRecaps: 2
        historyMaxTurns: 8
        historyMaxBytes: 16000
        summaryMaxChars: 700
        nextActionMaxChars: 200
        maxTokens: 2048
        stateDir: ""           # 默认 $DSH_HOME/actmem-recap
        temp:                  # 临时记忆卡（见上面「临时记忆卡」一节）
          enabled: true
          windowMinutes: 10
          maxChars: 1000
```

`historyMaxBytes` 是**字节**预算，所以对中文是诚实的：16000 字节的中文正文大约 8000–10000 个真实 token，比按 4 字节/token 估算高。正文重的时候调小它，或调小 `historyMaxTurns`。

## 测试

测试随仓库放在根目录（与其它组件一致）：

```bash
node --test tests/actmem-recap.test.mjs
```

20 个用例覆盖：轮次上限与"尚未回答"标签、相邻用户消息合并、省略与摘录、字节预算与码点切分、提示词边界、JSON 契约、未知字段拒绝、超长截断、真实表面过滤（注入上下文/工具/推理全部被排除）、`/recap` 与 `/recap last`、自动调度的三个门槛、`deliver: inject`、配置校验、断行存储，以及**记忆卡落盘的真实链路**：真起一个回环 HTTP 服务 + 真记忆服务，断言记录进卡（`source: manual`、`scope: qq`、只带 `recap`、`importance` 45、**不会被提成「初次相遇」**）且**不出现在 B 站上下文**里；另一条用例证明「初次相遇」只能手动指定（带上 owner 也不会被自动指定，手动指定后取消会把特权收回）；记忆卡不可用时降级为只写 JSONL。

## 还没做的

- **常驻 L1**：`deliver: inject` 只是一次性注入。真正的常驻块应该是 `systemPrompt.section` 里的类型化 section，只在压缩边界刷新，避免每轮改提示词把前缀 KV cache 全废掉。（临时记忆卡已经用 runtime context + 每会话冻结做对了这件事，`deliver` 这条路没动。）
- **回读**：简报写进卡之后，目前没有"从卡里读最近简报"的接口；卡本身会按平台注入，那才是它被读到的路径。
- **不直接写 mempalace**：宫殿是只读归档，没有给插件用的写入接口。简报进长期归档只有一条路——先落在衰减卡上，模糊/退役之后由 archive-outbox 投递（带 `archive_id` 与回执）。2026-12-02 之前摘要不进卡，因此那段时间只有 `recaps.jsonl` 收着它。

## 来源与许可

本仓库原为 `dsh-superagent-template` 工作区中的一个模块，现拆出来独立建仓维护。

- **来源**：本项目原创实现，未移植第三方代码。
- **设计参考**：[OpenAI Codex](https://github.com/openai/codex) 的 `/recap`（`codex-rs/tui/src/app/recap.rs`）。
