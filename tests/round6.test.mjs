// 第六轮回归：pre-send 残留帧不抢答 / 强鉴权词不被 model 上下文吞
import test from "node:test"
import assert from "node:assert/strict"
import { runOpenClawChat } from "../src/chat.mjs"
import { isAuthMessage, isModelLevelMessage } from "../src/errors.mjs"
import { ensureConversations } from "../src/automation.mjs"
import { claimTask, claimAllTasks } from "../src/tasks.mjs"
import { optionsOf } from "../src/options.mjs"
import { jsonError, TodeskError } from "../src/errors.mjs"
import { TodeskPlugin, _internal } from "../index.mjs"
import { mkdirSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { configureHttp } from "../src/http.mjs"
import { request } from "../src/http.mjs"
import { fromAvailableModels } from "../src/models.mjs"
import { windowsOf } from "../src/usage.mjs"
import { extractJwtNearKey } from "../src/client.mjs"
import { normalizeCredential } from "../src/credential.mjs"
import { resolveLoginState } from "../src/session.mjs"
import { isCreditShortage } from "../src/http.mjs"

const TOKEN = "tok_" + "r".repeat(40)

class BaseWS {
  constructor(stale) {
    this.stale = stale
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
    if (frame.method === "sessions.create") {
      // chat.send 之前到达的复用会话残留帧（上一轮迟到 final）：不属于本轮，必须丢
      if (this.stale) this.fire("message", { data: JSON.stringify({ type: "event", event: "chat", payload: this.stale }) })
      return reply({ sessionKey: "agent:1:r6" })
    }
    if (frame.method === "chat.send") {
      reply({ runId: "MINE", runStarted: true })
      setTimeout(() => {
        this.fire("message", { data: JSON.stringify({ type: "event", event: "chat", payload: { sessionKey: "agent:1:r6", runId: "MINE", state: "delta", deltaText: "本轮" } }) })
        this.fire("message", { data: JSON.stringify({ type: "event", event: "chat", payload: { sessionKey: "agent:1:r6", runId: "MINE", state: "final", deltaText: "本轮" } }) })
      }, 0)
    }
  }
  close() {}
}

const run = (stale) =>
  runOpenClawChat({ token: TOKEN, messages: [{ role: "user", content: "hi" }], timeoutMs: 3000, idleTimeoutMs: 1500, openSocket: () => new BaseWS(stale) })

test("chat.send 之前的残留 final（无 runId）不抢答本轮", async () => {
  const turn = await run({ sessionKey: "agent:1:r6", state: "final", deltaText: "上一轮残留答案" })
  assert.equal(turn.text, "本轮")
})

test("chat.send 之前的残留 final（带别轮 runId）不抢答本轮", async () => {
  const turn = await run({ sessionKey: "agent:1:r6", runId: "PREV", state: "final", deltaText: "上一轮残留答案" })
  assert.equal(turn.text, "本轮")
})

test("chat.send 之前的残留 delta 不串进本轮正文（含流式推送）", async () => {
  const pieces = []
  const turn = await runOpenClawChat({
    token: TOKEN,
    messages: [{ role: "user", content: "hi" }],
    timeoutMs: 3000,
    idleTimeoutMs: 1500,
    onDelta: (p) => pieces.push(p),
    openSocket: () => new BaseWS({ sessionKey: "agent:1:r6", state: "delta", deltaText: "残留字" }),
  })
  assert.equal(turn.text, "本轮")
  assert.equal(pieces.join(""), "本轮", "残留 delta 被串进了流式推送")
})

test("强鉴权词不被 model 上下文排除吞掉；模型级拒绝仍不是鉴权", () => {
  assert.equal(isAuthMessage("token is invalid for this model gateway"), true)
  assert.equal(isAuthMessage("Client token is invalid or expired (model route)"), true)
  assert.equal(isAuthMessage("认证令牌无效：model 网关"), true)
  assert.equal(isAuthMessage("Unauthorized to use this model"), false)
  assert.equal(isModelLevelMessage("Unauthorized to use this model"), true)
  assert.equal(isAuthMessage("model requires premium token"), false)
})

class ErrWS extends BaseWS {
  constructor(message) {
    super(null)
    this.message = message
  }
  send(text) {
    const frame = JSON.parse(text)
    const reply = (p) => queueMicrotask(() => this.fire("message", { data: JSON.stringify({ type: "res", id: frame.id, ok: true, payload: p }) }))
    if (frame.method === "connect") return reply({ protocol: 3 })
    if (frame.method === "sessions.create") return reply({ sessionKey: "agent:1:r6e" })
    if (frame.method === "chat.send") {
      reply({ runId: "E1", runStarted: true })
      setTimeout(() => this.fire("message", { data: JSON.stringify({ type: "event", event: "chat", payload: { sessionKey: "agent:1:r6e", runId: "E1", state: "error", errorMessage: this.message } }) }), 0)
    }
  }
}

test("WS 错误文案：带 model 字样的真鉴权 → 401；模型级拒绝 → 403", async () => {
  await assert.rejects(
    () => runOpenClawChat({ token: TOKEN, messages: [{ role: "user", content: "hi" }], timeoutMs: 3000, idleTimeoutMs: 1500, openSocket: () => new ErrWS("token is invalid for this model gateway") }),
    (error) => error.status === 401 && error.code === "SESSION_EXPIRED",
  )
  await assert.rejects(
    () => runOpenClawChat({ token: TOKEN, messages: [{ role: "user", content: "hi" }], timeoutMs: 3000, idleTimeoutMs: 1500, openSocket: () => new ErrWS("Unauthorized to use this model") }),
    (error) => error.status === 403 && error.code === "model_not_allowed",
  )
})

test("刷对话遇 429 立即停（不顶着限流刷满 maxNew）", async () => {
  configureHttp({
    fetch: async () => new Response(JSON.stringify({ code: 200, data: { tasks: [], earned: 0, total: 0 } }), { status: 200, headers: { "content-type": "application/json" } }),
  })
  let sockets = 0
  const real = globalThis.WebSocket
  globalThis.WebSocket = class {
    constructor() {
      sockets += 1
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
      if (frame.method === "connect") {
        queueMicrotask(() => this.fire("message", { data: JSON.stringify({ type: "res", id: frame.id, ok: false, error: { message: "请求过于频繁，请稍后再试" } }) }))
      }
    }
    close() {}
  }
  try {
    const report = await ensureConversations({ token: TOKEN, maxNew: 5 })
    assert.equal(sockets, 1, "顶着 429 刷了多轮")
    assert.match(report.stopReason || "", /限流/)
  } finally {
    globalThis.WebSocket = real
    configureHttp({ fetch: undefined })
  }
})

test("剩余未知时 percentUsed 不编 used=0（积分窗口省略 used）", () => {
  const windows = windowsOf({ balance: { total: 3500 } })
  const credits = windows.find((w) => w.name === "积分")
  assert.equal(credits.used, undefined)
  assert.equal(credits.amount, undefined)
})

test("claimTask 200+空对象不报 ok（上游没确认完成）", async () => {
  configureHttp({ fetch: async () => new Response(JSON.stringify({ code: 200, data: {} }), { status: 200, headers: { "content-type": "application/json" } }) })
  try {
    const result = await claimTask({ token: TOKEN, taskId: "a" })
    assert.equal(result.ok, false)
    assert.match(result.error || "", /没确认完成/)
  } finally {
    configureHttp({ fetch: undefined })
  }
})

test("claimAllTasks 遇 401 立即停（不把剩余任务全试一遍）", async () => {
  let completes = 0
  configureHttp({
    fetch: async (url) => {
      const u = String(url)
      if (u.includes("/complete")) {
        completes += 1
        return new Response(JSON.stringify({ code: 200007, msg: "token invalid" }), { status: 401, headers: { "content-type": "application/json" } })
      }
      return new Response(
        JSON.stringify({ code: 200, data: { groups: [{ name: "G", tasks: ["a", "b", "c"].map((id) => ({ task_id: id, title: id, points: 10, is_completed: false })) }], earned: 0, total: 30 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    },
  })
  try {
    await claimAllTasks({ token: TOKEN })
    assert.equal(completes, 1)
  } finally {
    configureHttp({ fetch: undefined })
  }
})

// ack 延迟 5ms 模拟 RTT：残留帧（setTimeout 0）落在 send→ack 窗口里
class DelayWS {
  constructor({ ackRunId = "MINE", residualFinalRunId = "" } = {}) {
    this.ackRunId = ackRunId
    this.residualFinalRunId = residualFinalRunId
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
    if (frame.method === "sessions.create") return reply({ sessionKey: "agent:1:r6d" })
    if (frame.method === "chat.send") {
      setTimeout(() => this.fire("message", { data: JSON.stringify({ type: "res", id: frame.id, ok: true, payload: { runId: this.ackRunId, runStarted: true } }) }), 5)
      setTimeout(() => {
        this.fire("message", { data: JSON.stringify({ type: "event", event: "chat", payload: { sessionKey: "agent:1:r6d", state: "delta", deltaText: "残留字" } }) })
        this.fire("message", { data: JSON.stringify({ type: "event", event: "chat", payload: { sessionKey: "agent:1:r6d", ...(this.residualFinalRunId ? { runId: this.residualFinalRunId } : {}), state: "final", deltaText: "上一轮残留答案" } }) })
      }, 0)
      setTimeout(() => {
        this.fire("message", { data: JSON.stringify({ type: "event", event: "chat", payload: { sessionKey: "agent:1:r6d", runId: "MINE", state: "delta", deltaText: "本轮" } }) })
        this.fire("message", { data: JSON.stringify({ type: "event", event: "chat", payload: { sessionKey: "agent:1:r6d", runId: "MINE", state: "final", deltaText: "本轮" } }) })
      }, 10)
    }
  }
  close() {}
}

test("ack 窗口残留 final（无 runId）不抢答；残留 delta 不污染最终正文", async () => {
  const turn = await runOpenClawChat({ token: TOKEN, messages: [{ role: "user", content: "hi" }], timeoutMs: 3000, idleTimeoutMs: 1500, openSocket: () => new DelayWS() })
  assert.equal(turn.text, "本轮")
})

test("ack 窗口残留 final（带别轮 runId）不抢答", async () => {
  const turn = await runOpenClawChat({ token: TOKEN, messages: [{ role: "user", content: "hi" }], timeoutMs: 3000, idleTimeoutMs: 1500, openSocket: () => new DelayWS({ residualFinalRunId: "PREV" }) })
  assert.equal(turn.text, "本轮")
})

test("ack 不带 runId 时回放整段丢弃，靠 ack 后的 live 帧", async () => {
  const turn = await runOpenClawChat({ token: TOKEN, messages: [{ role: "user", content: "hi" }], timeoutMs: 3000, idleTimeoutMs: 1500, openSocket: () => new DelayWS({ ackRunId: "" }) })
  assert.equal(turn.text, "本轮")
})

test("429 retry-after=0 透传 0（立即重试语义），缺省才 60", () => {
  assert.equal(jsonError(429, "x", "rate_limit_error", "rate_limit_error", { retryAfter: 0 }).headers.get("retry-after"), "0")
  assert.equal(jsonError(429, "x", "rate_limit_error", "rate_limit_error", {}).headers.get("retry-after"), "60")
})

test("maxHistory 只认十进制串：0x10 / 1e2 回落默认 6", () => {
  assert.equal(optionsOf({ maxHistory: "0x10" }).maxHistory, 6)
  assert.equal(optionsOf({ maxHistory: "1e2" }).maxHistory, 6)
  assert.equal(optionsOf({ maxHistory: "3" }).maxHistory, 3)
  assert.equal(optionsOf({ maxHistory: 0 }).maxHistory, 0)
})

test("注入 fetch 抛 TimeoutError DOMException：目录不写失败缓存（第二次仍打网络）", async () => {
  let hits = 0
  configureHttp({
    fetch: async () => {
      hits += 1
      throw new DOMException("stub timeout", "TimeoutError")
    },
  })
  try {
    _internal.resetCatalogCache()
    await _internal.catalogFor(TOKEN)
    await _internal.catalogFor(TOKEN)
    assert.equal(hits, 2, "超时被记成目录接口挂了（失败缓存）")
  } finally {
    _internal.resetCatalogCache()
    configureHttp({ fetch: undefined })
  }
})

test("success 产物带 metadata.uid 与 expires（身份闸/refreshLead 可用）", async () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  const good = `${b64({ alg: "HS256" })}.${b64({ exp: Math.floor(Date.now() / 1000) + 86400, uid: 1001 })}.${"s".repeat(43)}`
  configureHttp({
    fetch: async () => new Response(JSON.stringify({ code: 200, data: { uid: 1001, nickname: "A" } }), { status: 200, headers: { "content-type": "application/json" } }),
  })
  try {
    const success = await _internal.completeLogin({ token: good, refreshToken: "" }, "回归")
    assert.equal(success.type, "success")
    assert.equal(success.metadata.uid, "1001")
    assert.ok(Number(success.expires) > Date.now())
  } finally {
    configureHttp({ fetch: undefined })
  }
})

test("refresh 路①不消耗盘上 refresh（跨账号/缺 meta.uid 都不轮换）", async () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  const jwt = (p) => `${b64({ alg: "HS256" })}.${b64(p)}.${"s".repeat(43)}`
  const diskB = jwt({ uid: 1002, sub: "diskB" })
  const refreshB = jwt({ sub: "rB" })
  const refreshA = jwt({ sub: "rA" })
  const currentA = jwt({ uid: 1001, sub: "curA" })
  const newA = jwt({ exp: Math.floor(Date.now() / 1000) + 86400, uid: 1001, sub: "newA" })
  const fakeBase = join(process.env.TEMP || "/tmp", `todesk-a6t-fakedisk-${process.pid}`)
  const leveldb = join(fakeBase, "todeskfake", "EBWebView", "Default", "Local Storage", "leveldb")
  mkdirSync(leveldb, { recursive: true })
  writeFileSync(join(leveldb, "000001.log"), Buffer.from(`ToDesk-Token-AI\x01\x00${diskB}\x00Refresh-Token-AI\x01\x00${refreshB}\x00`, "latin1"))
  const oldLocal = process.env.LOCALAPPDATA
  const oldRoam = process.env.APPDATA
  process.env.LOCALAPPDATA = fakeBase
  process.env.APPDATA = fakeBase
  const calls = []
  const userGets = []
  configureHttp({
    fetch: async (url, init) => {
      const u = String(url)
      const body = init?.body ? JSON.parse(init.body) : {}
      const auth = String(init?.headers?.authorization || "")
      if (u.includes("/refresh_token/update")) {
        calls.push(body.oldRefreshToken)
        return new Response(JSON.stringify({ code: 200, data: { access_token: newA, refresh_token: refreshA } }), { status: 200, headers: { "content-type": "application/json" } })
      }
      if (u.includes("/user/get") && auth === newA) {
        return new Response(JSON.stringify({ code: 200, data: { uid: 1001, nickname: "A" } }), { status: 200, headers: { "content-type": "application/json" } })
      }
      // 第七轮测试卫生：diskB 校验必须成功（uid 1002），否则路①在校验步就失败，
      // 身份闸根本没被走到，这个用例锁不住闸本身（审查 B 项实证空转）
      if (u.includes("/user/get") && auth === diskB) {
        userGets.push(auth)
        return new Response(JSON.stringify({ code: 200, data: { uid: 1002, nickname: "B" } }), { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response(JSON.stringify({ code: 200006, msg: "access token expired" }), { status: 401, headers: { "content-type": "application/json" } })
    },
  })
  try {
    const plugin = await TodeskPlugin({}, {})
    for (const metaUid of ["1001", null]) {
      calls.length = 0
      const result = await plugin.auth.refresh({
        access: currentA,
        key: currentA,
        refresh: refreshA,
        uid: "1001",
        metadata: { kind: "todesk-ai-token", label: "A", state: "verified", refreshToken: refreshA, ...(metaUid ? { uid: metaUid } : {}) },
      })
      assert.ok(!calls.includes(refreshB), "路①消耗了客户端的 refresh 轮换")
      assert.equal(result.access, newA)
    }
    assert.ok(userGets.includes(diskB), "diskB 校验没成功 → 身份闸没被走到，用例空转")
  } finally {
    process.env.LOCALAPPDATA = oldLocal
    process.env.APPDATA = oldRoam
    rmSync(fakeBase, { recursive: true, force: true })
    configureHttp({ fetch: undefined })
  }
})

const b64r = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const jwtFake = (header, payload, sigChars) => `${b64r(header)}.${b64r(payload)}.${"s".repeat(sigChars)}`

test("cleanJwt 按字符数剪签名：HS384/ES384/ES512 污染 +1 不再残留", () => {
  // 期望字节 48/96/132 被 3 整除 → 解码长度剪枝会永远残留 1 个污染字符（第六轮 P2-1）
  for (const [alg, bytes, cleanChars] of [["HS384", 48, 64], ["ES384", 96, 128], ["ES512", 132, 176]]) {
    const dirty = jwtFake({ alg }, { a: 1 }, cleanChars + 1) + "2"
    const buf = Buffer.from(`ToDesk-Token-AI\x00\x01${dirty}\x00trailing`, "latin1")
    assert.equal(extractJwtNearKey(buf, "ToDesk-Token-AI"), `${b64r({ alg })}.${b64r({ a: 1 })}.${"s".repeat(cleanChars)}`, `${alg} 剪枝残留`)
  }
  // 实测客户端非标准 alg HSb56（32 字节签名）：43 字符干净签名不被误剪
  const hsb = jwtFake({ alg: "HSb56" }, { userid: 1001 }, 43)
  assert.equal(extractJwtNearKey(Buffer.from(`ToDesk-Token-AI\x00\x01${hsb}\x00`, "latin1"), "ToDesk-Token-AI"), hsb)
})

test("tombstone gap 守卫：邻接别站 origin/键的 JWT 不拾（第六轮 P2-2）", () => {
  const other = jwtFake({ alg: "HS256" }, { a: 1 }, 43)
  const buf = Buffer.from(`ToDesk-Token-AI\x00\x01\x00\x00_https://other.example\x00\x01session\x00\x01${other}`, "latin1")
  assert.equal(extractJwtNearKey(buf, "ToDesk-Token-AI"), "")
  // 合法 trailer 字节仍能抠
  const ok = Buffer.from(`ToDesk-Token-AI\xd9\x02\x01${other}\x00`, "latin1")
  assert.equal(extractJwtNearKey(ok, "ToDesk-Token-AI"), other)
})

test("粘贴令牌：fragment 里 ?/# 后缀不被当成分隔符剥掉（第六轮 P3-1）", () => {
  const tok = "tok_" + "x".repeat(40)
  for (const input of [`cb#access_token=${tok}?state=s`, `cb#access_token=${tok}#extra`]) {
    const out = normalizeCredential(input)
    assert.equal(out.ok, true, input)
    assert.equal(out.credential.token, tok, input)
  }
})

test("isCreditShortage 覆盖英文宽写法（第六轮 P3-2）", () => {
  assert.equal(isCreditShortage("Insufficient account balance"), true)
  assert.equal(isCreditShortage("insufficient user quota"), true)
  assert.equal(isCreditShortage("余额不足"), true)
})

test("WS 路 429 错误体带积分命中词（第六轮 P2-4）", async () => {
  await assert.rejects(
    () => runOpenClawChat({ token: TOKEN, messages: [{ role: "user", content: "hi" }], timeoutMs: 3000, idleTimeoutMs: 1500, openSocket: () => new ErrWS("请求过于频繁，请稍后再试") }),
    (err) => {
      assert.equal(err.status, 429)
      assert.match(err.message, /积分|余额不足|额度不足/)
      return true
    },
  )
})

test("resolveLoginState 过期 + refresh 只发一次 POST（第六轮 P2-3）", async () => {
  const expired = jwtFake({ alg: "HS256" }, { exp: Math.floor(Date.now() / 1000) - 3600, uid: 1001 }, 43)
  const refreshed = jwtFake({ alg: "HS256" }, { exp: Math.floor(Date.now() / 1000) + 86400, uid: 1001 }, 43)
  let posts = 0
  configureHttp({
    fetch: async (url, init) => {
      const u = String(url)
      if (u.includes("/refresh_token/update")) {
        posts += 1
        return new Response(JSON.stringify({ code: 200, data: { access_token: refreshed, refresh_token: "r2" } }), { status: 200, headers: { "content-type": "application/json" } })
      }
      if (u.includes("/user/get")) {
        const auth = String(init?.headers?.authorization || "")
        if (auth === refreshed) return new Response(JSON.stringify({ code: 200, data: { uid: 1001, nickname: "A" } }), { status: 200, headers: { "content-type": "application/json" } })
        return new Response(JSON.stringify({ code: 200007, msg: "token invalid" }), { status: 401, headers: { "content-type": "application/json" } })
      }
      return new Response(JSON.stringify({ code: 200, data: {} }), { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  try {
    const resolved = await resolveLoginState({ token: expired, refreshToken: "r1" })
    assert.equal(resolved.ok, true)
    assert.equal(posts, 1, "同链发了两次 refresh POST：服务端已轮换时第二次必 200007")
  } finally {
    configureHttp({ fetch: undefined })
  }
})

test("注入 fetch 吞掉 abort 不 settle：请求超时仍落定 504（不死等）", async () => {
  configureHttp({
    fetch: () => new Promise(() => {}), // 既不响应超时也不响应取消
  })
  try {
    const t0 = Date.now()
    await assert.rejects(() => request("https://ai.todeskai.com", "/user/get", { token: TOKEN, timeoutMs: 300 }), (err) => {
      assert.equal(err.status, 504)
      return true
    })
    assert.ok(Date.now() - t0 < 3000, "超时后还挂着不返回")
  } finally {
    configureHttp({ fetch: undefined })
  }
})

test("目录项缺全部 id 字段：不拿展示名当上游 id（宁可不收）", () => {
  const catalog = fromAvailableModels({ data: [{ display_name: "只给展示名的模型", name: "展示名" }] })
  assert.deepEqual(catalog, {})
  const ok = fromAvailableModels({ data: [{ modelId: "model-x", display_name: "正常" }] })
  assert.ok(ok["tds-model--x"])
})