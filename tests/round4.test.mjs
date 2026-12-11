// 第四轮全面自检的回归锁：reasoning-only 流式假成功 / runId 串轮 / 超时半截一致性 /
// checkin daily success:false 与部分失败 outcome / 模型级文案误判 401 / 403 type /
// maxHistory 空白串与非数字形状 / refresh 重试路 null-user / report.total /
// 粘贴 fragment 与大小写 / leveldb tombstone 跨键拾取 / 每日 used 截断 / 目录取消不污染缓存。
import assert from "node:assert/strict"
import test, { beforeEach } from "node:test"

import { TodeskPlugin, _internal } from "../index.mjs"
import { configureHttp } from "../src/http.mjs"
import { windowsOf } from "../src/usage.mjs"
import { optionsOf } from "../src/options.mjs"
import { runOpenClawChat } from "../src/chat.mjs"
import { normalizeCredential } from "../src/credential.mjs"
import { extractJwtNearKey } from "../src/client.mjs"
import { isAuthMessage, errorResponse, TodeskError } from "../src/errors.mjs"
import { resolveLoginState } from "../src/session.mjs"
import { autoRunAll } from "../src/automation.mjs"

const TOKEN = "tok_" + "r".repeat(40)

// 最小 OpenClaw 网关替身（回应异步、close 放宏任务，与真实时序一致）
class GatewayWS {
  static script = null
  constructor(url) {
    this.url = url
    this.listeners = new Map()
    queueMicrotask(() => {
      this.fire("open", {})
      this.fire("message", { data: JSON.stringify({ type: "event", event: "connect.challenge", payload: {} }) })
    })
  }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(handler)
  }
  fire(type, event) {
    for (const handler of this.listeners.get(type) || []) handler(event)
  }
  deliver(frame) {
    this.fire("message", { data: JSON.stringify(frame) })
  }
  send(text) {
    const frame = JSON.parse(text)
    const reply = (payload) => queueMicrotask(() => this.deliver({ type: "res", id: frame.id, ok: true, payload }))
    if (frame.method === "connect") return reply({ protocol: 3 })
    if (frame.method === "sessions.create") return reply({ sessionKey: "agent:1:round4" })
    if (frame.method === "chat.send") {
      const script = GatewayWS.script || {}
      reply({ runId: "r4", status: "started" })
      // 事件放宏任务：真实网关的 event 帧晚于 chat.send ack 的处理（runId 已登记）
      setTimeout(() => {
        for (const event of script.events || []) this.deliver(event)
        if (script.closeAfter) setTimeout(() => this.fire("close", { code: 1006, reason: "stub drop" }), 0)
      }, 0)
    }
  }
  close() {}
}

async function withGateway(script, fn) {
  const realWS = globalThis.WebSocket
  GatewayWS.script = script
  globalThis.WebSocket = GatewayWS
  try {
    return await fn()
  } finally {
    globalThis.WebSocket = realWS
    GatewayWS.script = null
  }
}

const chatRequest = (loader, body, init = {}) =>
  loader.fetch("https://ai.todeskai.com/v1/chat/completions", { method: "POST", body: JSON.stringify(body), ...init })

const json = (data, status = 200) =>
  new Response(JSON.stringify({ code: 200, data }), { status, headers: { "content-type": "application/json" } })

// 离线目录 stub：chat 用例也会拉目录，不装 stub 会偷打真实上游并留下 30s 失败缓存污染后续用例
const catalogStub = async () =>
  json([{ modelId: "kimi-k2.7-code", displayName: "Kimi K2.7 Code", display: { consumptionMultiplier: 1 } }])
configureHttp({ fetch: catalogStub })

// 每个用例前清目录缓存 + 重装离线 stub：上一个用例的 30s 失败缓存/自定义 stub 不得漏进下一个
beforeEach(() => {
  _internal.resetCatalogCache()
  configureHttp({ fetch: catalogStub })
})

test("reasoning-only 轮次流式不再 200+stop 假成功：SSE 错误帧 502", async () => {
  const plugin = await TodeskPlugin({}, {})
  const loader = await plugin.auth.loader(async () => ({ key: TOKEN }))
  await withGateway(
    {
      events: [
        {
          type: "event",
          event: "chat",
          payload: { sessionKey: "agent:1:round4", state: "final", message: { content: [{ type: "thinking", thinking: "只想不说话" }] } },
        },
      ],
    },
    async () => {
      const response = await chatRequest(loader, { model: "tds-kimi--k2.7--code", stream: true, messages: [{ role: "user", content: "hi" }] })
      const text = await response.text()
      assert.ok(!/"finish_reason":"stop"/.test(text), text)
      assert.ok(/"status":502|没有输出文字/.test(text), text)
      assert.ok(text.includes("[DONE]"))
    },
  )
})

test("别轮 runId 的事件不串进本轮正文", async () => {
  const deltas = []
  await withGateway(
    {
      events: [
        { type: "event", event: "chat", payload: { sessionKey: "agent:1:round4", runId: "OTHER", state: "delta", deltaText: "别轮的字" } },
        { type: "event", event: "chat", payload: { sessionKey: "agent:1:round4", runId: "r4", state: "delta", deltaText: "本轮的字" } },
        { type: "event", event: "chat", payload: { sessionKey: "agent:1:round4", runId: "r4", state: "final", message: { content: "本轮的字" } } },
      ],
    },
    async () => {
      const turn = await runOpenClawChat({
        token: TOKEN,
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 3000,
        idleTimeoutMs: 1500,
        openSocket: (url) => new GatewayWS(url),
        onDelta: (piece) => deltas.push(piece),
      })
      assert.equal(turn.text, "本轮的字")
      assert.equal(deltas.join(""), "本轮的字")
    },
  )
})

test("出过字后 idle 超时：半截回答标 truncated 交回（与 close 路一致），不再 504 丢字", async () => {
  await withGateway(
    { events: [{ type: "event", event: "chat", payload: { sessionKey: "agent:1:round4", state: "delta", deltaText: "半截" } }] },
    async () => {
      const turn = await runOpenClawChat({
        token: TOKEN,
        messages: [{ role: "user", content: "hi" }],
        // ⚠ idleWatch 每 5s 才 tick 一次：timeoutMs 必须明显大于 5000，否则 totalTimer
        //   先触发，这个用例锁的是 total 路而不是 idle 路（第七轮 C7-3 变异实证假绿）
        timeoutMs: 12000,
        idleTimeoutMs: 300,
        openSocket: (url) => new GatewayWS(url),
      })
      assert.equal(turn.text, "半截")
      assert.equal(turn.truncated, true)
    },
  )
})

test("一个字没出过时 idle 超时：504 且文案是 idle 路（锁 idleWatch 分支本身）", async () => {
  await withGateway(
    { events: [] },
    async () => {
      await assert.rejects(
        runOpenClawChat({
          token: TOKEN,
          messages: [{ role: "user", content: "hi" }],
          timeoutMs: 12000,
          idleTimeoutMs: 300,
          openSocket: (url) => new GatewayWS(url),
        }),
        (error) => error.status === 504 && /没有新内容/.test(error.message),
      )
    },
  )
})

test("checkin：daily 200 信封 success:false 记失败而不是「每日积分已领」", async () => {
  const plugin = await TodeskPlugin({}, {})
  configureHttp({
    fetch: async (url) => {
      const path = String(url)
      if (path.includes("/signin/claim")) return json({ points: 20 })
      if (path.includes("/scores/claim")) return json({ success: false, msg: "系统繁忙，领取失败" })
      return json({})
    },
  })
  try {
    const result = await plugin.auth.checkin(async () => ({ access: TOKEN, key: TOKEN }), "todeskai", {})
    assert.equal(result.outcome, "failed")
    assert.match(result.message, /每日积分领取失败/)
    assert.ok(!/每日积分已领/.test(result.message), result.message)
  } finally {
    configureHttp({ fetch: catalogStub })
  }
})

test("checkin：部分失败（签到真失败+每日成功）报 failed 让宿主当天重试", async () => {
  const plugin = await TodeskPlugin({}, {})
  configureHttp({
    fetch: async (url) => {
      const path = String(url)
      if (path.includes("/signin/claim")) return json({ success: false, msg: "系统繁忙" })
      if (path.includes("/scores/claim")) return json({ points: 200 })
      return json({})
    },
  })
  try {
    const result = await plugin.auth.checkin(async () => ({ access: TOKEN, key: TOKEN }), "todeskai", {})
    assert.equal(result.outcome, "failed")
    assert.equal(result.credit, 200)
    assert.match(result.message, /签到失败/)
  } finally {
    configureHttp({ fetch: catalogStub })
  }
})

test("模型级/订阅级文案不判鉴权失败；真鉴权文案仍判", () => {
  assert.equal(isAuthMessage("Unauthorized to use this model"), false)
  assert.equal(isAuthMessage("subscription invalid or expired"), false)
  assert.equal(isAuthMessage("model requires premium token, token invalid for this tier"), false)
  assert.equal(isAuthMessage("认证令牌无效"), true)
  assert.equal(isAuthMessage("token is invalid"), true)
  assert.equal(isAuthMessage("Client token is invalid or expired"), true)
})

test("403 的 error.type 不再是 authentication_error（好账号不被标退出）", async () => {
  const response = errorResponse(new TodeskError("model not allowed", { status: 403, code: "forbidden" }))
  const payload = await response.json()
  assert.equal(payload.error.type, "invalid_request_error")
})

test("maxHistory：空白串/false/[] 回落 6；显式 0 与 \"0\" 才是 0", () => {
  assert.equal(optionsOf({ maxHistory: " " }).maxHistory, 6)
  assert.equal(optionsOf({ maxHistory: false }).maxHistory, 6)
  assert.equal(optionsOf({ maxHistory: [] }).maxHistory, 6)
  assert.equal(optionsOf({ maxHistory: "" }).maxHistory, 6)
  assert.equal(optionsOf({ maxHistory: 0 }).maxHistory, 0)
  assert.equal(optionsOf({ maxHistory: "0" }).maxHistory, 0)
  assert.equal(optionsOf({ maxHistory: "3" }).maxHistory, 3)
})

test("verifyToken 的 401→refresh 重试路：新 token 拿到 null user 不算 verified", async () => {
  configureHttp({
    fetch: async (url, init) => {
      const path = String(url)
      const auth = String(init?.headers?.authorization || "")
      if (path.includes("/user/refresh_token/update")) return json({ access_token: "new_" + "n".repeat(40), refresh_token: "rr" })
      if (path.includes("/user/get")) {
        if (auth.startsWith("new_")) return new Response("null", { status: 200, headers: { "content-type": "application/json" } })
        return new Response(JSON.stringify({ code: 200007, msg: "令牌不被接受" }), { status: 401 })
      }
      return json({})
    },
  })
  try {
    const resolved = await resolveLoginState({ token: TOKEN, refreshToken: "rr" })
    assert.equal(resolved.ok, false)
    assert.match(resolved.error, /没返回用户信息/)
  } finally {
    configureHttp({ fetch: catalogStub })
  }
})

test("autoRunAll 报告带 total（用量卡/CLI 的 x/total 文案不再永久消失）", async () => {
  configureHttp({
    fetch: async (url) => {
      const path = String(url)
      if (path.includes("/user/tasks")) return json({ groups: [], earned: 500, total: 3400, percentage: 15 })
      if (path.includes("/upload")) return json({ key: "k" })
      return json({ completed: true, points_granted: 0 })
    },
  })
  try {
    const report = await autoRunAll({ token: TOKEN, skipSignIn: true, skipConversationGrind: true })
    assert.equal(report.total, 3400)
    assert.equal(report.after, 500)
  } finally {
    configureHttp({ fetch: catalogStub })
  }
})

test("粘贴形状：OAuth fragment / 大写键 / 整条 URL / 过短 query 值", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9." + "p".repeat(30) + ".sig"
  const frag = normalizeCredential(`https://x/cb#access_token=${jwt}&refresh_token=rr`)
  assert.equal(frag.ok, true)
  assert.equal(frag.credential.token, jwt)
  const upper = normalizeCredential(`Token=${jwt}`)
  assert.equal(upper.ok, true)
  assert.equal(upper.credential.token, jwt)
  const wholeUrl = normalizeCredential(`https://uc.todeskai.com/login#${jwt}`)
  assert.equal(wholeUrl.ok, false)
  const short = normalizeCredential("token=abc")
  assert.equal(short.ok, false)
})

test("leveldb tombstone：access 键删除记录邻接 refresh JWT 时不把 refresh 当 access", () => {
  const accessJwt = "eyJhbGciOiJIUzI1NiJ9." + "a".repeat(30) + ".sig"
  const refreshJwt = "eyJhbGciOiJIUzI1NiJ9." + "b".repeat(30) + ".sig"
  // access 键 tombstone（无值），120 字节内跟着 Refresh-Token-AI 的值
  const buf = Buffer.from(`ToDesk-Token-AI\x00\x01${"\x00".repeat(8)}Refresh-Token-AI\x00\x01${refreshJwt}`, "latin1")
  assert.equal(extractJwtNearKey(buf, "ToDesk-Token-AI"), "")
  assert.equal(extractJwtNearKey(buf, "Refresh-Token-AI"), refreshJwt)
  // 正常布局仍能拾到
  const ok = Buffer.from(`ToDesk-Token-AI\x00\x01${"\x00".repeat(9)}${accessJwt}`, "latin1")
  assert.equal(extractJwtNearKey(ok, "ToDesk-Token-AI"), accessJwt)
})

test("每日额度 used 超 100 标异常而非钳到 100（第八轮修正）", () => {
  const windows = windowsOf({ balance: null, quota: { daily: { granted: 100, used: 150 } } })
  const daily = windows.find((w) => w.name === "每日免费额度")
  assert.equal(daily.used, undefined)
  assert.match(daily.display, /数据异常/)
})

test("调用方取消不污染目录失败缓存：取消后 /models 仍拿 live 目录", async () => {
  _internal.resetCatalogCache()
  const plugin = await TodeskPlugin({}, {})
  const loader = await plugin.auth.loader(async () => ({ key: TOKEN }))
  let calls = 0
  configureHttp({
    fetch: async () => {
      calls += 1
      await new Promise((resolve) => setTimeout(resolve, 60))
      return json([{ modelId: "live-only-x", displayName: "Live Only", display: { consumptionMultiplier: 1 } }])
    },
  })
  try {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 20)
    await withGateway({ events: [] }, async () => {
      await chatRequest(loader, { model: "tds-live--only--x", stream: true, messages: [{ role: "user", content: "hi" }] }, { signal: controller.signal }).catch(() => {})
    })
    const models = await plugin.provider.models(plugin.provider, { auth: { access: TOKEN, key: TOKEN } })
    assert.ok(Object.keys(models).some((id) => id.includes("live--only--x")), Object.keys(models).join(","))
    assert.ok(calls >= 1)
  } finally {
    configureHttp({ fetch: catalogStub })
  }
})