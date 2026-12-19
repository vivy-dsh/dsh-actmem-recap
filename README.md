# dsh-actmem-recap

每轮结束写一张记忆卡。一轮结束写三样东西，各归其位：

| 层 | 内容 | 载体 | 什么时候写 |
| --- | --- | --- | --- |
| 原始问答 | 他的原话 + 我说的话，**全文不截断** | `$DSH_HOME/actmem-recap/raw/YYYY-MM.jsonl` | 每轮，**不调模型、最先写** |
| 宫殿条目 | 六栏材料 + 工具行 + 会话指针（≤4000 字） | MemPalace（房间 = `project`，材料类型 = `topic`） | 每轮，走记忆插件的归档账本投递 |
| 记忆卡 | `[房间 · 时间] #编号 摘要`（≤120 字） | ActMem 卡（`actmem:card`，窗口 5 张） | 分诊判 `new` 时，**宫殿写成功之后** |

## 分诊：往后合并

每轮 `turn/end` 先判一次：这一轮值得**单独成卡**（`new`），还是交给**下一张卡综合**（`skip`）。

- `skip`：寒暄、确认、纯表情、重复上一轮、没有新信息，或被打断且没有实质内容。**不写 ActMem 卡、不写宫殿条目**，原话照写进 `raw/`，内容由下一张卡吸收（历史窗口本来就带最近几轮）。
- `new`：正常写卡。
- **不回头改旧卡**：旧卡一律保留，修正发生在下一张卡里（`prompt.mjs` 要求「他前后说法不一致时以最后的为准，并在 gist 里写明更正」）。
- **判定优先走世界网关的决策插槽**（`capabilityHub.decide('decision', …)`，TypeSafe System One / 千问）；网关没接、插槽没启用或调用失败时回退普通模型。两种来源都写进 `decisions.jsonl`（`source: gateway|model`）。
- 判定实现见 `src/decide.mjs`；回退模型默认跟会话路由，`decide.provider` / `decide.model` 可换成别的（判定失败**不伪装成 skip**）。

| 情况 | 行为 |
| --- | --- |
| `turn/end` 的 `reason.kind` 不是 `completed`（aborted / interrupted / error） | 直接 `skip`，不花模型调用 |
| 判定回复解析不出来、超时、调用失败 | 回退 `new`（多一张卡是噪音，漏一张是记忆缺口），写进 `decisions.jsonl` |
| 判定为 `skip` | `cards.jsonl` 写一条墓碑 `{turn, skipped:true, why}`，界面静默；`recaps.jsonl` 记 `trigger:'skip'` 并前移覆盖游标 |
| 判定为 `new` 但写卡失败（模型报错/超时） | `cards.jsonl` 写 `{turn, failed:true, why}`，界面显示「本轮未生成记忆卡，下一轮会补」而不是一直「写入中」；`failures.jsonl` 记原因，覆盖游标**不前移**，材料由下一张卡综合 |

`decisions.jsonl` 是分诊审计：每轮一条（`decision` / `fallback` / `code` / `elapsedMs`），用来核对「判得对不对、有没有天天回退」。

## 聊天窗口里的那张卡

每轮结束、卡写完之后，聊天窗口末尾（复制/赞踩那一行工具条的上方）会出现一张小卡：

```
[接入层] #vtq52g                           17:54  展开
查侧边栏「IM机器人」面板来历：上游 @xmanrui/dsh-im v5.12.0 自带……
```

- 默认折叠，只显示房间、编号、时间和一句摘要；点「展开」看这一轮的六栏（他说 / 我做 / 我说 / 我见 / 事实 / 意义）与工具行。
- 卡还没写完时显示一行「记忆卡写入中…」（2.5 秒后出现，最多等 45 秒）；这一轮没有卡就不显示，不占位。被判 `skip` 的轮次有一条墓碑，界面直接静默，不白等。
- 数据来自 `$DSH_HOME/actmem-recap/cards.jsonl`（同一次模型调用的产物），浏览器通过只读接口
  `GET /dsh-actmem-recap/api/cards?session=<id>&limit=50` 读取；没有写入面，只认本机 Host。
- 挂载位点是 ui-chat 的 `conversation.chat.turnTail`（order 5），渲染在 `MessageIconActions` 之上。

## 命令

| 命令 | 行为 |
| --- | --- |
| `/recap` | 现在补一张（忽略「这一轮已经写过」的判据） |
| `/recap last` | 打印这个会话最后一张卡 |

## 触发

挂在 `turn/end` 上，每轮一次，没有时间/轮次门槛。唯一的节流是「同一会话正在生成时不并发」。

内部自动化会话（`dream-` / `worker-`）与子 agent 不写：那不是主人说的话。Superagent 主会话
（`orchestrator-*`，日常左栏 / 会话列表里主人聊天的那一条）是主会话，不是内部自动化会话，必须写卡。

覆盖游标存在 `recaps.jsonl` 里：模型失败或写卡失败时游标不动，下一轮把两轮材料一起补；
重试时条目编号只由 `(会话 id, 轮次)` 决定，归档端按 `archive_id` 幂等，不会重出一条。

## 一次调用产出两层

```json
{"room":"记忆卡","gist":"≤120 字摘要","topic":"报错 / 决定 / 证据 …",
 "points":{"who":"他的原话","did":"我做了什么","said":"我说了什么","saw":"我看到的原文","fact":"事实","meaning":"意义"},
 "tools":["pwsh: npm test"]}
```

- `gist` 进卡；`points` 进宫殿条目。同一次调用，所以摘要与正文不会各说各话。
- `who` / `saw` 要求**照抄原词**（路径、报错串、命令）：宫殿检索只匹配正文，字面词是唯一的抓手。
- 超预算按优先级裁：`who > saw > did > fact > said > meaning`。

## 房间

模型每轮给一个 2–6 字的房间名，优先复用 `rooms.json` 里已有的（同义合并）。房间就是宫殿的
`project` 维度；上限 60，30 天没活动的房间不进提示（记录不删）。

## 编号

`#e4k2p`：由 `(会话 id, 轮次)` 做 sha256 取 6 位 base32，只由这两个值决定。

- 卡上印它；
- `memory_browse action:"entry" id:"e4k2p"` 按 `archive_id` 前缀取回全文，**不经过任何相似度计算**；
- 归档标识是 `arch_card_e4k2p_r1`，修订递增，编号本身不变。

## 为什么不做敏感处理

主人 2026-12-11 明确要求：卡上的原话、命令、路径就是以后检索与溯源的字面依据，脱敏会把它们改掉。
所以写入走 `raw: true`（记忆插件跳过脱敏、不标敏感）。这条只作用于本机记录；`scope: 'local'`
仍然把卡挡在 B站 公开上下文之外。

## 失败模式

- 模型输出不合契约（没有 `gist`）：这一轮不出卡、不出条目，日志记一条，下一轮补。
- 判定失败（超时 / 解析不出 / 调用失败）：回退成 `new`，照常写卡；失败原因进 `decisions.jsonl`。
- 记忆插件写失败：同上；条目编号不变，重试幂等。
- 原始账本写失败：只告警。原始账本坏了不该让对话失败。
- `DSH_HOME` 未设：卡片写入关闭（日志告警），链路其余部分照常。

## 配置

见 `cordis.patch.yml` 的注释。默认值：`historyMaxTurns: 3`、`historyMaxBytes: 16000`、
`maxTokens: 3000`、`card.gistMaxChars: 120`、`card.importance: 60`、`rooms.promptLimit: 40`、
`decide.enabled: true`、`decide.maxTokens: 200`、`decide.timeoutMs: 20000`。

## 测试

```sh
node tests/actmem-recap.test.mjs        # 插件整体：raw、判定接入、skip、回退
node tests/actmem-recap-cards.test.mjs  # 读模型与只读接口（含 skip 墓碑）
node tests/actmem-recap-decide.test.mjs # 判定器：解析、回退、打断轮
```

## 来源与许可

实现参考 OpenAI Codex 的 `/recap`（`codex-rs/tui/src/app/recap.rs`）的「只归纳人看得见的对话」这一条，
其余（双层输出、房间、编号、原始账本）是本仓库的。
