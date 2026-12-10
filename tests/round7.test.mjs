// 第七轮回归：hung 定时器泄漏 / 上传吞取消死等 / input_text 丢内容 / refresh 并发双 POST
import test from "node:test"
import assert from "node:assert/strict"
import { configureHttp, request } from "../src/http.mjs"
import { uploadFile } from "../src/automation.mjs"
import { flattenMessages } from "../src/chat.mjs"
import { refreshAccessToken } from "../src/api.mjs"

test("L-1：快速完成的请求不再留下 hung 赛跑定时器（进程不被拖住）", async () => {
  configureHttp({ fetch: async () => new Response(JSON.stringify({ code: 200, data: { ok: 1 } }), { status: 200 }) })
  // 先空转 150ms，让 runner 里更早的定时器都清干净，取基线
  await new Promise((r) => setTimeout(r, 150))
  const base = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length
  await request("https://stub.example/aiApi", "/user/get", { token: "t", timeoutMs: 100 })
  const after = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length
  assert.ok(after <= base, `请求完成后 hung 定时器还挂着：base=${base} after=${after}`)
})

test("L-2：注入 fetch 吞取消时上传按 timeoutMs 兜底 504，不挂死", async () => {
  configureHttp({ fetch: () => new Promise(() => {}) })
  const watchdog = new Promise((r) => setTimeout(() => r("HUNG"), 1500))
  const startedAt = Date.now()
  const outcome = await Promise.race([
    uploadFile({ token: "t", name: "a.png", buffer: Buffer.from("x"), mime: "image/png", timeoutMs: 200 }).then(
      () => "resolved",
      (error) => `status=${error.status}`,
    ),
    watchdog,
  ])
  assert.equal(outcome, "status=504", `上传挂死或错误映射不对：${outcome}`)
  assert.ok(Date.now() - startedAt < 1400, "上传在 timeoutMs+100ms 内落定")
})

test("L-3：input_text / output_text 块不再被丢（与 messages.mjs TEXT_TYPES 对齐）", () => {
  const { turns } = flattenMessages([
    { role: "user", content: [{ type: "input_text", text: "你好" }, { type: "output_text", text: "世界" }] },
  ])
  assert.equal(turns.length, 1, "input_text 轮次被整条丢掉")
  assert.equal(turns[0].text, "你好\n世界")
})

test("L-5：并发 refresh 同一条 refreshToken 只发一次 POST，两边拿到同一份新凭据", async () => {
  let posts = 0
  configureHttp({
    fetch: async (url) => {
      if (String(url).includes("/user/refresh_token/update")) {
        posts += 1
        await new Promise((r) => setTimeout(r, 30))
        return new Response(JSON.stringify({ code: 200, data: { access_token: "newA", refresh_token: "rB" } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 200, data: {} }), { status: 200 })
    },
  })
  const [a, b] = await Promise.all([
    refreshAccessToken({ accessToken: "oldA", refreshToken: "r1" }),
    refreshAccessToken({ accessToken: "oldA", refreshToken: "r1" }),
  ])
  assert.equal(posts, 1, `并发 refresh 发了 ${posts} 次 POST（轮换不可逆，第二次必 200007）`)
  assert.equal(a.access_token, "newA")
  assert.equal(b.refresh_token, "rB")
})

test("L-5：单飞不吞后续真重试——在途 POST 落定后再次调用仍会发新 POST", async () => {
  let posts = 0
  configureHttp({
    fetch: async (url) => {
      if (String(url).includes("/user/refresh_token/update")) {
        posts += 1
        await new Promise((r) => setTimeout(r, 10))
        return new Response(JSON.stringify({ code: 200, data: { access_token: `n${posts}`, refresh_token: `r${posts}` } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 200, data: {} }), { status: 200 })
    },
  })
  const first = await refreshAccessToken({ accessToken: "a", refreshToken: "s1" })
  const second = await refreshAccessToken({ accessToken: "a", refreshToken: "s1" })
  assert.equal(posts, 2, "在途单飞被误当缓存，吞掉了后续真重试")
  assert.equal(first.access_token, "n1")
  assert.equal(second.access_token, "n2")
})

test("L-3 对偶：image 块仍被 findNonTextPart 拦住（不被 textOf 静默吞）", async () => {
  const { findNonTextPart } = await import("../src/messages.mjs")
  assert.equal(findNonTextPart([{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }]), "image_url")
})

// ---------- 第七轮两路独立审查的确认项回归 ----------

test("L7-1：并发 refresh 一方取消不打断共享 POST，另一方仍拿到新凭据", async () => {
  let posts = 0
  configureHttp({
    fetch: async (url, init) => {
      if (String(url).includes("/user/refresh_token/update")) {
        posts += 1
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 80)
          init?.signal?.addEventListener?.("abort", () => {
            clearTimeout(timer)
            reject(new DOMException("aborted", "AbortError"))
          })
        })
        return new Response(JSON.stringify({ code: 200, data: { access_token: "newA", refresh_token: "rB" } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 200, data: {} }), { status: 200 })
    },
  })
  const controller = new AbortController()
  const callerA = refreshAccessToken({ accessToken: "oldA", refreshToken: "rX", signal: controller.signal })
  const callerB = refreshAccessToken({ accessToken: "oldA", refreshToken: "rX" })
  setTimeout(() => controller.abort(), 30)
  const [a, b] = await Promise.allSettled([callerA, callerB])
  assert.equal(a.status, "rejected", "取消方应拿 499")
  assert.equal(a.reason.status, 499)
  assert.equal(b.status, "fulfilled", `没取消的一方被共享 abort 打断：${b.status} ${b.reason?.message}`)
  assert.equal(b.value.access_token, "newA")
  assert.equal(posts, 1)
})

test("L7-4：claimConfirmed 只认正向确认，data:null/{} 不算成功", async () => {
  const { claimConfirmed, claimSignIn } = await import("../src/tasks.mjs")
  assert.equal(claimConfirmed(null), false)
  assert.equal(claimConfirmed({}), false)
  assert.equal(claimConfirmed({ points: 0 }), false)
  assert.equal(claimConfirmed({ points: 5 }), true)
  assert.equal(claimConfirmed({ success: true }), true)
  assert.equal(claimConfirmed({ success: false, msg: "今日已领取" }), true, "幂等已领是终态确认")
  configureHttp({ fetch: async () => new Response(JSON.stringify({ code: 200, data: null }), { status: 200 }) })
  const result = await claimSignIn({ token: "t" })
  assert.equal(result.ok, false, "data:null 被记成签到成功")
})

test("L7-4：上传空信封不算成功（没有文件信息就抛 502）", async () => {
  configureHttp({ fetch: async () => new Response(JSON.stringify({ code: 0, data: null }), { status: 200 }) })
  await assert.rejects(
    uploadFile({ token: "t", name: "a.png", buffer: Buffer.from("x"), mime: "image/png", timeoutMs: 1000 }),
    (error) => error.status === 502,
  )
})

test("L7-7：单引号/反引号包裹的令牌对称剥掉", async () => {
  const { normalizeCredential } = await import("../src/credential.mjs")
  const jwt = "eyJhbGciOiJIUzI1NiJ9." + "eyJ1c2VyaWQiOjF9." + "s".repeat(43)
  for (const wrapped of [`'${jwt}'`, `\`${jwt}\``, `"${jwt}"`]) {
    const parsed = normalizeCredential(wrapped)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.credential.token, jwt, `包裹没剥干净：${wrapped.slice(0, 1)}`)
  }
})

test("C7-1：本地过期但 refresh 可用的账号，usage 不标粘性 expired", async () => {
  const { TodeskPlugin } = await import("../index.mjs")
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url")
  const expiredJwt = `${b64({ alg: "HS256" })}.${b64({ userid: 1, exp: Math.floor(Date.now() / 1000) - 3600 })}.${"s".repeat(43)}`
  const plugin = await TodeskPlugin({}, {})
  const result = await plugin.auth.usage(async () => ({ key: expiredJwt, refresh: "rStillAlive" }))
  assert.equal(result.signIn, undefined, `可续期账号被标粘性 expired：${JSON.stringify(result)}`)
  assert.match(result.note || "", /续期/)
})

test("C7-2：未知模型 404 早退也移除 outerSignal 监听器（不累积闭包）", async () => {
  const { TodeskPlugin } = await import("../index.mjs")
  configureHttp({
    fetch: async (url) => {
      if (String(url).includes("/models/available")) {
        return new Response(JSON.stringify({ code: 200, data: [{ modelId: "known-model", enabled: true }] }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 200, data: {} }), { status: 200 })
    },
  })
  const plugin = await TodeskPlugin({}, {})
  const loader = await plugin.auth.loader(async () => ({ key: "tok_" + "r".repeat(40) }))
  const controller = new AbortController()
  const signal = controller.signal
  let added = 0
  let removed = 0
  const origAdd = signal.addEventListener.bind(signal)
  const origRemove = signal.removeEventListener.bind(signal)
  signal.addEventListener = (type, handler, opts) => { added += 1; return origAdd(type, handler, opts) }
  signal.removeEventListener = (type, handler, opts) => { removed += 1; return origRemove(type, handler, opts) }
  for (let i = 0; i < 3; i += 1) {
    const response = await loader.fetch("https://ai.todeskai.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "no-such-model", messages: [{ role: "user", content: "hi" }] }),
      signal,
    })
    assert.equal(response.status, 404)
  }
  assert.equal(added, removed, `404 早退泄漏监听器：added=${added} removed=${removed}`)
})

test("B2：部分键 extra.input 与 rawOptions 合并，不整份遮蔽用户显式关掉的开关", async () => {
  const { TodeskPlugin } = await import("../index.mjs")
  const calls = []
  configureHttp({
    fetch: async (url) => {
      calls.push(String(url))
      return new Response(JSON.stringify({ code: 200, data: { points: 5 } }), { status: 200 })
    },
  })
  const plugin = await TodeskPlugin({}, { auto_daily_signin: false })
  await plugin.auth.checkin(async () => ({ key: "tok_" + "r".repeat(40) }), "todeskai", { input: { auto_tasks: false } })
  assert.ok(!calls.some((url) => url.includes("/signin/claim")), "用户关掉的自动签到被部分键 input 绕过")
})

test("B4：final 里 tool_result/image 块的 .text 不混进正文", async () => {
  const { runOpenClawChat } = await import("../src/chat.mjs")
  class BlockWS {
    constructor() {
      this.listeners = new Map()
      queueMicrotask(() => {
        this.fire("open", {})
        this.fire("message", { data: JSON.stringify({ type: "event", event: "connect.challenge", payload: {} }) })
      })
    }
    addEventListener(type, handler) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(handler) }
    fire(type, event) { for (const handler of this.listeners.get(type) || []) handler(event) }
    send(text) {
      const frame = JSON.parse(text)
      const reply = (payload) => queueMicrotask(() => this.fire("message", { data: JSON.stringify({ type: "res", id: frame.id, ok: true, payload }) }))
      if (frame.method === "connect") return reply({ protocol: 3 })
      if (frame.method === "sessions.create") return reply({ sessionKey: "agent:1:b4" })
      if (frame.method === "chat.send") {
        reply({ runId: "B4", runStarted: true })
        setTimeout(() => {
          this.fire("message", { data: JSON.stringify({ type: "event", event: "chat", payload: { sessionKey: "agent:1:b4", runId: "B4", state: "final", message: { content: [
            { type: "tool_result", text: "TOOL_SECRET_OUTPUT" },
            { type: "image", text: "image caption" },
            { type: "text", text: "正常回答" },
          ] } } }) })
        }, 0)
      }
    }
    close() {}
  }
  const turn = await runOpenClawChat({
    token: "tok_" + "r".repeat(40),
    messages: [{ role: "user", content: "hi" }],
    timeoutMs: 3000,
    idleTimeoutMs: 1500,
    openSocket: () => new BlockWS(),
  })
  assert.equal(turn.text, "正常回答", `工具产物/图注混进正文：${turn.text}`)
})

test("B1：chat.send 失败清掉缓存会话键，下一轮重新 create 而不是拿死键持续 502", async () => {
  const { runOpenClawChat } = await import("../src/chat.mjs")
  let creates = 0
  let failSend = false
  class PoisonWS {
    constructor() {
      this.listeners = new Map()
      queueMicrotask(() => {
        this.fire("open", {})
        this.fire("message", { data: JSON.stringify({ type: "event", event: "connect.challenge", payload: {} }) })
      })
    }
    addEventListener(type, handler) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(handler) }
    fire(type, event) { for (const handler of this.listeners.get(type) || []) handler(event) }
    send(text) {
      const frame = JSON.parse(text)
      const reply = (payload, ok = true) => queueMicrotask(() => this.fire("message", { data: JSON.stringify({ type: "res", id: frame.id, ok, payload }) }))
      if (frame.method === "connect") return reply({ protocol: 3 })
      if (frame.method === "sessions.create") { creates += 1; return reply({ sessionKey: `agent:1:b1-${creates}` }) }
      if (frame.method === "chat.send") {
        if (failSend) return reply({ error: "session not found" }, false)
        reply({ runId: "B1", runStarted: true })
        setTimeout(() => {
          this.fire("message", { data: JSON.stringify({ type: "event", event: "chat", payload: { sessionKey: frame.params?.sessionKey, runId: "B1", state: "final", deltaText: "回答" } }) })
        }, 0)
      }
    }
    close() {}
  }
  const run = () => runOpenClawChat({
    token: "tok_" + "r".repeat(40),
    messages: [{ role: "user", content: "hi" }],
    sessionId: "b1-session",
    timeoutMs: 3000,
    idleTimeoutMs: 1500,
    openSocket: () => new PoisonWS(),
  })
  await run() // 缓存会话键
  failSend = true
  await assert.rejects(run()) // 网关判死缓存键
  failSend = false
  const turn = await run() // 必须重新 create，而不是拿死键
  assert.equal(turn.text, "回答")
  assert.ok(creates >= 2, `死键没被清掉，creates=${creates}`)
})