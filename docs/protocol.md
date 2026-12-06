# ToDesk AI 接口摸底（2026-12-06）

这份文档记录插件每个地址是**从哪来的**，方便以后网站改版时按图索骥。所有结论都附了可复核的取证方式。

## 1. 三个站点分工

| 域 | 用途 | 证据 |
|---|---|---|
| `www.todeskai.com` | 官网 / 落地页 / 使用指南 | 静态 HTML（`/guide/*` 全部为服务端渲染页面） |
| `uc.todeskai.com` | 个人中心（登录、订单、积分、拼团、团队） | Vue 2 SPA，`/js/app.34028c69.js` |
| `ai.todeskai.com` | AI 客户端 webview（`/client-ai/chatbox`）与 AI API | Vite SPA + `wss://ai.todeskai.com/api/openclaw` |

`uc.todeskai.com` 的接口前缀是 `/api/*`，鉴权头是裸 token：`Authorization: <token>`（`app.js` 的 axios 拦截器：`e.headers.Authorization = t`）。

## 2. ai.todeskai.com/aiApi 接口表

来源：`https://ai.todeskai.com/client-ai/assets/chunk-api-mdqASB1f.js`（函数体里的 `url:` 字面量，逐个抄下来的）。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/aiApi/user/get` | 当前用户 |
| GET | `/aiApi/users/me/quota` | 额度 |
| GET | `/aiApi/user/balance/summary` | 积分汇总 |
| GET | `/aiApi/user/balance/history` | 积分流水（`category=activity\|charge`） |
| GET | `/aiApi/user/tokenusage` | token 用量 |
| POST | `/aiApi/user/scores/claim` | 领每日积分 |
| POST | `/aiApi/user/signin/claim` | 签到 |
| GET | `/aiApi/user/tasks` | 新手任务列表 |
| POST | `/aiApi/user/tasks/{id}/complete` | 完成任务领积分 |
| POST | `/aiApi/user/refresh_token/update` | `{oldAccessToken, oldRefreshToken}` 换新 token |
| POST | `/aiApi/user/refresh_token/ack` | 刷新确认 |
| GET | `/aiApi/models/available` | 可用模型 |
| GET | `/aiApi/models/providers` | 模型厂商 |
| GET/POST/PUT/DELETE | `/aiApi/models/custom[/{id}]` | 自定义模型 |
| POST | `/aiApi/models/test` | 测试自定义模型连通性（120s 超时） |
| GET | `/aiApi/skills` | Skill 市场 |
| POST | `/aiApi/skills/{id}/install` | 安装 Skill |
| POST | `/aiApi/skills/upload` | 上传 Skill 包（multipart） |
| GET/POST | `/aiApi/openclaw/profile` | 智能体人设 |
| GET/POST | `/aiApi/openclaw/setting` | OpenClaw 设置 |
| POST | `/aiApi/openclaw/agent[/{id}]` | 智能体增删 |
| GET/POST | `/aiApi/openclaw/cron/jobs` | 定时任务（`{sort:"createdAtMs"}`） |
| POST | `/aiApi/openclaw/cron/jobs/{id}/run` | 立即运行 |
| POST | `/aiApi/openclaw/device/abort-runs` | 中断设备上的任务 |
| GET | `/aiApi/bot-channel/list` | IM 渠道（微信/企微/飞书） |
| GET | `/aiApi/bot-channel/user/{id}/qrcode` | 绑定二维码 |
| GET | `/aiApi/experts` | 专家 |
| GET | `/aiApi/agent-cases/homepage` | 案例首页 |
| POST | `/aiApi/upload` | 上传（`{key, file_id, filename, …}`） |
| GET | `/api/download/...` | 文件下载（要 `Bearer <token>`） |

响应约定（同一文件的拦截器）：

```js
// 成功判定：200 === 或 0 ===
// 401 / 200007 → 登出；200006 → 自动 refresh_token 后重放
// 默认返回 payload.data
```

## 3. 对话：OpenClaw 网关

证据链：

1. web 端 SDK 初始化（`chunk-others-BDTmyorM.js`）：
   ```js
   i = `wss://${location.host}/api/openclaw`
   r = { gateway: { url: i, deviceId: e, clientName: "webchat-ui",
                    clientVersion: Cs, platform: "web", mode: "webchat",
                    feature: { enableOperatorConfirmation: true, enableAskUser: true } } }
   ```
   token 由 `getToken()` 注入。
2. 桌面端（`ToDeskAI_Desktop.exe`，Tauri）字符串里同时有
   `wss://ai.todeskai.com/api/openclaw`、`https://aiagent-beta.todesk.com/api/openclaw`、
   `http://127.0.0.1:8909/sse`（本地 agent）与 `https://ai.todeskai.com/client-ai/chatbox?client=toclaw`。
3. 本地 `zagent.exe` 里含 `https://docs.openclaw.ai`、`clawhub.com` 与 `AUDIT_API_BASE_URL=https://aiagent.todesk.com`，
   说明它就是把 OpenClaw 运行时打进了安装包。

帧格式按 OpenClaw 公开协议（`docs.openclaw.ai/gateway/protocol/transport`）：

```
req   { type:"req",  id, method, params }
res   { type:"res",  id, ok, payload | error }
event { type:"event", event, payload, seq? }
```

本插件的调用顺序：`connect`（带 `auth.token`）→ `sessions.create` → `sessions.messages.subscribe` → `chat.send` → 读 `chat` 事件的 `deltaText` 直到 `state:"final"`。`chat` 与 `agent` 两路文本只取一路，避免重复。

## 4. 客户端登录态位置（0.2.0 新增）

登录态读取的实现依据（客户端二进制 + 网页端 bundle 取证）：

| 事实 | 证据 |
|---|---|
| 网页端把登录态落进 localStorage，键名 `ToDesk-Token-AI`（access）/ `Refresh-Token-AI`（refresh） | `chunk-utils-62_mw-Up.js`：`const ot="ToDesk-Token-AI",it="Refresh-Token-AI"`，`st(t){localStorage.setItem(ot,t)}`、`at(t){localStorage.setItem(it,t)}` |
| 壳注入的 `{token, refresh_token}` 就是这个 access token | 同文件 `setToken({token,refresh_token})` → `ae(t)`（写 `ot`）；壳只在登录/刷新后注入 |
| WebView2 的 localStorage 是 Chromium 同款 LevelDB | Tauri + WebView2 的标配；位置形如 `%LOCALAPPDATA%\<ToDesk*>\EBWebView\...\Local Storage\leveldb\*.log` |
| 客户端进程名 | `ToDeskAI_Desktop.exe`（Tauri 壳）、`ToDeskAI.exe`（RTC 核心）、`zagent.exe`（OpenClaw 运行时），均来自安装包解包 |

插件实现（`src/client.mjs`）：
1. 扫 `%LOCALAPPDATA%` / `%APPDATA%` 下名字带 `todesk` 的目录，找 `**/Local Storage/leveldb/*.log`；
2. 按 LevelDB `.log` 记录格式解析（crc32c 掩码校验 + varint32 + WriteBatch），internal key 长度已含 8 字节 trailer；
3. 键里同时含 `ai.todeskai.com` 与 `ToDesk-Token-AI` 的条目，value 按 UTF-16LE 解码（容忍 varint 前缀）；
4. 拿不到再扫进程内存（ReadProcessMemory 只读，marvis 同款 C# 扫描器，needle = 两个键名 + `"token"`）；
5. 一律过 `src/session.mjs` 的 `/aiApi/user/get` 校验，过期自动 refresh。

## 4.1 手机号 / 微信登录链（0.3.0 新增）

| 步骤 | 端点 | 实测证据 |
|---|---|---|
| uc 登录（手机号+密码） | `POST uc.todeskai.com/api/user/login {account,password}` | 缺 `account` 报 `"account" is required`；错密码回 `code 400011` |
| 短信验证码发送 | `POST /api/transmit {url:"/api/internal/phone/phonecode", params:{phone}}` | 未注册手机号回 400011，无验证码门槛（重复触发才可能要图形验证码） |
| 微信/二维码 | `/api/login/qrcodeImg {id,platform:"web",os:"windows"}` → 轮询 `/api/login/isReadyWeb/{id}` → `/api/qrcode/token/{id}` | uc-app.js 的 K/J/Y 三个函数（经 `/api/transmit` 转发） |
| 账号令牌 → AI 令牌交换 | `POST ai.todeskai.com/aiApi/user/login/token {token}` | 缺 token：400 `"token" is required`；假 token：401 `200009 Client token is invalid or expired` |
| uc 站令牌键 | localStorage `ToDesk-Token` / `Refresh-Token` | uc-app.js：`localStorage.setItem("ToDesk-Token", r.token||r.access_token)` |

插件链（`src/session.mjs` 的 `accountLoginToAiApi`）：uc 登录拿到账号令牌 → 先直连 `/aiApi/user/get`；不行 → `login/token` 交换 → 再验。交换接口是 ToDesk 桌面壳给网页端注入令牌的同一条路。

## 4.2 OpenClaw 网关真实协议 v3（0.5.0 实测修正）

用真实客户端 token 握手/对话，得到确切参数（此前 v4 是错的）：

```
connect: {minProtocol:3, maxProtocol:3,
          client:{id:"webchat-ui", mode:"webchat", platform:"web", version:…},
          role:"operator", scopes:["operator.read","operator.write"], auth:{token}}
  → id/mode 是白名单常量：magpie-todeskai/operator 报 INVALID_REQUEST，4.x 报 protocol mismatch
  → webchat-ui/webchat 和 cli/cli 都接受，实测协商 protocol=3

sessions.create {key} → {sessionKey:"agent:<userId>:<uuid>"}
chat.send {sessionKey, idempotencyKey, message:"用户文本"} → {runId, status:"started"}
  ⚠ external user 不能调 sessions.messages.subscribe（method not allowed）
  ⚠ 必须有 idempotencyKey；参数名是 message 不是 key/text

事件流：chat {state:"delta", deltaText} → chat {state:"final", message.content}
       agent {stream:"assistant", data:{text,delta}}（同一路文本，与 chat 二选一累加）
       balance.change {change_way:"agent", amount:-1, remark:"会话任务"}（每次对话扣积分）
```

实测一次对话：4.1 秒返回「收到」，积分 2331→2330。

## 5. 已验证 / 未验证

| 项 | 状态 | 证据 |
|---|---|---|
| 站点结构、模型表、积分规则、套餐价格 | 已验证 | 官网 `HTML` + `/guide/*` 页面正文 |
| `aiApi` 路由存在性 | 已验证 | 无 token GET 返回 `401`（`/v1/*` 是 `404`，说明 `/api` 前缀下有鉴权层） |
| `uc.todeskai.com/api/*` 需要登录 | 已验证 | `/api/user/scores`、`/api/product/info`、`/api/groupbuy/products` 均 `401` |
| 网关地址与 token 传递方式 | 已验证（实测） | `wss://ai.todeskai.com/api/openclaw?token=…` 能建立连接，1.5s 内推来 `{"type":"event","event":"connect.challenge","payload":{nonce,ts}}` |
| 握手帧格式 | 已验证（实测） | 按本插件形状发 `connect` 后，网关回 `{"type":"res","id":"c1","ok":false,"error":{"code":"AUTH_INVALID","message":"认证令牌无效"}}` 并以 `1008` 关闭——说明 `req/res` 帧、`auth.token`、`client/role/scopes` 都被接受，只差有效令牌 |
| 本插件的错误映射 | 已验证（实测） | 用假 token 跑 `runOpenClawChat`，1.9s 抛 `[AUTH_INVALID] 认证令牌无效` |
| `chat.send` 的真实参数形状 | **未验证** | 需要有效令牌；已按协议写 4 种形状并自动回退 |
| 真实模型输出与积分扣费 | **未验证** | 同上 |
| `/aiApi/models/available` 的字段名 | 未验证 | 解析器对 `id/model/model_id/code/name` 多写法兼容 |
| 积分数额字段名 | 未验证 | `balance/summary`、`me/quota` 均做多字段兼容，取不到就不显示 |

补齐最后三行：在客户端登录后抓一次 `chat.send` 的请求帧，把真实参数补进 `src/chat.mjs` 的 `variants` 首位；再带 `TODESK_TOKEN=… node tools/smoke.mjs --live` 跑一遍，就能把「未验证」翻成「已验证」。

