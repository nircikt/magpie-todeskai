# magpie-todeskai

把 **ToDesk AI**（[todeskai.com](https://www.todeskai.com/)）接进 magpie / opencode 的供应商插件：一个账号令牌，7 个内置模型就能在任意 OpenAI 兼容客户端里用；同时把官网的积分、会员、拼团、邀请和功能清单做成一块面板。

```bash
magpie plugin add github:nircikt/magpie-todeskai
magpie provider on todeskai
magpie plugin login todeskai        # 粘一条访问令牌
```

## 全部操作都在 magpie 原生界面里（没有面板、不用复制命令）

插件只提供 hook，magpie 自己渲染成开关和按钮：

- **插件选项**（设置 → 插件 → ToDesk AI）：
  - `auto_daily_signin`（默认开）— 每个北京时间日自动签到 + 领每日积分
  - `auto_tasks`（默认关）— 顺带跑可自动完成的新手任务
- **用量卡**：积分窗口按真实消耗算比例（`剩余 84 / 共 3400 积分 · 97.5% 已用`），余额见底时 magpie 会把这个账号排到路由最后，而不是继续往死账号上打
- **「自动任务领积分」按钮**：Usage 页 / 托盘 / TUI / `magpie quota action todeskai auto-tasks` 都能点

## 模型与消耗倍率

模型目录来自账号级 `/aiApi/models/available`，拿不到才用静态兜底表。每个模型的 `description` 里带**消耗倍率**和智能分。

⚠ **0.15.0 自检修复**：refresh 不再「先消耗 refresh 轮换再比过期盘令牌」把账号判死；客户端登了别的账号（或任一边缺 uid）不再静默换凭据；粘贴 `?query#fragment` 混合回调不再丢/吞令牌；leveldb 直扫的 JWT 尾巴污染剪回真签名；chat.send→ack 窗口别轮回答不抢答；目录接口自身超时不再污染 30s 失败缓存；业务码 200006 交宿主续期；用量带真实积分增量 `credit_delta` 且 token 估算标明口径。详见 CHANGELOG 0.15.0 与 docs/AUDIT.md §十三。

⚠ **0.16.0 自检修复**：cleanJwt 按字符数剪签名（HS384/ES384/ES512 不再残留污染字符，补实测客户端非标准 alg HSb56）；磁盘跟随过期链只发一次 refresh POST（不再因二次 POST 必 200007 而断续期）；WS 路 429 补积分命中词（宿主不再把限流当指数重试打雪崩）；leveldb tombstone 不再拾别站令牌；粘贴 fragment 令牌不再被剥掉；`Insufficient account balance` 等英文余额写法识别；浏览器探针清理先关 CDP 再删档；findBrowser 不再缓存「找不到」；outerSignal 监听器随请求释放；目录项缺 id 不再拿展示名当上游 id；注入 fetch 吞取消时超时兜底 504。详见 CHANGELOG 0.16.0 与 docs/AUDIT.md §十四。

⚠ **0.17.0 自检修复**：http/上传的吞取消兜底定时器不再泄漏（短命进程不白活）；`input_text`/`output_text` 块不再被压平丢弃；浏览器收尾先 CDP `Browser.close` 再删 profile（不再留孤儿浏览器进程）；refresh 并发单飞且不继承调用方取消（轮换不被打断）；磁盘 refresh 只认同 log 配对（不跨账号串凭据）；签到/每日/上传空信封不再假成功；usage 对「过期但可续期」账号不标粘性 expired；未知模型 404 早退也释放 abort 监听器；死会话键失败即清；部分键选项合并而不整份遮蔽；final 只收文本块。详见 CHANGELOG 0.17.0 与 docs/AUDIT.md §十五。

⚠ **0.14.0 自检修复**：reasoning-only（只思考不说话）轮次流式不再 200+`stop` 假成功，改 SSE 错误帧 502；模型级/订阅级拒绝文案不再误判 401 打死账号；checkin 部分失败报 failed 让 magpie 当天重试（已领项幂等）；出过字后超时返回半截并标 `length`（与断线路一致）；429 透传上游 `Retry-After`。详见 CHANGELOG 0.14.0 与 docs/AUDIT.md §十二。

⚠ **0.13.0 行为变更（OpenAI 语义对齐）**：省略 `stream` 现在返回普通 JSON（要 SSE 请显式 `stream:true`）；缺 `model` 字段返回 400；**未知模型 id 返回 404**（实测上游对未知 id 不报错、照跑默认模型并扣它的积分，故发送前对照目录拒掉）；上游中途断线拿到的半截回答 `finish_reason` 为 `length`（不再伪装 `stop`）；流式请求在上游首字节前失败（鉴权/余额/限流）直接返回真实 HTTP 状态码，不再包成 200 SSE。magpie 网关自身总是带 `stream:true`，不受默认值变更影响。

⚠ **客户端用的模型 id 是 `tds-` 前缀 + 双横线编码**（0.12.0 起）：magpie 网关会按模型 id 的家族/后缀套内置 models.dev 目录，把 `context_length` / `pricing` / `reasoning_levels` 覆盖成目录值（实测**只加 `tds-` 前缀仍命中**）。把上游 id 的每个单横线写成双横线后脱开目录键，网关省略 `context_length` / `pricing`，并返回 `reasoning_levels:[]`（未知，而不是编造）。上游真实 id 保留在 `api.id`，对话时自动还原（双横线→单横线），旧客户端直发上游 id 也兼容。残留一项：网关 `tool_call` 仍是宿主适配器默认 `true`；插件不转发 tools（上游 `chat.send` 拒收），详见 [docs/AUDIT.md](docs/AUDIT.md)。

| 客户端模型 id | 上游 id | 倍率 | 智能分 |
|---|---|---|---|
| `tds-qwen3.8--flash` | `qwen3.8-flash` | ×0.46 | 40 |
| `tds-glm--5.3--flash` | `glm-5.3-flash` | ×0.68 | 42 |
| `tds-deepseek--v4.1--flash`（默认） | `deepseek-v4.1-flash` | ×1 | 45 |
| `tds-step--5--preview` | `step-5-preview` | ×1.91 | 44 |
| `tds-kimi--k2.7--code` | `kimi-k2.7-code` | ×3.52 | 26 |
| `tds-glm--5v--turbo` | `glm-5v-turbo` | ×4.36 | 23 |
| `tds-kimi--k3.1--pro` | `kimi-k3.1-pro` | ×6.43 | 55 |

同样一轮对话，选错模型能差 **14 倍**积分。

## 对话协议（为什么长这样）

`wss://ai.todeskai.com/api/openclaw?token=` 是唯一能对话的通道（HTTP 侧没有 chat 端点）。链路是 `connect`(protocol 3) → `sessions.create` → `chat.send`，流式帧 `chat{state:"delta",deltaText}` 到 `chat{state:"final"}`。

- **会话复用**：网关会忽略你传的 key，自己发 `agent:<uid>:<uuid>`。插件缓存这个返回值 30 分钟，下一轮直接投递、跳过 `sessions.create`——实测首字 **2124ms → 900ms**
- ⚠ 网关**不保留对话历史**，上下文得客户端自己带上（`maxHistory` 控制轮数，太长会重复扣积分）
- 首字可能 6–7 秒（模型先思考），所以 SSE 每 10 秒发 `: keep-alive`，避免中间层判死

## 原生签到开关

插件接了 magpie 官方的两个 hook，按钮直接出现在 magpie 自己的界面里——不需要面板、不需要敲命令：

1. **每日自动签到开关**：**设置 → 用量 → 插件** 里会出现「**ToDesk AI · 每日自动签到**」开关和「立即签到」按钮，样子和你截图里天翼 AI 那条一样。打开后 magpie 按北京时间每天自动签到 + 领每日积分。
2. **自动任务领积分按钮**：ToDesk AI 的**用量卡**上会出现「**自动任务领积分**」按钮（Usage 页 / 托盘面板 / TUI / `magpie quota action todeskai auto-tasks` 都能点）。点一下会跑上传图片/PDF、对话累积、领所有可领任务，完成后卡片上直接显示「**本次 +N 积分（1550→2600）**」，还会提示剩余需真人的任务数。

两个按钮都跑在账号自己的 scope 里，token 自动刷新也会正确保存。

## 积分自动化 · CLI 入口（备选）

```bash
cd "D:\DSH NEXT\Harness\workspace\default-workspace\magpie-todeskai"

# ① 自动签到（每日积分 + 签到）
node tools/auto-points.mjs --signin

# ② 自动化任务（上传图片/PDF → 对话累积 → 领所有可领任务）
node tools/auto-points.mjs                 # 全跑（含 30 次对话，约 1-2 分钟）
node tools/auto-points.mjs --no-grind      # 跳过对话累积，只做上传+直接领

# 查看进度
node tools/claim-tasks.mjs --list
```

**实测能自动完成的**（2600 分里已验证到账 1550）：
- `read_guide +200`、`set_workspace +100` — complete 接口直接给分
- `upload_image +100`、`upload_pdf +100` — `POST /aiApi/upload` 上传文件即触发
- `conversation_30 +300` — 建满 30 个会话对话（每次约 4 秒，会消耗少量积分）
- `first_conversation / install_skill / create_agent / use_agent / switch_model` — 客户端里真做过就自动完成

**无法自动化的**（6 项共 1050 分）：
- `create_schedule_task +200` — 定时任务 API 需内部权限，external user 被网关拒（`method not allowed for external user: cron.add`）
- `share_link_extract +150` — 需真从分享链接打开网页，track 打点不触发
- `multi_device_login +150`、`bind_chat_tool +150`、`clawbot_command +200`、`cross_device_file +200` — 需第二台设备或真人扫码

工具自动读客户端令牌，把能自动的都跑完，剩余的在输出里列出原因，不虚报。

## 它做了什么

| 能力 | 实现 |
|---|---|
| 对话 | 经 `wss://ai.todeskai.com/api/openclaw`（OpenClaw 网关）转发，SSE 流式输出，`reasoning` 也单独透出 |
| 模型目录 | 在线 `/aiApi/models/available`，认不出就回落实测的 7 个内置模型（见下）；目录接口挂了也回落，不让 provider 整个报错 |
| 用量 | `/aiApi/user/balance/summary` + `/users/me/quota` → 积分 / 额度窗口 |
| 站点口径 | 内置模型、功能清单、活动规则、会员与积分包价格、积分消耗，来自官网抓取（`siteSnapshot()`） |
| 无 key 也能装 | 没登录时模型列表用静态表，对话返回明确的「先登录」错误，不会静默失败 |

内置模型（`/aiApi/models/available` 实测存在，倍率 = 积分消耗倍率）：

| 客户端 ID | 上游 ID | 倍率 | 适合 |
|---|---|---|---|
| `tds-qwen3.8--flash` | `qwen3.8-flash` | ×0.46 | 通义 · 最省积分 |
| `tds-glm--5.3--flash` | `glm-5.3-flash` | ×0.68 | 智谱 · 均衡 |
| `tds-deepseek--v4.1--flash` | `deepseek-v4.1-flash` | ×1.0 | 默认 · 通用对话 |
| `tds-step--5--preview` | `step-5-preview` | ×1.91 | 阶跃 · 预览 |
| `tds-kimi--k2.7--code` | `kimi-k2.7-code` | ×3.52 | 代码专用 |
| `tds-glm--5v--turbo` | `glm-5v-turbo` | ×4.36 | 视觉模型（本通道只转文字） |
| `tds-kimi--k3.1--pro` | `kimi-k3.1-pro` | ×6.43 | 长文本 · 深度推理 |

> 上游只认右列 7 个 id；官网 `/guide` 上那些 `glm-5v-turbo-32` / `doubao-2.0-pro` 已经调不通，只作为历史出现在文档里。左列 `tds-` 前缀是暴露给 magpie / 客户端的 id（避开内置目录覆盖），发上游前自动剥掉。
> 所有模型都声明 `tool_call: false` / `attachment: false`：上游 `chat.send` 的参数是严格 schema，多一个字段整条请求被拒，图片块也没有地方放。

## 登录方式（四条路，任选其一）

**1. 从本机客户端导入（推荐，一键）**

装了 ToDesk AI 客户端并登录过的人，点这条就直接读登录态，不用复制任何东西：
- 先读 WebView2 的 localStorage（`%LOCALAPPDATA%\<ToDesk*>\EBWebView\...\Local Storage\leveldb`，键 `ToDesk-Token-AI` / `Refresh-Token-AI`，LevelDB 原生格式解析）；
- 读不到就扫客户端进程内存（`ToDeskAI_Desktop.exe` / `ToDeskAI.exe` / `zagent.exe`，ReadProcessMemory 只读扫描，不需要管理员）；
- 拿到令牌后**必须过 `/aiApi/user/get` 校验**才算登录成功；token 过期且带 refresh_token 的会自动换新再验。

**2. 手机号 + 密码登录**

直接用 ToDesk 账号密码登（uc.todeskai.com 的口令），登录成功拿到账号令牌后，自动走
`POST /aiApi/user/login/token {token}` 换成 AI 侧令牌再校验。输错账号密码会明确提示
（400010/400011）；如果站点要求图形验证码，这条会提示你改用第 3 条（浏览器里登录）。

**3. 浏览器登录（微信扫码 / 手机号）**

点这条之后插件会弹一个**独立的** Chrome/Edge 窗口（一次性 profile，不碰你日常浏览器的 cookie/登录态，关掉就删），
里面是 `uc.todeskai.com/login`：微信扫码或手机号都能登。登录成功后插件自己把 `ToDesk-Token` / `Refresh-Token-AI`
读出来、换成 AI 侧令牌、再校验，全程不需要复制任何东西，也不用开开发者工具。

**4. 粘贴访问令牌**

裸 token、`Bearer …`、整行请求头、`{token, refresh_token}` JSON、query string 全认 —— 适合已经用别的办法拿到令牌的情况。

> 每条路登录成功前都会先读一次登录态（`/aiApi/user/get`），把昵称 / uid / 来源写进账号卡片；失败就明确报「没有通过校验」，不会假装登录成功。
> 令牌等同账号，别贴到公开地方。插件只把它用在你自己的请求头里，不落盘、不外发。

## 选项

`magpie plugin options todeskai` 可改：

```json
{
  "chatMode": "openclaw",
  "requestTimeoutMs": 180000,
  "idleTimeoutMs": 90000,
  "maxHistory": 6,
  "auto_daily_signin": true,
  "auto_tasks": false
}
```

- `chatMode: "off"` —— 只保留模型列表和用量，对话一律 503（用来在只想看额度时关掉转发）。
- `maxHistory` —— 网关不保留上下文，历史由插件重发；`0` = 一点历史都不带（最省积分）。
- `auto_daily_signin`（默认 `true`）—— magpie 打开时自动签到、领每日积分。
- `auto_tasks`（默认 `false`）—— magpie 打开时自动刷新手任务（会真的建会话、消耗少量积分，所以默认关）。
- `requestTimeoutMs` —— 单轮总超时；ToDesk AI 是 agent，跑 Computer Use 的任务本来就慢，别调太小。
- `idleTimeoutMs` —— 上游静默多久算死。

## 积分与成本（官网口径）

- 新用户：注册 1000 + 新手任务 4000 = **5000 积分**，30 天有效。
- 每日登客户端主动领 **200 积分**，当日有效，不领不发。
- 消耗：AI 对话按输入+输出文字量折算；联网搜索 **1 积分/次**；AI 创作按作品数。
- 会员 49.9 / 99.9 / 399 元每月 → 7000 / 15000 / 40000 积分；积分包 3000–40000 分五档，1 年有效。

每日积分/签到、新手任务的自动化见上面「积分自动化 · 两个入口」。

## 边界（很重要）

- 这是**网页端/客户端的反向代理**，不是官方 API。官方没提供 OpenAI 兼容接口，网关协议和字段都可能随版本变；变了会明确报错（`docs/protocol.md` 里有每条结论的取证方式，改版时按图索骥）。
- 会话是 agent 会话：一次请求会在 ToDesk 侧建一条会话，多轮历史被压成一段提示词塞进去。长对话会更费积分——这也是官网自己建议「别在一个会话里干完所有事」的原因。
- 网关的**连接与握手已用实测验过**：`wss://ai.todeskai.com/api/openclaw?token=…` 会先推 `connect.challenge`，按本插件形状发 `connect` 后网关回 `AUTH_INVALID`（假 token 时）——帧格式、鉴权字段都对。剩下没验的只有「有效令牌下 `chat.send` 的参数形状」，所以插件写了 4 种形状自动回退。
- 想自己验到底：`TODESK_TOKEN=你的令牌 node tools/smoke.mjs --live`。


## 目录

```
index.mjs            装配：config / auth.methods（3 条登录路）/ loader / usage / provider.models
src/context.mjs      常量、内置模型表、官网功能与活动数据
src/http.mjs         请求封装（裸 token、{code,data} 拆包）
src/api.mjs          aiApi + uc 站接口
src/chat.mjs         OpenClaw 网关客户端（握手 → 建会话 → 订阅 → chat.send → 增量）
src/client.mjs       客户端导入：WebView2 LevelDB 直读 + 进程内存扫描兜底
src/session.mjs      登录态校验（/user/get + 过期自动 refresh + 账号令牌交换 + 粘贴解析）
src/browser.mjs      隔离浏览器 + CDP：微信扫码/二维码登录
src/tasks.mjs        新手任务：列出 / 领单个 / 一键领全部 / 每日积分 + 签到
src/models.mjs       目录映射与兜底
src/usage.mjs        积分/额度窗口
panel/overview.html  功能与活动面板
docs/protocol.md     接口摸底与验证状态
docs/site.md         官网功能/活动清单（面板的数据来源）
tools/smoke.mjs      冒烟：按 magpie 的调用方式跑一遍；--live 会真连网关
tools/browser-probe.mjs  浏览器登录链路体检（无头 Chrome 实测 端口→page target→localStorage）
tools/claim-tasks.mjs    一键领新手任务积分
tests/               58 个单测（含假网关、假 LevelDB 日志、真实 JWT 提取，全离线）
```

```bash
node --test                  # 58 passed
node tools/smoke.mjs         # 11/11
node tools/browser-probe.mjs # 浏览器登录链路自检
```

## 许可

MIT
