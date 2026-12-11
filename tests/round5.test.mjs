// 第五轮全面自检的回归锁：第四轮收紧 isAuthMessage 误删裸 Unauthorized 族（WS 真 401 误判 502）/
// 模型级拒绝映射 403 而非 502 / refresh①磁盘跟随 exp 严格 > 让不透明令牌永远不跟随。
import assert from "node:assert/strict"
import test from "node:test"

import { _internal, TodeskPlugin } from "../index.mjs"
import { isAuthMessage, isModelLevelMessage, TodeskError } from "../src/errors.mjs"
import { configureHttp, request } from "../src/http.mjs"
import { windowsOf } from "../src/usage.mjs"
import { accountLoginToAiApi } from "../src/session.mjs"
import { runOpenClawChat } from "../src/chat.mjs"
import { normalizeCredential } from "../src/credential.mjs"
import { extractJwtNearKey } from "../src/client.mjs"

const TOKEN = "tok_" + "r".repeat(40)

// 只回 chat.send 错误的网关替身（res 异步，时序与真实一致）
class ErrWS {
  static message = ""
  constructor() {
    this.listeners = new Map()
    queueMicrotask(() => {
      this.fire("open", {})
      this.fire("message", { data: JSON.stringify({ type: "event", event: "connect.challenge", payload: {} }) })
    })
  }
  addEventListener(t, h) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(h) }
  fire(t, e) { for (const h of this.listeners.get(t) || []) h(e) }
  send(text) {
    const frame = JSON.parse(text)
    const reply = (p) => queueMicrotask(() => this.fire("message", { data: JSON.stringify({ type: "res", id: frame.id, ok: true, payload: p }) }))
    if (frame.method === "connect") return reply({ protocol: 3 })
    if (frame.method === "sessions.create") return reply({ sessionKey: "agent:1:r5" })
    if (frame.method === "chat.send") {
      queueMicrotask(() => this.fire("message", { data: JSON.stringify({ type: "res", id: frame.id, ok: false, error: { message: ErrWS.message } }) }))
    }
  }
  close() {}
}

async function gatewayStatus(message) {
  const real = globalThis.WebSocket
  ErrWS.message = message
  globalThis.WebSocket = ErrWS
  try {
    await runOpenClawChat({ token: TOKEN, messages: [{ role: "user", content: "hi" }], timeoutMs: 3000, idleTimeoutMs: 1500, openSocket: (url) => new ErrWS(url) })
    return 0
  } catch (error) {
    return error.status
  } finally {
    globalThis.WebSocket = real
  }
}

test("裸 Unauthorized / invalid or expired 仍判真鉴权失败（模型级/订阅级除外）", () => {
  assert.equal(isAuthMessage("Unauthorized"), true)
  assert.equal(isAuthMessage("unauthorized"), true)
  assert.equal(isAuthMessage("session invalid or expired"), true)
  assert.equal(isAuthMessage("Unauthorized to use this model"), false)
  assert.equal(isAuthMessage("subscription invalid or expired"), false)
  assert.equal(isAuthMessage("model requires premium token, token invalid for this tier"), false)
  assert.equal(isModelLevelMessage("Unauthorized to use this model"), true)
  assert.equal(isModelLevelMessage("Unauthorized"), false)
})

test("WS 网关错误映射：裸 Unauthorized→401，模型级→403，普通上游错→502", async () => {
  assert.equal(await gatewayStatus("Unauthorized"), 401)
  assert.equal(await gatewayStatus("Unauthorized to use this model"), 403)
  assert.equal(await gatewayStatus("upstream exploded"), 502)
})

test("query+fragment 混合：token 值不吞 #fragment", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9." + "p".repeat(30) + ".sig"
  const parsed = normalizeCredential(`https://x/cb?token=${jwt}&refresh_token=rr#state=abc`)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.credential.token, jwt)
  assert.equal(parsed.credential.refreshToken, "rr")
})

test("query+fragment 混合：令牌在 fragment 时不被 query 段丢掉", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9." + "p".repeat(30) + ".sig"
  const parsed = normalizeCredential(`https://x/cb?state=abc#access_token=${jwt}&refresh_token=rr`)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.credential.token, jwt)
  const upper = normalizeCredential(`https://x/cb?state=abc&x=1#Access_Token=${jwt}`)
  assert.equal(upper.ok, true)
  assert.equal(upper.credential.token, jwt)
})

// 真 HS256 签名 43 字符（32 字节）；污染字节 '2_https' 接在签名后
const REAL_SIG = "s".repeat(43)
const REAL_JWT = `eyJhbGciOiJIUzI1NiJ9.${"p".repeat(30)}.${REAL_SIG}`

test("leveldb 直扫：JWT 尾巴吃到下一条记录字节时剪回真签名", () => {
  const polluted = Buffer.from(`ToDesk-Token-AI\x00\x01${REAL_JWT}2_https://x\x00`, "latin1")
  assert.equal(extractJwtNearKey(polluted, "ToDesk-Token-AI"), REAL_JWT)
  const dotByte = Buffer.from(`ToDesk-Token-AI\x00\x01${REAL_JWT}.nextrecord`, "latin1")
  assert.equal(extractJwtNearKey(dotByte, "ToDesk-Token-AI"), REAL_JWT)
  const clean = Buffer.from(`ToDesk-Token-AI\x00\x01${REAL_JWT}\x00\x00`, "latin1")
  assert.equal(extractJwtNearKey(clean, "ToDesk-Token-AI"), REAL_JWT)
})

test("ack 窗口内别轮 final 不抢答：缓冲到 runId 登记后按归属放行", async () => {
  const real = globalThis.WebSocket
  class RaceWS {
    constructor() {
      this.listeners = new Map()
      queueMicrotask(() => {
        this.fire("open", {})
        this.fire("message", { data: JSON.stringify({ type: "event", event: "connect.challenge", payload: {} }) })
      })
    }
    addEventListener(t, h) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(h) }
    fire(t, e) { for (const h of this.listeners.get(t) || []) h(e) }
    send(text) {
      const frame = JSON.parse(text)
      const reply = (p) => queueMicrotask(() => this.fire("message", { data: JSON.stringify({ type: "res", id: frame.id, ok: true, payload: p }) }))
      if (frame.method === "connect") return reply({ protocol: 3 })
      if (frame.method === "sessions.create") return reply({ sessionKey: "agent:1:r5" })
      if (frame.method === "chat.send") {
        // 别轮 final 故意早于 ack 续体（runId 未登记窗口）
        this.fire("message", { data: JSON.stringify({ type: "event", event: "chat", payload: { sessionKey: "agent:1:r5", runId: "OTHER", state: "final", deltaText: "别轮的完整回答" } }) })
        reply({ runId: "MINE", runStarted: true })
        setTimeout(() => {
          this.fire("message", { data: JSON.stringify({ type: "event", event: "chat", payload: { sessionKey: "agent:1:r5", runId: "MINE", state: "delta", deltaText: "本轮" } }) })
          this.fire("message", { data: JSON.stringify({ type: "event", event: "chat", payload: { sessionKey: "agent:1:r5", runId: "MINE", state: "final", deltaText: "本轮" } }) })
        }, 0)
      }
    }
    close() {}
  }
  globalThis.WebSocket = RaceWS
  try {
    const turn = await runOpenClawChat({ token: TOKEN, messages: [{ role: "user", content: "hi" }], timeoutMs: 3000, idleTimeoutMs: 1500, openSocket: (url) => new RaceWS(url) })
    assert.equal(turn.text, "本轮")
  } finally {
    globalThis.WebSocket = real
  }
})

test("磁盘跟随新旧闸：exp 更晚才跟；两边都无 exp（不透明令牌）交给身份闸后跟随", () => {
  assert.equal(_internal.shouldFollowDisk(2000, 1000), true)
  assert.equal(_internal.shouldFollowDisk(1000, 2000), false)
  assert.equal(_internal.shouldFollowDisk(1000, 1000), false)
  assert.equal(_internal.shouldFollowDisk(0, 0), true)
  assert.equal(_internal.shouldFollowDisk(0, 2000), false)
  assert.equal(_internal.shouldFollowDisk(2000, 0), true)
})

test("磁盘跟随身份闸：缺任一边 uid 就拒跟随（防跨账号静默换凭据）", () => {
  const d = (metaUid, diskUid) => _internal.diskFollowDecision({ metaUid, diskUid, diskExp: 0, currentExp: 0 }).sameAccount
  assert.equal(d("1", "1"), true)
  assert.equal(d("1", "2"), false)
  assert.equal(d("", "2"), false)
  assert.equal(d("1", ""), false)
  assert.equal(d(null, null), false)
})

const jsonRes = (data, status = 200) =>
  new Response(JSON.stringify({ code: 200, data }), { status, headers: { "content-type": "application/json" } })

test("目录拉取自身超时（TodeskError 499）不写失败缓存：下次立刻重试", async () => {
  _internal.resetCatalogCache()
  let hits = 0
  configureHttp({
    fetch: async () => {
      hits += 1
      throw new TodeskError("目录接口超时", { status: 499, code: "aborted" })
    },
  })
  try {
    const a = await _internal.catalogFor(TOKEN)
    const b = await _internal.catalogFor(TOKEN)
    assert.ok(Object.keys(a).length > 0)
    assert.ok(Object.keys(b).length > 0)
    assert.equal(hits, 2, "超时被记成失败缓存，30s 内不再重试")
  } finally {
    _internal.resetCatalogCache()
    configureHttp({ fetch: undefined })
  }
})

test("工厂不再把已装配的 fetch stub 清成 null（离线用例不偷出网）", async () => {
  let hits = 0
  configureHttp({ fetch: async () => { hits += 1; return jsonRes([]) } })
  try {
    await TodeskPlugin({}, {})
    _internal.resetCatalogCache()
    await _internal.catalogFor(TOKEN)
    assert.equal(hits, 1)
  } finally {
    _internal.resetCatalogCache()
    configureHttp({ fetch: undefined })
  }
})

test("账号交换路 200+null 用户不再记 verified", async () => {
  configureHttp({
    fetch: async (url) => {
      const u = String(url)
      if (u.includes("/user/login/token")) return jsonRes({ token: "new_" + "t".repeat(40), refreshToken: "r2" })
      if (u.includes("/user/get")) return jsonRes(null)
      return jsonRes({})
    },
  })
  try {
    const resolved = await accountLoginToAiApi({ accountToken: "acc_" + "t".repeat(40) })
    assert.equal(resolved.ok, false)
  } finally {
    configureHttp({ fetch: undefined })
  }
})

test("业务码 200006（access 过期应续期）映射 401 交宿主 refresh", async () => {
  configureHttp({
    fetch: async () => new Response(JSON.stringify({ code: 200006, message: "access token expired" }), { status: 200, headers: { "content-type": "application/json" } }),
  })
  try {
    await assert.rejects(
      () => request("https://ai.todeskai.com/aiApi", "/user/balance/summary", { token: TOKEN }),
      (error) => error.status === 401 && error.code === "SESSION_EXPIRED",
    )
  } finally {
    configureHttp({ fetch: undefined })
  }
})

test("每日 used 越界不钳成 100/0：标数据异常且省略 used（第八轮修正）", () => {
  const over = windowsOf({ quota: { dailyUsage: { usedPercentage: 150, granted: 100 } } })
  const dailyOver = over.find((w) => w.name === "每日免费额度")
  assert.equal(dailyOver.used, undefined)
  assert.match(dailyOver.display, /数据异常/)
  const neg = windowsOf({ quota: { dailyUsage: { used: -5, granted: 100 } } })
  const dailyNeg = neg.find((w) => w.name === "每日免费额度")
  assert.equal(dailyNeg.used, undefined)
  assert.match(dailyNeg.display, /数据异常/)
})

test("checkin：daily 节流文案「请勿重复提交」记失败而非已领；signin 嵌套 points 认得", async () => {
  const plugin = await TodeskPlugin({}, {})
  configureHttp({
    fetch: async (url) => {
      const u = String(url)
      if (u.includes("/user/signin/claim")) return jsonRes({ success: true, data: { points: 20 } })
      if (u.includes("/user/scores/claim")) return jsonRes({ success: false, msg: "系统繁忙，请勿重复提交" })
      return jsonRes({})
    },
  })
  try {
    const result = await plugin.auth.checkin(async () => ({ key: TOKEN }))
    assert.equal(result.outcome, "failed", JSON.stringify(result))
    assert.equal(result.credit, 20, JSON.stringify(result))
    assert.match(result.message, /签到 \+20/)
    assert.match(result.message, /每日积分失败|失败/)
  } finally {
    configureHttp({ fetch: undefined })
  }
})

test("网关 balance.change 真实扣费增量进 turn.creditDelta", async () => {
  class BalanceWS {
    constructor() {
      this.listeners = new Map()
      queueMicrotask(() => {
        this.fire("open", {})
        this.fire("message", { data: JSON.stringify({ type: "event", event: "connect.challenge", payload: {} }) })
      })
    }
    addEventListener(t, h) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(h) }
    fire(t, e) { for (const h of this.listeners.get(t) || []) h(e) }
    send(text) {
      const frame = JSON.parse(text)
      const reply = (p) => queueMicrotask(() => this.fire("message", { data: JSON.stringify({ type: "res", id: frame.id, ok: true, payload: p }) }))
      if (frame.method === "connect") return reply({ protocol: 3 })
      if (frame.method === "sessions.create") return reply({ sessionKey: "agent:1:r5b" })
      if (frame.method === "chat.send") {
        reply({ runId: "B1", runStarted: true })
        setTimeout(() => {
          this.fire("message", { data: JSON.stringify({ type: "event", event: "balance.change", payload: { amount: -1 } }) })
          this.fire("message", { data: JSON.stringify({ type: "event", event: "chat", payload: { sessionKey: "agent:1:r5b", runId: "B1", state: "final", deltaText: "收到" } }) })
        }, 0)
      }
    }
    close() {}
  }
  const turn = await runOpenClawChat({ token: TOKEN, messages: [{ role: "user", content: "hi" }], timeoutMs: 3000, idleTimeoutMs: 1500, openSocket: (url) => new BalanceWS(url) })
  assert.equal(turn.creditDelta, -1)
})