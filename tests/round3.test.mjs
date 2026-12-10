// 第三轮全面自检的回归锁：流式两阶段 / 默认非流式 / 空正文 / 截断 length /
// 每日额度 used 守卫 / maxHistory 空串 / 403&404 透传 / 429 命中词 / 跨账号会话缓存 /
// 前缀大小写 / 粘贴形状 / 上传业务码 / CDP 断连 reject。
import assert from "node:assert/strict"
import test, { beforeEach } from "node:test"

import { TodeskPlugin, _internal } from "../index.mjs"
import { configureHttp } from "../src/http.mjs"
import { request } from "../src/http.mjs"
import { windowsOf } from "../src/usage.mjs"
import { optionsOf } from "../src/options.mjs"
import { cachedSessionKey, rememberSessionKey, resetSessionCache } from "../src/chat.mjs"
import { upstreamIdOf, exposedId } from "../src/models.mjs"
import { normalizeCredential } from "../src/credential.mjs"
import { uploadFile } from "../src/automation.mjs"
import { connectCdp } from "../src/browser.mjs"

const TOKEN = "tok_" + "r".repeat(40)

// 离线目录 stub：不装的话 /models 与 chat 装配会偷打真实上游（第五轮实测 globalFetchHits=1）
const json = (data, status = 200) =>
  new Response(JSON.stringify({ code: 200, data }), { status, headers: { "content-type": "application/json" } })
const catalogStub = async () =>
  json([{ modelId: "kimi-k2.7-code", displayName: "Kimi K2.7 Code", display: { consumptionMultiplier: 1 } }])
configureHttp({ fetch: catalogStub })
beforeEach(() => {
  _internal.resetCatalogCache()
  configureHttp({ fetch: catalogStub })
})

// 最小 OpenClaw 网关替身：装到 globalThis.WebSocket 上，loader 走真实装配路
class GatewayWS {
  static script = null
  constructor(url) {
    this.url = url
    this.listeners = new Map()
    this.closed = false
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
    // 回应必须异步：真实 WS 的 res 不会在 send() 调用栈里同步到达
    // （同步回应会早于 pending.set 注册，帧被丢弃——替身要模拟真实时序）
    const reply = (payload) => queueMicrotask(() => this.deliver({ type: "res", id: frame.id, ok: true, payload }))
    if (frame.method === "connect") return reply({ protocol: 3 })
    if (frame.method === "sessions.create") return reply({ sessionKey: "agent:1:round3" })
    if (frame.method === "chat.send") {
      const script = GatewayWS.script || {}
      if (script.sendError) {
        queueMicrotask(() => this.deliver({ type: "res", id: frame.id, ok: false, error: { message: script.sendError } }))
        return
      }
      reply({ runId: "r3", status: "started" })
      queueMicrotask(() => {
        for (const event of script.events || []) this.deliver(event)
        // 断线放在下一轮宏任务：真实网关的 close 不会早于 chat.send ack 的处理
        if (script.closeAfter) setTimeout(() => this.fire("close", { code: 1006, reason: "stub drop" }), 0)
      })
    }
  }
  close() {
    this.closed = true
  }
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

const chatRequest = (loader, body) =>
  loader.fetch("https://ai.todeskai.com/v1/chat/completions", { method: "POST", body: JSON.stringify(body) })

test("省略 stream 默认非流式（OpenAI 语义），不再给非流式客户端塞 SSE", async () => {
  const plugin = await TodeskPlugin({}, {})
  const loader = await plugin.auth.loader(async () => ({ key: TOKEN }))
  await withGateway(
    { events: [{ type: "event", event: "chat", payload: { sessionKey: "agent:1:round3", runId: "r3", state: "final", message: { content: "收到" } } }] },
    async () => {
      const response = await chatRequest(loader, { model: "tds-kimi--k2.7--code", messages: [{ role: "user", content: "hi" }] })
      assert.equal(response.headers.get("content-type"), "application/json")
      const payload = await response.json()
      assert.equal(payload.choices[0].message.content, "收到")
      assert.equal(payload.choices[0].finish_reason, "stop")
    },
  )
})

test("流式首字节前上游失败：返回真实状态码，不是 200 SSE 假成功", async () => {
  const plugin = await TodeskPlugin({}, {})
  const loader = await plugin.auth.loader(async () => ({ key: TOKEN }))
  await withGateway({ sendError: "余额不足，请充值" }, async () => {
    const response = await chatRequest(loader, { model: "tds-kimi--k2.7--code", stream: true, messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 402)
    const payload = await response.json()
    assert.equal(payload.error.code, "insufficient_quota")
  })
  await withGateway({ sendError: "认证令牌无效" }, async () => {
    const response = await chatRequest(loader, { model: "tds-kimi--k2.7--code", stream: true, messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 401)
  })
})

test("流式空正文不记成功：502 而不是 stop+[DONE]", async () => {
  const plugin = await TodeskPlugin({}, {})
  const loader = await plugin.auth.loader(async () => ({ key: TOKEN }))
  await withGateway(
    { events: [{ type: "event", event: "chat", payload: { sessionKey: "agent:1:round3", runId: "r3", state: "final", message: { content: [] } } }] },
    async () => {
      const response = await chatRequest(loader, { model: "tds-kimi--k2.7--code", stream: true, messages: [{ role: "user", content: "hi" }] })
      assert.equal(response.status, 502)
    },
  )
})

test("中途断线的半截回答标 finish_reason=length，不伪装 stop", async () => {
  const plugin = await TodeskPlugin({}, {})
  const loader = await plugin.auth.loader(async () => ({ key: TOKEN }))
  await withGateway(
    {
      events: [{ type: "event", event: "chat", payload: { sessionKey: "agent:1:round3", state: "delta", deltaText: "半截" } }],
      closeAfter: true,
    },
    async () => {
      const response = await chatRequest(loader, { model: "tds-kimi--k2.7--code", stream: true, messages: [{ role: "user", content: "hi" }] })
      assert.equal(response.status, 200)
      const text = await response.text()
      assert.match(text, /"finish_reason":"length"/)
      assert.match(text, /半截/)
    },
  )
})

test("未知模型 id 发送前 404：上游对未知 id 照跑默认模型扣错钱", async () => {
  const plugin = await TodeskPlugin({}, {})
  const loader = await plugin.auth.loader(async () => ({ key: TOKEN }))
  let opened = 0
  const realWS = globalThis.WebSocket
  globalThis.WebSocket = class extends GatewayWS {
    constructor(url) {
      opened += 1
      super(url)
    }
  }
  configureHttp({ fetch: async () => new Response(JSON.stringify({ code: 200007, msg: "offline" }), { status: 401 }) })
  try {
    const response = await chatRequest(loader, { model: "tds-nope--x", stream: true, messages: [{ role: "user", content: "hi" }] })
    assert.equal(response.status, 404)
    const payload = await response.json()
    assert.equal(payload.error.code, "model_not_found")
    assert.equal(opened, 0, "不该连上游")
    // 裸旧 id 归一后仍在目录里，兼容不破坏
    const { fallbackModels } = await import("../src/models.mjs")
    assert.ok(fallbackModels()[exposedId(upstreamIdOf("kimi-k2.7-code"))])
  } finally {
    globalThis.WebSocket = realWS
    configureHttp({})
  }
})

test("findBrowser 异步化后调用点不拿 Promise 当路径：坏路径快速失败不挂死", async () => {
  const { openLoginAndReadToken } = await import("../src/browser.mjs")
  await assert.rejects(
    () => openLoginAndReadToken({ browserPath: "Z:\\nonexistent\\chrome.exe", timeoutMs: 1500 }),
    /浏览器启动失败/,
  )
})

test("agent 流先于 chat 流到达时不重复推字（前缀已推过就丢）", async () => {
  const { runOpenClawChat } = await import("../src/chat.mjs")
  const deltas = []
  await withGateway(
    {
      events: [
        { type: "event", event: "agent", payload: { data: { stream: "assistant", delta: "你好世界" } } },
        { type: "event", event: "chat", payload: { sessionKey: "agent:1:round3", state: "delta", deltaText: "你好" } },
        { type: "event", event: "chat", payload: { sessionKey: "agent:1:round3", runId: "r3", state: "final", message: { content: "你好世界" } } },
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
      assert.equal(turn.text, "你好世界")
      assert.equal(deltas.join(""), "你好世界", `实际推了：${JSON.stringify(deltas)}`)
    },
  )
})

test("composePrompt 末条 assistant 按真实角色标（prefill 不被写成「用户：」）", async () => {
  const { flattenMessages, composePrompt } = await import("../src/chat.mjs")
  const prompt = composePrompt({
    ...flattenMessages([
      { role: "user", content: "写首诗" },
      { role: "assistant", content: "床前明月光" },
    ]),
    maxHistory: 6,
  })
  assert.ok(prompt.endsWith("助手：床前明月光"), prompt)
})

test("checkin：200 信封 success:false 但 msg 今日已领取 → 已签到而不是失败", async () => {
  const plugin = await TodeskPlugin({}, {})
  configureHttp({
    fetch: async (url) => {
      const path = String(url)
      const data = path.includes("/signin/claim")
        ? { success: false, msg: "今日已领取" }
        : { points: 0, msg: "今日已领取" } // 第七轮 L7-4：裸 points:0 不再算确认，已领带文案
      return new Response(JSON.stringify({ code: 200, data }), { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  try {
    const result = await plugin.auth.checkin(async () => ({ access: TOKEN, key: TOKEN }), "todeskai", {})
    assert.equal(result.outcome, "done")
    assert.match(result.message, /今日已签到/)
    assert.ok(!/签到失败/.test(result.message), result.message)
  } finally {
    configureHttp({})
  }
})

test("每日额度只知总量时省略 used（不编 0，避免用尽账号被当新账号）", () => {
  const windows = windowsOf({ balance: null, quota: { total: 100 } })
  assert.equal(windows.length, 1)
  assert.equal(windows[0].used, undefined)
  assert.equal(windows[0].limit, 100)
  const withLeft = windowsOf({ balance: null, quota: { daily: { granted: 200, remaining: 50 } } })
  assert.equal(withLeft[0].used, 75)
})

test("maxHistory 空串/null 回落 6，只有显式 0 才不带历史", () => {
  assert.equal(optionsOf({ maxHistory: "" }).maxHistory, 6)
  assert.equal(optionsOf({ maxHistory: null }).maxHistory, 6)
  assert.equal(optionsOf({}).maxHistory, 6)
  assert.equal(optionsOf({ maxHistory: 0 }).maxHistory, 0)
  assert.equal(optionsOf({ maxHistory: "3" }).maxHistory, 3)
})

test("HTTP 403/404 原样透传，429 错误体带余额命中词", async () => {
  configureHttp({ fetch: async () => new Response(JSON.stringify({ msg: "请求过于频繁" }), { status: 429 }) })
  await assert.rejects(
    () => request("https://ai.todeskai.com/aiApi", "/user/get", { token: "t", timeoutMs: 500 }),
    (error) => {
      assert.equal(error.status, 429)
      assert.match(error.message, /余额不足/)
      return true
    },
  )
  configureHttp({ fetch: async () => new Response(JSON.stringify({ msg: "forbidden" }), { status: 403 }) })
  await assert.rejects(
    () => request("https://ai.todeskai.com/aiApi", "/user/get", { token: "t", timeoutMs: 500 }),
    (error) => {
      assert.equal(error.status, 403)
      return true
    },
  )
  configureHttp({ fetch: async () => new Response(JSON.stringify({ msg: "no model" }), { status: 404 }) })
  await assert.rejects(
    () => request("https://ai.todeskai.com/aiApi", "/models/available", { token: "t", timeoutMs: 500 }),
    (error) => {
      assert.equal(error.status, 404)
      assert.equal(error.retryable, false)
      return true
    },
  )
  configureHttp({})
})

test("会话缓存按账号隔离：同 sessionId 不同 token 不串会话", () => {
  resetSessionCache()
  rememberSessionKey("conv-x", "agent:1092776:aaa", "token-A")
  assert.equal(cachedSessionKey("conv-x", "token-A"), "agent:1092776:aaa")
  assert.equal(cachedSessionKey("conv-x", "token-B"), "")
  resetSessionCache()
})

test("暴露 id 前缀大小写不敏感；裸旧 id 仍兼容", () => {
  assert.equal(upstreamIdOf("TDS-deepseek--v4.1--flash"), "deepseek-v4.1-flash")
  assert.equal(upstreamIdOf("tds-deepseek--v4.1--flash"), "deepseek-v4.1-flash")
  assert.equal(upstreamIdOf("deepseek-v4.1-flash"), "deepseek-v4.1-flash")
})

test("粘贴形状：无 token 字段的 JSON 拒绝；query 里的 + 不被解成空格", () => {
  assert.equal(normalizeCredential('{"foo":"barbarbarbarbarbar"}').ok, false)
  const plus = normalizeCredential("https://x/cb?token=ab+cd" + "e".repeat(30))
  assert.equal(plus.ok, true)
  assert.match(plus.credential.token, /\+/)
  assert.equal(/\s/.test(plus.credential.token), false)
})

test("上传 200+业务错误码归一为失败，不记 ok:true 假成功", async () => {
  configureHttp({ fetch: async () => new Response(JSON.stringify({ code: 500, msg: "上传被拒" }), { status: 200 }) })
  await assert.rejects(
    () => uploadFile({ token: "t", name: "a.png", buffer: Buffer.from("x"), mime: "image/png", timeoutMs: 500 }),
    (error) => {
      assert.equal(error.status, 502)
      assert.match(error.message, /上传被拒/)
      return true
    },
  )
  configureHttp({})
})

test("CDP socket 关闭时 pending 调用 reject，登录轮询不会永久挂死", async () => {
  const realWS = globalThis.WebSocket
  class DeadWS {
    constructor() {
      this.listeners = new Map()
      queueMicrotask(() => {
        for (const handler of this.listeners.get("open") || []) handler({})
        for (const handler of this.listeners.get("close") || []) handler({})
      })
    }
    addEventListener(type, handler) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(handler)
    }
    send() {}
    close() {}
  }
  globalThis.WebSocket = DeadWS
  try {
    const cdp = await connectCdp("ws://127.0.0.1:1/devtools/page/x")
    const startedAt = Date.now()
    // 必须走「关闭」立刻 reject，而不是 15s 超时兜底（否则测试假绿、关窗后每轮 poll 白等）
    await assert.rejects(() => cdp.send("Runtime.evaluate", { expression: "1" }), /关闭/)
    assert.ok(Date.now() - startedAt < 1000, `close-reject 耗时 ${Date.now() - startedAt}ms`)
  } finally {
    globalThis.WebSocket = realWS
  }
})
