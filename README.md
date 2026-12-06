# magpie-todeskai

把 **ToDesk AI**（[todeskai.com](https://www.todeskai.com/)）接进 magpie / opencode 的供应商插件：一个账号令牌，7 个内置模型就能在任意 OpenAI 兼容客户端里用；同时把官网的积分、会员、拼团、邀请和功能清单做成一块面板。

```bash
magpie plugin add github:nircikt/magpie-todeskai
magpie provider on todeskai
magpie plugin login todeskai        # 粘一条访问令牌
```

![面板](docs/panel.png)

## 积分操作 UI（真按钮）

侧栏 **插件 → 积分操作** 打开的是一个真正可点的界面（hosted page 本地服务）：

- **当前进度卡**：显示 `1550 / 2600 (60%)`、剩余任务列表，可刷新
- **开始自动任务**：点一下直接跑上传图片/PDF、对话累积、领可领任务，界面回显「**本次 +N 积分**」和逐项明细
- **只领每日积分**：单独领每日积分 + 签到（签到开关也仍可在设置里开自动）

不再需要复制命令去终端。`pointsPort` 选项可改本地服务端口（默认 3488）。

原理：magpie 的插件页面是 `connect-src 'none'` 的沙箱，所以 launcher 页跳到插件自己起的 `127.0.0.1` 服务；服务的 `/api/*` 有随机 token + Host/Origin 校验，只服务这个页面。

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
| 模型目录 | 在线 `/aiApi/models/available`，认不出就回落官网 7 个内置模型（见下） |
| 用量 | `/aiApi/user/balance/summary` + `/users/me/quota` → 积分 / 额度窗口 |
| 面板 | 内置模型、功能清单、活动规则、会员与积分包价格、积分消耗，全部来自官网抓取 |
| 无 key 也能装 | 没登录时模型列表用静态表，对话返回明确的「先登录」错误，不会静默失败 |

内置模型（官网 `/guide/models`）：

| ID | 适合 |
|---|---|
| `glm-5v-turbo-32` | 深度思考与代码编排 |
| `qwen-3.5-plus` | 复杂代码与终端执行 |
| `kimi-k2.5` | 长文本与深度研报 |
| `doubao-2.0-pro` | 视觉推理与多模态 |
| `minimax-m2.7` | 记忆检索与日常办公 |
| `doubao-2.0-lite` | 日常助理与高性价比 |
| `step-3.5-flash` | 高速低成本底座 |

## 登录方式（五条路，任选其一）

**1. 从本机客户端导入（推荐，一键）**

装了 ToDesk AI 客户端并登录过的人，点这条就直接读登录态，不用复制任何东西：
- 先读 WebView2 的 localStorage（`%LOCALAPPDATA%\<ToDesk*>\EBWebView\...\Local Storage\leveldb`，键 `ToDesk-Token-AI` / `Refresh-Token-AI`，LevelDB 原生格式解析）；
- 读不到就扫客户端进程内存（`ToDeskAI_Desktop.exe` / `ToDeskAI.exe` / `zagent.exe`，ReadProcessMemory 只读扫描，不需要管理员）；
- 拿到令牌后**必须过 `/aiApi/user/get` 校验**才算登录成功；token 过期且带 refresh_token 的会自动换新再验。

**2. 手机号 + 密码登录**

直接用 ToDesk 账号密码登（uc.todeskai.com 的口令），登录成功拿到账号令牌后，自动走
`POST /aiApi/user/login/token {token}` 换成 AI 侧令牌再校验。输错账号密码会明确提示
（400010/400011）；如果站点要求图形验证码，这条会提示你改用第 4 条（浏览器里登录）。

**3. 微信扫码 / 二维码登录（浏览器）**

自动打开一个**独立的** Chrome/Edge 窗口（uc.todeskai.com 登录页），微信扫码（或窗口里手机号登录）成功后点「继续」，插件轮询到 `ToDesk-Token` 就自动换令牌、关窗口。不碰日常浏览器。

**4. 浏览器登录（控制台复制）**

在客户端窗口按 `F12` → Console 粘贴这一行回车：
```js
JSON.stringify({token:localStorage.getItem('ToDesk-Token-AI'),refresh_token:localStorage.getItem('Refresh-Token-AI')})
```
复制输出的 JSON 粘回来（或粘一条 `authorization: Bearer …` 请求头也行）。

**5. 粘贴访问令牌**

裸 token、`Bearer …`、整行请求头、`{token, refresh_token}` JSON、query string 全认。

> 每条路登录成功前都会先读一次登录态（`/aiApi/user/get`），把昵称 / uid / 来源写进账号卡片；失败就明确报「没有通过校验」，不会假装登录成功。
> 令牌等同账号，别贴到公开地方。插件只把它用在你自己的请求头里，不落盘、不外发。

## 选项

`magpie plugin options todeskai` 可改：

```json
{ "chatMode": "openclaw", "requestTimeoutMs": 180000, "idleTimeoutMs": 90000 }
```

- `chatMode: "off"` —— 只保留模型列表和用量，对话一律 503（用来在只想看额度时关掉转发）。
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
