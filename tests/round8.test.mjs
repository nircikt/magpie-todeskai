// 第八轮回归：usage 越界 / 文本块对齐 / 200012 / CDP 握手超时 / findPageTarget signal
import test from "node:test"
import assert from "node:assert/strict"

const base = new URL("../", import.meta.url).href
const { windowsOf } = await import(new URL("../src/usage.mjs", import.meta.url).href)
const { findNonTextPart } = await import(new URL("../src/messages.mjs", import.meta.url).href)
const { flattenMessages } = await import(new URL("../src/chat.mjs", import.meta.url).href)
const { connectCdp, findPageTarget } = await import(new URL("../src/browser.mjs", import.meta.url).href)
const { configureHttp, request } = await import(new URL("../src/http.mjs", import.meta.url).href)

test("round8: 积分 remaining 超过 total 不写 used:0", () => {
  const [window] = windowsOf({ balance: { total: 100, remaining: 150 }, quota: null })
  assert.equal(window.used, undefined)
  assert.equal(window.limit, 100)
  assert.match(window.display, /数据异常/)
})

test("round8: 每日 used 越界不钳成 0/100", () => {
  const [negative] = windowsOf({ balance: null, quota: { dailyUsage: { granted: 100, used: -5 } } })
  assert.equal(negative.used, undefined)
  assert.match(negative.display, /数据异常/)
  const [over] = windowsOf({ balance: null, quota: { dailyUsage: { granted: 100, used: 150 } } })
  assert.equal(over.used, undefined)
  assert.match(over.display, /数据异常/)
})

test("round8: 无 text 字段的文本块被入口拒绝，与 flatten 对齐", () => {
  const messages = [{ role: "user", content: [{ type: "text" }] }]
  assert.ok(findNonTextPart(messages))
  const { turns } = flattenMessages(messages)
  assert.equal(turns.length, 0)
})

test("round8: refresh 未到期码 200012 不报 502 上游故障", async () => {
  configureHttp({
    fetch: async () =>
      new Response(JSON.stringify({ code: 200012, msg: "not expired" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  })
  await assert.rejects(
    request("https://a.example/base", "x", { token: "t" }),
    (error) => error.status === 409 && error.code === "not_due" && error.business === "200012",
  )
})

test("round8: connectCdp 半开握手在超时内 reject，不留开放定时器", async () => {
  // 用一个永远不触发 open 的 EventTarget 替身；只验超时逻辑，不碰真实 WebSocket
  const OriginalWebSocket = globalThis.WebSocket
  globalThis.WebSocket = class {
    constructor() {
      this.readyState = 0
      this.listeners = {}
    }
    addEventListener(type, fn) {
      ;(this.listeners[type] ||= []).push(fn)
    }
    close() { }
  }
  try {
    await assert.rejects(connectCdp("ws://127.0.0.1:1/x", { timeoutMs: 60 }), /CDP 握手超时/)
  } finally {
    globalThis.WebSocket = OriginalWebSocket
  }
})

test("round8: findPageTarget 接受 signal，取消后快速返回", async () => {
  const OriginalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    await new Promise((resolve) => setTimeout(resolve, 300))
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } })
  }
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 50)
  try {
    const start = Date.now()
    const target = await findPageTarget("http://127.0.0.1:1", { timeoutMs: 5000, signal: controller.signal })
    assert.equal(target, "")
    assert.ok(Date.now() - start < 1000)
  } finally {
    globalThis.fetch = OriginalFetch
  }
})
