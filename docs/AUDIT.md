# 自检报告 · magpie-todeskai 0.10.0

对表 `dsh-plugin-dev`（接口约定基线 magpie 0.1.5560）+ 全量实测，逐项给结论。
凡标「实测」的都在这台机器上跑过，命令见文末。

---

## 一、结论速览

| 维度 | 结论 | 依据 |
|---|---|---|
| bug 是否都修了 | 能修的 14 个全修了，**0 个已知未修 bug** | §三 |
| 功能是否最全 | 上游能提供的都接了；**AI 对话以外的东西上游根本没开放** | §四 |
| 效率是否到极限 | 延迟侧已压到协议下限，**积分侧还剩一个大头**：思考 token | §五 |
| 协议是否最快 | 是。已跳过 `sessions.create`、复用 sessionKey，**没有更快的合法路径** | §六 |

一句话：**之前真正伤人的不是慢，是「余额见底还显示 0% 已用」导致 magpie 一直往死账号上打。**

---

## 二、接口约定合规（14 项）

| # | 要求 | 现状 |
|---|---|---|
| 1 | `loader` 用宿主注入的 `options.fetch` | ✅ `configureHttp({fetch: context?.fetch})`，不再摸 `globalThis.fetch` |
| 2 | 未登录也能出静态模型表 | ✅ 冒烟第 6/7 项 |
| 3 | 只有真认证失败才 401 | ✅ `401/403/200007/200009` 才 401，其余 502 |
| 4 | `capabilities.input/output` 五类布尔写全 | ✅ 两个方向都五类齐 |
| 5 | 不用死字段 `apiId` | ✅ 只用 `api.id` |
| 6 | `free` = 是否耗订阅额度 | ✅ 一律 `false`（按积分扣） |
| 7 | `used` 反映厂商真实消耗 | ✅ 按明细算，实测 97.53% |
| 8 | `maxConcurrency` 默认可信 | ✅ 实测并发 2 两轮都成功（3897ms） |
| 9 | POST 不重试 | ✅ 只读接口重试 |
| 10 | 长静默要有心跳 | ✅ SSE 每 10s `: keep-alive` |
| 11 | 不打包本机路径 / 真令牌 | ✅ `scripts/check.mjs` 扫 `index.mjs`+`src/` |
| 12 | `signIn` 不得单向棘轮 | ✅ 不返回 `signIn`（见 0.9.2） |
| 13 | `limit.context` 不知道就别编 | ✅ 填 0 |
| 14 | 模型能力不得谎报 | ✅ 见 §三 P0-4（`toolcall` 曾是假的） |

---

## 三、已修 bug（每条：现象 → 证据 → 修法）

### P0-1 用量恒报 `used: 0` → 空账号被当新账号全量路由

- 现象：余额 `remaining: 0` 时聊天回「余额不足」，但用量卡仍显示「0% 已用」，magpie 继续把请求路由过去
- 证据：路由命中后 `chat.send` → `余额不足`；同一账号修好后实测 `used: 97.53%（剩 84 / 共 3400）`，magpie UI 显示 `积分 98% (79 / 3,400 积分)`
- 修法：`windowsOf()` 由写死 `used: 0` 改为按明细 `(total-remaining)/total`

### P0-2 静态模型表全是上游已不认的死 id

- 现象：在线目录一失败，用户选的模型全是 404
- 证据：旧表 `glm-5v-turbo-32`/`qwen-3.5-plus`/`kimi-k2.5`/`doubao-2.0-pro`/`minimax-m2.7`/`doubao-2.0-lite`/`step-3.5-flash`；`/aiApi/models/available` 实际只有 7 个：`deepseek-v4.1-flash` `glm-5.3-flash` `qwen3.8-flash` `step-5-preview` `glm-5v-turbo` `kimi-k2.7-code` `kimi-k3.1-pro`
- 修法：兜底表换成实存 7 个；`providers.json` 的 `pickedFrom` 已同步为 7 个

### P0-3 `capabilities.output` 只写 `text`

缺项被当成「厂商未表态」→ 回退 models.dev 投票。已补五类布尔。

### P0-4 所有模型都声明 `toolcall: true`，但上游根本没有工具调用

- 现象：插件声明支持工具，而 `chat.send` 根本不收 `tools`；`variants`（low/medium/high 思考强度）也一样是空头承诺
- 证据（本次实测）：`chat.send` 带 `tools` → `{"ok":false,"error":{"code":"INVALID_REQUEST","message":"invalid chat.send params: at root: unexpected property 'tools'"}}`；`final` 帧只有 `runId,sessionKey,seq,state,message`，没有 model/usage 字段
- 修法：`tool_call: false` + `capabilities.toolcall: false`，删掉 `variants`；`check.mjs`/单测钉死这三条，防止后人「顺手打开」
- ⚠ **残留**：网关 `/v1/models` 里仍然回 `tool_call: true`、`reasoning_levels:[low,medium,high]`、`context_length: 1000000`——这是 **magpie 自己按 `@ai-sdk/openai-compatible` 适配器给的默认值**，不是插件说的（见 §八）

### P1-1 会话复用是空转

- 现象：`sessions.create` 传进去的 key 被网关忽略（网关回 `agent:<uid>:<uuid>`），插件从不保存 → 每轮新会话、多一次 RPC、网关堆孤儿会话
- 证据：跳过 `sessions.create` 直投返回的 key，首字 **2124ms → 900ms**，整轮 **2405ms → 914ms**；端到端两轮 2937ms → 1542ms
- 修法：`rememberSessionKey` + 30 分钟 TTL（`SESSION_TTL_MS`）

### P1-2 `200009`（Client token is invalid or expired）落到 502

以前当「上游故障」→ 不刷新令牌、反复重试。现归 401 `SESSION_EXPIRED`。

### P1-3「余额不足」当 502

现归 402 `insufficient_quota`，不被当上游故障重试。

### P1-4 HTTP 不走宿主注入的 fetch

Bun 宿主启动时固化代理与 CA 环境（本机 `HTTPS_PROXY=127.0.0.1:7897` + 自签 CA），插件绕开它会在需要代理的机器上全体 502。已改 `configureHttp`。

### P2-1 SSE 无心跳

实测首字可能 6.7 秒（模型先思考），长静默会被中间层判死。已每 10s `: keep-alive`，并修掉心跳定时器在 `cancel()` 后泄漏。

### P2-2 用量卡文案错

`ToDesk AI · ToDesk AI`（无套餐名时重复拼接）、0/0 的空额度窗口。已去掉。

### P2-3 `auth.refreshLead` 缺失

到期前 6 小时主动交给宿主续期，而不是等 401 再救。

### P2-4 面板类死代码

`server/points.mjs`（11 KB，只有自己的测试引用）、`docs/panel.png`、`tests/server.test.mjs` 已删；`optionsExample` 里的 `pointsPort` 一并去掉。

---

## 四、功能覆盖：上游给了什么，插件就有什么

| 官网功能 | 插件 | 说明 |
|---|---|---|
| 7 个内置模型 + 倍率/智能分 | ✅ | 目录动态拉，`description` 里带 `消耗 ×0.46`～`×6.43` |
| 视觉多模态 | ✅ | 仅 `glm-5v-turbo` 声明 image/pdf，其余不冒充 |
| 签到 + 每日积分 | ✅ 开关 `auto_daily_signin` | 北京时间跨日自动，实测 `day:5, +100` |
| 任务领积分 | ✅ 开关 `auto_tasks` + 用量卡按钮 | 可自动的那部分 |
| 积分余额 / 消耗 | ✅ | 真实百分比 + 每日额度窗口 |
| 4 种登录（粘贴 / 客户端导入 / 手机号密码 / 微信扫码） | ✅ | 客户端导入直读本地磁盘令牌 |
| 自动续期 | ✅ | 先读客户端磁盘最新令牌，再退 `refresh_token` |
| **工具/函数调用** | ❌ 上游无 | `chat.send` 拒收 `tools`（§三 P0-4） |
| **TTS / STT / realtime** | ❌ 上游无 | ToDesk AI 站点本身没有语音入口 |
| **图片/文件上传** | ❌ 上游无 | 网页端上传走别的服务，`openclaw` 协议没有附件参数 |
| **联网搜索 / 深度研究的独立通道** | ❌ | 网页端「智能体」在网关侧，插件拿不到 |
| 17 个必须真人的任务 | ❌ 设计如此 | 首次注册、绑定设备、创建计划任务等 |

**判定**：AI 对话这条链路已经做满；剩下 4 项不是没做，是上游 `wss://ai.todeskai.com/api/openclaw` 协议里没有对应参数（`chat.send` 是严格 schema，多一个字段整条被拒——这既是限制也是证据）。

---

## 五、效率

### 延迟（实测，2026-12-10）

| 环节 | 耗时 |
|---|---|
| WS 建连 | 65–97 ms |
| `connect` 握手 ack | 96–136 ms |
| `sessions.create` | +62 ms（已省） |
| 冷启动首字 | 1604–2124 ms |
| 复用 sessionKey 首字 | 803–900 ms |
| 短答整轮 | 1732–2937 ms |
| 124 字回答 | 30 帧，首 delta 6680 ms，总 7178 ms |

**结论**：延迟的大头是模型思考，不是协议。124 字那次 6.7 秒首字里，协议开销只占 ~1 秒。要再快只能换模型（`qwen3.8-flash` 最快），协议侧没有余量了。

### 积分（真正还能省的地方）

- 倍率跨度 **14 倍**（`qwen3.8-flash ×0.46` ↔ `kimi-k3.1-pro ×6.43`）
- 实测同一句「1+1 等于几」：`qwen3.8-flash` 4 积分 / `kimi-k3.1-pro` 6 积分；而一个带长思考的探针轮直接吃掉 ~26 积分
- **思考 token 是最大成本项**，且上游没有关闭开关（`chat.send` 没有 reasoning 参数）→ 只能靠「选便宜模型 + 短 prompt」省
- token 计数是**估算**：`final` 帧不返回 usage/model，插件只能按文本长度估。要精确只能读余额差

### 并发

`maxConcurrency: 2`，实测两轮并发同时成功（3897ms），没有 ECONNRESET。

---

## 六、协议：已经是这条路的下限

```
WS wss://ai.todeskai.com/api/openclaw?token=
 → connect{min/maxProtocol:3, client:{id:"webchat-ui",mode:"webchat"}, auth:{token}}
 → sessions.create{key}          ← 返回 agent:<uid>:<uuid>（key 被忽略）
 → chat.send{sessionKey, idempotencyKey, message, model}
 → event:chat{state:"delta", deltaText} … {state:"final", message.content:[blocks]}
```

- 已砍掉每轮的 `sessions.create`（-62ms RPC，首字 -1.2s）
- 已确认 `final.message.content` 是**块数组**不是字符串（`[{type:"thinking"},{type:"text"}]`）
- 已确认网关**不保留历史**：复用 sessionKey 时模型仍回 «This is a fresh session»，所以历史只能自己带（`maxHistory` 截断纯粹是成本控制）
- 严格 schema：`tools`/未知字段一律 `INVALID_REQUEST`
- 没有 HTTP 对话端点，`/aiApi/v1/chat/completions` 由插件自己合成（OpenAI 兼容形状）

---

## 七、验证命令

```powershell
$node='D:\DSH NEXT\Harness\dsh-home\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe'
cd 'D:\DSH NEXT\Harness\workspace\default-workspace\magpie-todeskai'
& $node --test          # 103 通过 / 0 失败
& $node scripts\check.mjs   # 79 通过 / 0 失败
& $node tools\smoke.mjs     # 11/11 通过
magpie quota refresh todeskai
magpie providers | Select-String ToDesk
```

---

## 八、宿主侧默认值（插件改不动，但必须知道）

`GET /v1/models`（网关）里 `todeskai/*` 每条都带着这些**插件没写过**的字段：

| 字段 | 网关给的 | 真相 |
|---|---|---|
| `tool_call` | `true` | 上游没有工具调用（§三 P0-4）。magpie 按 `api.npm = @ai-sdk/openai-compatible` 判定，插件的 `capabilities.toolcall:false` 在目录出口被覆盖 |
| `reasoning_levels` | `low/medium/high` | 上游没有思考强度参数，`chat.send` 会拒收未知字段 |
| `context_length` / `max_input_tokens` | `1000000` | 上游不公开上下文长度；插件按约定填 `limit.context: 0`，宿主把 0 当「未知」补成 1M |
| `pricing` | 每百万 token 级的小数 | 插件 `cost` 全 0（ToDesk 按积分计费，不是美元），宿主仍按适配器默认价填了一份 |

结论：**这四项不是插件能修的**，是 magpie 给所有 openai-compatible 提供者的兜底。要正确只能等上游公开上下文长度 / 工具协议。
实际影响：agent 会以为能收 1M 上下文、能用工具；后者因为插件把 `tools` 丢掉，表现为「模型不调工具」，不会报错。
---

## 九、第二轮自检（0.11.0）：逐行排查 + 离线对抗测试

第一轮（§三）修的是「功能会不会用错」，这轮换了查法：把每个 `src/*.mjs` 从头读到尾，专门找
**「静默错误」**——不报错、但结果不对的那一类。全部用例都是离线 mock，**0 次上游付费调用**。

### 9.1 这轮抓到的 bug（全在 0.11.0 修掉）

| # | 级别 | 现象 | 根因 | 修法 |
|---|---|---|---|---|
| 1 | P0 | 网关卡在发 body 时请求永久挂住 | `clearTimeout` 在 `fetch()` 返回时就执行，`response.text()` 之后无超时守卫 | 超时覆盖到 body 读完，`finally` 收定时器 |
| 2 | P0 | 上游回「好了」，插件给空字符串 | `final` 帧 `message.content` 是 `[{type:"thinking"},{type:"text"}]` 块数组，旧代码只认字符串 | 新增 `textOfChatEvent()`，字符串 / 块数组 / `message.text` 三种都认 |
| 3 | P0 | 余额不足时刷对话任务白刷 30 次 | `ensureConversations` 只看错误文本，402 也继续 | 402 / 余额不足立刻停，`stopReason: "余额不足，已停止刷对话"` |
| 4 | P1 | 只有 refresh 的账号被反复标成掉登录 | `credentialOf` 把 `auth.refresh` 当 access token | refresh-only → 401 需要登录，零请求 |
| 5 | P1 | 余额 0 的账号显示「0% 已用」 | `remaining === null` 时 `percentUsed` 返回 0 | 未知就不给 `used`，显示「共 N 积分」 |
| 6 | P1 | 贴图「成功」但模型看不见 | 模型条目声明 image/pdf/attachment，压平过程丢图 | 全模型 `attachment:false`；带图直接 400 点名块类型 |
| 7 | P1 | 改插件选项不生效 | 工厂执行一次，`settings` 是快照 | 每请求 `optionsOf(rawOptions)` |
| 8 | P1 | 关掉自动签到照样签到 | `options.auto_daily_signin === false` 只认布尔，`"false"`/`"0"` 当没设 | `flagOf()` 归一 |
| 9 | P1 | 签到失败显示「今日已签到」 | 业务错误被当成「已签到」 | 原文透出 `签到失败：…` |
| 24 | P1 | 签到全失败也报 `done`，当天不再重试 | 只按有没有 notes 判结果 | 全失败返回 `failed` |
| 10 | P1 | 签到积分凭空 `+100` | 上游没报分时本地硬编码 | 只有上游给数字才显示 |
| 11 | P1 | 每日积分失败显示「已领过」 | 同上 | 如实报错 |
| 12 | P1 | 任务进度总是 `/2600` | 写死 | 用 `report.total` |
| 13 | P1 | 上游目录一挂，provider 整个报错 | `provider.models` 无兜底 | try/catch 回落 7 个内置模型 |
| 14 | P2 | 浏览器登录丢 refresh_token | 只精确匹配 `Refresh-Token`，AI 侧是 `-AI` | 两套键名 + 宽松匹配 |
| 15 | P2 | 浏览器登录读不到令牌、一直超时 | `return {...}` 在 Promise 执行器里被丢弃 | 改 `resolve(...)` |
| 16 | P2 | 登录要用户开 F12 抄代码 | 「浏览器登录」实为控制台复制 | 换成真浏览器登录（独立 profile + 自动读令牌） |
| 17 | P2 | 内存扫描最长冻住宿主 180 秒 | `execFileSync` 阻塞事件循环 | 全改异步 `execFile` + `signal` |
| 18 | P2 | 客户端路径写死 `D:\todeskai` | 硬编码 | 按盘符枚举 + Program Files + LOCALAPPDATA |
| 19 | P2 | 429 不带 `retry-after`、error.type 全是 upstream_error | `errorResponse` 丢字段 | 429 带 60 秒，type 按状态码映射 |
| 20 | P2 | 上传文件绕过宿主 fetch | 用了全局 `fetch` | 改 `httpFetch()` |
| 21 | P2 | 余额不足判定正则有两份 | 复制粘贴 | `src/http.mjs` 单点 |
| 22 | P3 | 注释说「网关保留上下文」 | 过期 | 改成「网关不保留」 |
| 23 | P3 | user-agent 写死客户端版本 | 硬编码 | 读 `package.json` |

### 9.2 这轮**查过并确认没问题**的地方（不是没看，是看了结论对）

- LevelDB 记录头的 varint / CRC32C 掩码 / `internal key` 长度（`keyLength` 已含 8 字节 trailer，不能再 +8）
- `.log` 尾部半条记录（WriteBatch 撕裂）→ 按文件尾处理，不抛错
- 二进制直扫 JWT 的 `maxGap=120`：实测客户端 v3.2.3 的键值间隔在 20 字节以内
- SSE 分帧：`data:` 多行、`[DONE]`、心跳、`event:` 字段、CRLF/LF 混用
- 并发两路对话（`sessionKey` 各建各的，实测 3897 ms 两路都成功）
- 取消（`signal.abort`）时上游 socket 会被关掉，不会留连接
- `usage.mjs` 的窗口计算（5 小时窗口 / 7 天窗口 / 无窗口）

### 9.3 门禁（可复跑）

```powershell
& $node --test        # 103 通过 / 0 失败
& $node scripts\check.mjs   # 79 通过 / 0 失败
& $node tools\smoke.mjs     # 11/11 通过
```

### 9.4 仍然改不动的（宿主 / 上游限制，别当 bug 报）

见 §八（`tool_call` 被宿主覆盖、`context_length` 补成 1M、`pricing` 兜底、`reasoning_levels` 假的）。
新增一条：**没有任何图片/文件输入通道**——上游 `chat.send` 的 `message` 是单一字符串，这不是配置问题。

> ⚠ 0.12.0 更新：§八 / §9.4 里「context_length / pricing / reasoning_levels 改不动」已被路径 A 推翻，见 §十。
> 仍然改不动的只剩 `tool_call`（宿主适配器默认 `true`）与图片/文件通道。

## 十、路径 A（0.12.0）：目录元数据覆盖的根因与脱开方法

### 10.1 根因（2026-12-10 实测，推翻 §八 的「宿主兜底」说法）

- 网关 `GET /v1/models` 的假值**按模型各不相同**，不是统一兜底：deepseek-v4.1-flash / kimi-k3.1-pro `context_length=1048576`，glm-5.3-flash / qwen3.8-flash / step-5-preview `1000000`，glm-5v-turbo `202752`，kimi-k2.7-code `262144`；pricing 也逐模型不同（`0.00000015` / `0.000000113` / …）。
- 这些值与 `C:\Users\<user>\.cache\magpie\models.json`、`labs.json`（models.dev 目录缓存，键形如 `zhipuai/glm-5v-turbo`）一致；`providers-state.json` 里能看到合并产物：`merge:"tds-deepseek-v4-1-flash"`、`maker:"deepseek-color"`、`context:1048576`、`list:{input:0.15,…}`。
- 插件缓存 `plugin-providers.json` 始终是诚实值（`context:0`、`image:false`）。⇒ 覆盖发生在**宿主目录出口**，按模型 id 的家族/后缀匹配内置目录，插件声明改不动它。

### 10.2 脱开方法（实测三轮）

| 暴露 id 形态 | 网关 context_length / pricing / reasoning_levels | 结论 |
|---|---|---|
| 裸上游 id（0.11.0） | 1048576 / 0.00000015 / [low,high,max] | 命中内置目录 |
| `tds-` + 上游 id | 同上，一字不差 | **前缀不参与匹配键，无效** |
| `tds-` + 单横线→双横线 | `null` / `null` / `[]`†，且 `reasoning:true`、`modalities.input:["text"]` | 脱开目录键，插件声明生效 |

† 表中 null 是 PowerShell 投影；原始 JSON 实际**省略** context_length / pricing 字段，见 10.3。

编码可无损还原：`upstreamIdOf()` 剥 `tds-` 后把 `--` 折回 `-`；`api.id` 保留上游真实 id；`chat.send.model` 与 `sessionKeyFor` 都用还原后的上游 id（`tests/chat.test.mjs` 有回归）。旧客户端直发上游 id 原样兼容。

### 10.3 修复后实测（2026-12-10 23:57，`GET /v1/models`，Bearer lanKey）

7 个 `todeskai/tds-*--*` 模型全部：省略 `context_length`、`max_input_tokens`、`pricing`，`reasoning_levels:[]`、`reasoning:true`、`modalities.input:["text"]`。前述表格的 null 是 PowerShell Select-Object 对缺失字段的投影，原始 JSON 实际省略字段。
残留：`tool_call:true`（宿主 `toolcall: m.tool_call ?? true` 的适配器默认，插件声明 `false` 也压不住）；插件不转发 tools，上游 `chat.send` 拒收 tools，agent 侧别指望工具调用。

### 10.4 门禁（0.12.0）

```powershell
& $node --test              # 105 通过 / 0 失败
& $node scripts\check.mjs   # 86 通过 / 0 失败
& $node tools\smoke.mjs     # 11/11 通过
```

### 10.5 客户端迁移

模型名从 `todeskai/<上游id>` 换成 `todeskai/tds-<双横线编码>`（对照表见 README「模型与消耗倍率」）。
换 id 后需重新选择暴露模型：`magpie provider models todeskai tds-deepseek--v4.1--flash …`（7 个），再 `magpie provider on todeskai`；旧选择列表里的裸 id 已不在目录中，会显示 0 of 7。

## 十一、第三轮全面自检（0.13.0，2026-12-11）

方法：两路独立只读审查（认证/任务链路、转发/流式链路）+ 主会话逐行复核；每条候选先取代码证据再修，不盲改。
门禁：128 测试 / 88 契约断言 / 11 冒烟全绿（WS 替身 + fetch stub；smoke 离线段不再打真实上游）。网关活体验证：/v1/models 7/7 诚实；空 messages+stream:true → 400 JSON（两阶段生效）；未知模型探针实测上游照跑默认模型（in=159/out=29，usage.jsonl route 1796907378838）→ 据此新增发送前目录校验 404。

### 11.1 确认并修复（23 处）

| # | 级别 | 位置 | 现象 | 修法 |
|---|---|---|---|---|
| 1 | P1 | index.mjs import | refresh 路①漏 import readFromClientDisk，ReferenceError 被吞，跟随客户端新令牌从不生效 | 补 import + 磁盘路测试 + check 静态断言 |
| 2 | P1 | index.mjs 流式 | 先吐 role 帧再 await，上游错误吞成 200 SSE（假成功/无 failover） | 两阶段流：首字节前失败返回真实状态码 |
| 3 | P1 | http.mjs body | response.text().catch(()=>"") 把卡死 body 当成功；null user 也 verified | 读失败抛错；499/504/仅 GET retryable |
| 4 | P1 | chat.mjs res | 真鉴权失败只映射 402/502，宿主不续期 | isAuthMessage → 401；限流文本 → 429 |
| 5 | P1 | http.mjs 状态 | 403→401 打死账号；404/400→502 重试风暴 | 4xx 原样透传，5xx 归 502 |
| 6 | P1 | usage.mjs daily | 只知总量时 used:0，用尽账号被当新账号 | dailyLeft null 省略 used |
| 7 | P1 | index.mjs refresh② | 换新后先 fetchUser，失败 throw 丢新 refresh_token | 换新即落库，昵称降级 |
| 8 | P1 | browser.mjs reg | execFileSync 21 次×8s 冻宿主（0.11 漏改路） | 异步 execFile + 路径短路 + 缓存 |
| 9 | P1 | browser.mjs CDP | close 不 reject pending、send 无超时 → 登录假死 | rejectAll + 15s 每调用超时 |
| 10 | P1 | client.mjs 磁盘 | 取最旧 JWT / 旧 log 优先 → 拿已轮换旧令牌 | 取最后匹配 + mtime 降序 |
| 11 | P2 | index.mjs stream | 省略 stream 默认流式（OpenAI 语义反） | body.stream === true；缺 model 400 |
| 12 | P2 | index.mjs 流式空 | 空正文 stop+[DONE] 假成功 | 502 同非流式口径 |
| 13 | P2 | chat.mjs close | 半截回答伪装 stop | truncated → finish_reason length |
| 14 | P2 | chat.mjs 双流 | agent→chat 推两遍；includes 去重吞思考 | 累计前缀去重 |
| 15 | P2 | chat.mjs 缓存 | 键仅 sessionId，跨账号串会话 | token 指纹 + 200 上限 |
| 16 | P2 | options.mjs | maxHistory ""→0 静默丢历史 | 空值回落 6 |
| 17 | P2 | credential.mjs | 无 token JSON 照收；query + 解成空格；仅 refresh 照收 | 三处形状拒绝/保 + |
| 18 | P2 | automation.mjs | 上传无超时、200 业务码假成功 | 60s 超时 + 归一；checkin/action 6 轮上限 |
| 19 | P2 | errors/http 429 | 错误体无余额命中词 → 指数 again | 补命中词 + retry-after |
| 20 | P2 | index.mjs 目录 | 无 TTL/inflight；兜底无 fellBack 标记 | 10min/30s + inflight + Symbol 标记 |
| 21 | P2 | index.mjs checkin | success:false 报已签到；漏 points_granted | 计 failures；补字段 |
| 22 | P2 | tools/check/smoke | 打印真令牌前缀；卫生断言恒真；离线冒烟打上游 | maskToken；条件 ok；fetch stub |
| 23 | P1 | index.mjs 目录校验 | 未知模型 id 上游不拒收、照跑默认模型扣错钱（活体实测） | 发送前对照目录 404 model_not_found；裸旧 id 归一兼容 |

### 11.2 审查提出但判定不改（记录理由）

- usage 全接口失败返回空窗口无 error：刻意不标 signIn（magpie #6078 棘轮），窗口空≠账号失效。
- options「每请求现读」读的是工厂快照：宿主是否原地 mutate 未活体证实，checkin 走 extra.input 已是活读；不改装配语义。
- 上游 id 若未来以 tds- 开头会被裸兼容路误剥：当前 7 id 无此形状，编码单射可逆已锁测试。
- launcher 父进程先退时 child.kill 打不到真浏览器：窗口残留属体验问题，profile 删除已 unref 延迟重试，不动进程树语义。

### 11.3 门禁（0.13.0）

```powershell
& $node --test              # 127 通过 / 0 失败
& $node scripts\check.mjs   # 88 通过 / 0 失败
& $node tools\smoke.mjs     # 11/11 通过（离线段真离线）
```

---

## 十二、第四轮全面自检（0.14.0，2026-12-11）

口径：工作树实况（HEAD 9ffb7b7 + 未提交热修）。两路独立审查子代理（登录/凭据路、中继/流路）+ 逐行复核 + 本地 WS/HTTP 替身探针；**零 chat.send 付费调用**，活体仅免费接口。修 28 处确认 bug（含 2 处第三轮回归）+ 2 处测试假绿；清单见 CHANGELOG 0.14.0。

### 12.1 本轮最重的两个

- **reasoning-only 流式假成功**（第三轮修复不完整）：`runOpenClawChat` 的 promise 有 2 个微任务 adoption 延迟，thinking delta 同步赢下首字节 race 时 `earlyTurn` 仍为 null，流外空正文守卫被绕过 → 200 + `stop` + usage(completion_tokens:1) + [DONE]。探针 dump 实证。修：空正文判定移进流内。连带发现 `index.mjs` 从未 import `TodeskError`，新守卫抛 ReferenceError 被 catch 吞成错误帧文案「TodeskError is not defined」——探针第二次 dump 才暴露，静态断言已锁 import。
- **第三轮回归 findBrowser**：改 async 后 index / browser.mjs 默认参数 / browser-probe 三处仍同步调用 → `spawn(Promise)` ERR_INVALID_ARG_TYPE，浏览器登录路静默坏。登录路子代理用坏路径探针独立确认。

### 12.2 审查提出但判定不改（记录理由）

- 登录 callback 不把宿主 signal 传进 importFromClient / openLoginAndReadToken / waitForClientToken：magpie callback 契约是否给 signal 未活体证实；盲接可能改变取消语义。留观察。
- findPageTarget 用裸 fetch 而非注入 fetch：CDP 端点是本机 loopback，注入 stub 反而会让离线测试误连；保持裸 fetch + 单次超时。
- 跨 log 的 token/refresh 配对：readFromClientDisk 按 log 逐份取，source 已跟 token 走；跨 log 混配需要上游实测形状支持，暂无。
- refreshAccessToken 拿过期 accessToken 当 Authorization：上游 refresh 接口实测接受（第三轮活体），不改。
- delta 增量 vs 累计：docs/protocol.md 与全部 fixture 均增量语义；若某模型改发累计全文会滚雪球，无实测形状，留观察。
- 首字节前无心跳：两阶段设计固有代价，空窗由 idleTimeoutMs 兜底；长思考轮可能被中间代理掐断（表现为断连，非数据损坏）。README 已注明。
- usage 估算无 estimated 标记：上游 final 无 usage 字段，估算是唯一选择；零正文路已被空正文守卫堵死，不再报 completion_tokens:1 的假 usage。
- 403 状态码透传正确，type 已改 invalid_request_error；宿主是否按 body type 分类未查证，改 type 是保守方向。

### 12.3 测试假绿修正

- round3「CDP socket 关闭 reject」原先断言 /关闭|超时/，实际走 15s 超时兜底（探针实测 15002ms）；现断言 /关闭/ 且 <1s。
- WS 替身事件与 chat.send ack 同微任务队列 → runId 登记晚于事件，相关性过滤测不到；事件改宏任务（与真实网关帧序一致）。
- 目录缓存跨用例污染：加 `_internal.resetCatalogCache()` 隔离口；round4 模块级装离线目录 stub，chat 用例不再偷打真实上游。

### 12.4 门禁（0.14.0）

```powershell
& $node --test              # 148 通过 / 0 失败
& $node scripts\check.mjs   # 98 通过 / 0 失败
& $node tools\smoke.mjs     # 11/11 通过
```

---

## 十三、第五轮全面自检（0.15.0，2026-12-11）

方法同第四轮：两路独立只读审查子代理（入口/鉴权/计费路、流/凭据/浏览器路）+ 主线逐行复核 + 本地替身探针（假 leveldb、WS 替身、封网 fetch stub），零付费 chat.send。基线 HEAD 0b93ab2 复核绿（round3+round4 31/31、smoke 11/11、check 98/0）。

### 13.1 确认并修复（23 处代码 + 4 处测试卫生）

P1：refresh 路①闸序（resolve 先消耗 refresh 轮换、闸却比过期盘令牌 exp → 好凭据被丢弃、路②拿已作废旧 refresh 必 200007 → 账号判死；探针实证 R1 被用两次）；磁盘身份闸缺 uid 全开 → 跨账号静默换凭据（探针实证 meta.uid 缺失 + 盘 uid=2 → followed=true）。

P2：isAuthMessage 第四轮收紧删裸 unauthorized/invalid-or-expired（回归）；模型级拒绝 502→403+model_not_allowed；shouldFollowDisk 严格 > 让不透明令牌永不跟随（回归）；credential query 值吞 #fragment 与 query+fragment 并存丢 fragment 令牌；leveldb JWT 尾巴吃下一记录字节（varint 0x32='2'、'_'、'.'）；chat.send→ack 窗口别轮 final 抢答；catalogFor 自身超时被 http 转 TodeskError499 绕过「不写失败缓存」守卫（探针实证 15002ms 后 live 独有模型 404）；工厂 configureHttp(undefined) 清 stub 致离线用例真出网；交换路 200+null 记 verified；200006 归 502 宿主永不续期；daily 裸「重复」把节流文案记已领。

P3：automation 401 早停；browser-probe spawn error 未接 + profile 泄漏；browser cleanup 短命进程泄漏 profile；CDP CLOSING 未识别；smoke --live 双计数；signin 嵌套 points；usage 三路钳；balance.change 真扣费被丢 + token 估算无口径；注入 fetch 的 TodeskError 被重包 502；isCreditShortage 裸 insufficient 过宽。

测试卫生：round3/round4 模块级离线 stub + beforeEach 清缓存；round4 超时用例补真覆盖；hooks 断言收紧 done/credit undefined；auth-state 适配身份闸 + 跨账号负例；client-jwt fixture 改 43 字符真 HS256 签名长度。

### 13.2 怀疑但未动（证据不足，留缺口）

- 双 thinking 流（chat+agent）同段思考可能双计 thinkingTotal；累计 delta 快照若上游改发全量会双计 chatText；final 比 agent 已推前缀短时丢尾——三者都缺上游真实帧序实测，现有前缀去重是保守兜底。
- tombstone 守卫只认 ToDesk-Token/Refresh-Token 两键名（id_token 邻接未覆盖）；last-match 回退在最新一条被守卫时拾旧令牌。
- isAuthMessage 排除任何含 model 的文案（真鉴权文案带 model 字样会漏）；"token expired"/"登录已过期" 措辞未覆盖（缺上游原话）。
- 登录回调不收 signal；findPageTarget 裸 fetch 无超时上限外的取消；跨 log 的 token/refresh 配对可能错代。
- `/aiApi/user/refresh_token/ack` 从未调用（轮换是否需 ack 落定缺实测）；successFromResolved 不带 expires（宿主是否依赖缺实测）；api.mjs refresh 用过期 accessToken 作 Authorization（上游接受，第三轮实测）。
- 首字节前无心跳（idleTimeoutMs 兜底，已文档化的取舍）。

### 13.3 门禁（0.15.0）

```powershell
& $node --test              # 163 通过 / 0 失败
& $node scripts\check.mjs   # 114 通过 / 0 失败
& $node tools\smoke.mjs     # 11/11 通过
```

## 十四、第六轮全面自检（0.16.0，2026-12-11）

方法与前几轮一致：两路**独立只读**审查子代理（`audit6-auth` 鉴权/续期/登录链路、`audit6-stream` 流式/WS/用量/浏览器/测试卫生）+ lead 逐行复核 + 本地替身探针。两路审查对仓库零写入；确认的 bug 逐个修复并配回归测试，疑而未证的机制一并加固后仍如实记入 14.4。

### 14.1 P2 级确认 bug（机制实证）

| 编号 | 问题 | 修复前实证 | 修复后实证 |
|---|---|---|---|
| P2-1 | cleanJwt 按解码长度剪签名，HS384/ES384/ES512（期望字节被 3 整除）在 4k+1 字符处解码长度已=3k 字节 → 永远残留 1 个污染字符；`SIG_BYTES` 缺实测客户端非标准 alg `HSb56`，真令牌从不剪枝 | 构造 HS384 签名 65 字符：解码长度 48 已=期望 → 残留 1 字符 | 按 `Math.ceil(expect*4/3)` 字符数剪：64 字符干净；HSb56 43 字符真宽不误剪（回归测试锁定三算法+HSb56） |
| P2-3 | `resolveLoginState` 过期链先轮换成功、最终 `verifyToken` 仍带 `allowRefresh:true` → 同链第二次 refresh POST | 替身计数：过期+refreshToken 输入 → refresh POST **2 次** | `refreshAttempted` 标志 → POST **1 次**，新凭据正常落库（回归测试锁定） |
| P2-4 | WS 路 429 错误体不带「余额不足/额度不足」命中词，HTTP 路有 → 宿主对 WS 限流走 failRate 指数重试 | WS event 429 → `err.message` 无积分提示 | 抽共享 `withCreditHint`，WS 的 event/ack.runError/res 三处统一补（回归测试锁定 message 含命中词且 status=429） |

### 14.2 P3 级确认 bug

- **gap 守卫（P3-1）**：`extractJwtNearKey` 的键↔JWT 间隙若夹别的键名/origin（`://`、`_https`）/≥4 可打印串，那是 tombstone 邻接别站/别键的值，旧逻辑照拾会把别站令牌当 ToDesk。回归：夹 `_https://other.example` 间隙 → 拾不到；合法 trailer 字节 → 正常抠出。
- **fragment 剥令牌（P3-2 改判）**：`#access_token=JWT?state=s` 被 `replace(/^[^?#]*[?#]/,"")` 整段剥掉丢令牌。fragment 模式只剥开头 `?`，piece 切第一个 `[?#]`。回归：两种 `#access_token=…?…`/`…#…` 形态 token 值完整。
- **isCreditShortage 英文宽写法（P3-2）**：`Insufficient account balance` 等漏判 → 改 `insufficient\s+(?:\w+\s+){0,2}(credit|balance|quota|funds)`（回归锁定）。
- **刷对话 429 判序（P3）**：429 文案夹「余额不足」时先判限流停（语义优先），停止原因改「上游限流」。
- **browser 清理（P3-3）**：成功路径先 CDP `Browser.close` 再 `rmSync` 临时 profile，重试定时器 `unref`。
- **findBrowser（P3-4）**：探不到浏览器时不再缓存 `""`，后装浏览器无需重载插件。
- **outerSignal 监听器（P3-6）**：网关入口 abort 转发具名化，`runTurn` 的 `finally` 移除，不再跨请求累积。
- **测试卫生（P3-8）**：`client-jwt.test.mjs` 内嵌的真实客户端 JWT 与写死本机路径换成形状对齐（HSb56/43 字符签名）的合成令牌 + `LOCALAPPDATA` 拼装路径，仓库不再带真实令牌。

### 14.3 怀疑项收敛（机制已证、真实触发未证，加固后如实记录）

- **pickId 展示名兜底**：目录项缺全部 id 字段时旧逻辑拿 `name`（展示名）当上游 id 发出；上游对未知 id 不拒收、照跑默认模型并扣它的积分。改为宁可不收（回落静态表）。回归：仅带 `display_name/name` 的项不入目录，带 `modelId` 的正常入。
- **注入 fetch 吞取消死等**：注入 fetch 不认 signal 时超时 Promise 永挂。加超时赛跑兜底：`Promise.race([fetch+text, 吞取消 DOMException])` → 504 落定，输赛跑的 rejection 不产生 unhandledRejection。回归：永不 settle 的注入 fetch 在 timeoutMs 后抛 504，不挂死。

### 14.4 仍留的已知取舍 / 疑点（未再扩大改动）

- preAck 无 runId 的 delta/agent 帧放行靠 final 全文兜底纠正（丢残留比抢答安全，属设计取舍）。
- `isAuthMessage` 对含 model 上下文的真鉴权文案仍有漏判面；balance.change 无 runId 字段、final 短于流式前缀、刷新用过期 accessToken 作 Authorization、`/refresh_token/ack` 从不调用——机制已证、真实触发未实测，维持文档化。
- 磁盘跟随路②（客户端自己续期）失败时的重试节奏未加指数退避（上游无重试语义要求，保持原样）。

### 14.5 门禁（0.16.0）

```powershell
& $node --test              # 188 通过 / 0 失败（第六轮 +10 回归）
& $node scripts\check.mjs   # 120 通过 / 0 失败（第六轮 +7 断言）
& $node tools\smoke.mjs     # 11/11 通过
```

另：全仓扫描无 U+FFFD 乱码残留（本轮修复的两处注释乱码已修正）。

## 十五、第七轮全面自检（0.17.0，2026-12-11）

方法同前：两路**独立只读**审查子代理（`audit7-core` 转发/流式/用量/入口、`audit7-login` 登录/凭据/客户端/浏览器）+ lead 逐行复核 + 本地替身探针。审查期间 lead 的热修并发落盘，两路均对**当前工作树/HEAD 快照**取证并声明基线；确认项逐个修复配回归，疑而未证的机制加固后如实记入 15.4。零付费上游调用。

### 15.1 lead 逐行复核确认（L-1…L-6，全部带前后探针）

| 编号 | 问题 | 修复前 | 修复后 |
|---|---|---|---|
| L-1 | `http.request` 吞取消兜底的 hung 定时器（timeoutMs+100）完成后不清 | 请求 13ms 完成，进程滞留 389ms | finally 清 hungTimer，滞留 0ms |
| L-2 | `uploadFile` 无吞取消兜底，注入 fetch 不认 signal 即永挂 | timeoutMs=300 仍挂 >2000ms | race 兜底 412ms 落 504 |
| L-3 | `textOf` 只认 `type==="text"`，入口放行的 input_text/output_text 被丢 | turns=0 text="" | turns=1 text="你好\n世界" |
| L-4 | 浏览器收尾只 `child.kill()`（杀 launcher），真实浏览器孤儿 + profile EBUSY（2026-12-06 遗留 4 目录根因） | 无 Browser.close | 成功路 await CDP Browser.close（≤2.5s）再删档；失败路尽力发+重试 |
| L-5 | `refreshAccessToken` 并发双 POST（轮换不可逆） | 并发 posts=2 | 单飞 posts=1 同结果；落定即删不吞真重试 |
| L-6 | poll 链 setTimeout 收尾不清 | 收尾后白醒一次 | pollTimer 随 cleanup 清 |

### 15.2 login 路独立审查确认（L7-1…L7-8）

- **L7-1（P2）单飞继承首调用方 signal**：一方取消 abort 共享 POST，未取消方拿 499 而服务端可能已轮换 → 旧 refresh 重试必 200007/401 打死账号。共享 POST 只挂自身超时，调用方取消只 race 本地等待。探针：取消方 499、未取消方 fulfilled 拿新凭据、posts=1（回归锁定）。
- **L7-2（P2）跨 log 配对串账号**：B 的 refresh 压进 `.ldb`（只扫 `*.log`）扫不到，旧 log 的 A refresh 补位 → B_access+A_refresh；身份闸只验 access uid 放行。refresh 只认提供 token 的那份 log，宁缺毋串。探针：tokenIsB=true refreshIsForeignA=false refreshEmpty=true。
- **L7-3（P3）取消后孤儿 CDP 连接**：取消落在 findPageTarget 在途，cleanup 先跑（cdp=null），poll 恢复后建的连接再没人关。每个 await 后复查 settled。替身探针（假 launcher + 延迟 /json/list）：取消后孤儿连接 1 → 0。
- **L7-4（P2）daily/signin/upload 空信封假成功**：`{code:0,data:null}` 记 ok:true → magpie 当天记已完成不再重试。`claimConfirmed` 要正向积分/success/幂等已领文案；上传要 key/url/fileId/id。回归：data:null → ok:false / 502。
- **L7-5（P3）tasklist 会话号当 PID**：`"Console","1"` 被全局正则当 PID。按行锚定前两字段。探针：旧 546「PID」含 274 幻影 → 新 273 真 PID（余 1 为 System Idle Process 的真实 PID 0）。
- **L7-6（P3）waitForClientToken 取消等满 poll 周期**：sleep 与 abort race。探针：1501ms → 100ms。
- **L7-7（P3）单引号/反引号包裹令牌照收**：对称剥（回归三种包裹）。
- **L7-8（P3）client-jwt 真实客户端用例假绿**：断言在 try 内被 catch 空吞。断言移出 try，只吞读文件错误。

### 15.3 core 路独立审查确认（C7-1…C7-3）

- **C7-1（P2）usage 粘性 expired 误标**：本地 exp 已过但 refresh 可用时 usage 一律 `signIn:"expired"`（magpie #6078 粘性）→ 可续期账号被永久记「已退出」。第六轮只修了 catch 路 200006，本地短路路漏同款。改：有 refresh 的本地过期只报错 + note 等续期。回归：signIn undefined、note 含「续期」。
- **C7-2（P3）404 早退泄漏 abort 监听器**：监听器只在 runTurn finally 移除，未知模型 404 早退绕过（第六轮 P3-6 同款换入口）。404 return 前移除。回归：长命 signal 3 次 404 后 added===removed。
- **C7-3（P3）round4 idle 用例假绿**：timeoutMs=5000 与 idleWatch 首 tick 同刻，totalTimer 先触发；变异删 idleWatch 仍全绿。改 timeoutMs=12000 + 新增无输出 idle 504 文案用例锁分支本身。

### 15.4 怀疑项收敛与仍留疑点

加固（机制已证、真实触发未证）：**B1** chat.send 失败清缓存会话键（死键不持续 502 到 TTL）；**B2** 部分键 extra.input 与 rawOptions 合并（不整份遮蔽用户显式关的开关）；**B4** final 只收文本块（tool_result/image 的 .text 不混进正文）；Browser.close 赛跑 graceTimer 赢定清理；内存扫描 `RegionSize<=0` break。

仍留文档化（未扩大改动）：balance.change 晚于 final 即丢（succeed 即关 socket，真实先后未实测）；checkin+action 同账号并发无防重入锁（跨账号隔离已实证正常）；scanClientMemory 异常路临时目录 EBUSY 泄漏与 maxBuffer 128MB 上限（需真客户端复现）；`.ldb` 不扫（L7-2 已用同 log 配对兜住串账号面）；第六轮 §14.4 各取舍维持。

测试卫生：round6 身份闸用例原 stub 对 diskB 回 401 → 闸没被走到（空转），改回合法 uid 1002 并断言校验确实发生；3 个 checkin 旧用例的 daily 空信封 stub 改为真实形状（旧 stub 编码的正是 L7-4 假成功）。

### 15.5 门禁（0.17.0）

```powershell
& $node --test              # 204 通过 / 0 失败（第七轮 +16 回归）
& $node scripts\check.mjs   # 145 通过 / 0 失败（第七轮 +25 断言）
& $node tools\smoke.mjs     # 11/11 通过
```

另：全仓 U+FFFD 扫描 clean（本轮自产注释乱码 3 处已修）。
