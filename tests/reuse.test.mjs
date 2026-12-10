import assert from "node:assert/strict"
import test from "node:test"

import {
  cachedSessionKey,
  isCreditShortage,
  rememberSessionKey,
  resetSessionCache,
  sessionKeyFor,
} from "../src/chat.mjs"
import { configureHttp, httpFetch, isCreditShortage as isCreditShortageHttp, request } from "../src/http.mjs"

test("会话键缓存：记住网关返回的 sessionKey，下一轮直接复用", () => {
  resetSessionCache()
  assert.equal(cachedSessionKey("conv-1"), "")
  rememberSessionKey("conv-1", "agent:1092776:abc")
  assert.equal(cachedSessionKey("conv-1"), "agent:1092776:abc")
  // 不同会话互不串
  assert.equal(cachedSessionKey("conv-2"), "")
  resetSessionCache()
  assert.equal(cachedSessionKey("conv-1"), "")
})

test("过期缓存自动失效（TTL 30 分钟）", () => {
  resetSessionCache()
  const realNow = Date.now
  const t0 = 1_700_000_000_000
  Date.now = () => t0
  try {
    rememberSessionKey("conv-exp", "agent:1:x")
    assert.equal(cachedSessionKey("conv-exp"), "agent:1:x")
    Date.now = () => t0 + 31 * 60_000
    assert.equal(cachedSessionKey("conv-exp"), "", "超过 30 分钟就该重建会话")
  } finally {
    Date.now = realNow
    resetSessionCache()
  }
})

test("sessionKeyFor：有 sessionId 稳定，没有就唯一", () => {
  assert.equal(sessionKeyFor("m", "abc"), sessionKeyFor("m", "abc"))
  assert.notEqual(sessionKeyFor("m"), sessionKeyFor("m"))
})

test("余额不足识别：不是账号失效，也不是上游故障", () => {
  assert.equal(isCreditShortage("余额不足"), true)
  assert.equal(isCreditShortage("积分不足，请充值"), true)
  assert.equal(isCreditShortage("Insufficient credits"), true)
  assert.equal(isCreditShortage("令牌不被接受"), false)
  assert.equal(isCreditShortage("Bad gateway"), false)
  assert.equal(isCreditShortageHttp("余额不足"), true)
})

test("http：用宿主注入的 fetch，而不是全局 fetch", async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify({ code: 0, data: { ok: 1 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error("不该用全局 fetch")
  }
  configureHttp({ fetch: fakeFetch })
  try {
    const data = await request("https://ai.todeskai.com/aiApi", "/user/get", { token: "tok" })
    assert.deepEqual(data, { ok: 1 })
    assert.equal(calls.length, 1)
    assert.match(calls[0].url, /aiApi\/user\/get$/)
    // 裸 token 头（不带 Bearer）
    assert.equal(calls[0].init.headers.authorization, "tok")
  } finally {
    configureHttp({})
    globalThis.fetch = realFetch
  }
  assert.equal(httpFetch(), globalThis.fetch)
})

test("http：200009（Client token is invalid）归成 401 / SESSION_EXPIRED", async () => {
  const realFetch = globalThis.fetch
  configureHttp({
    fetch: async () =>
      new Response(JSON.stringify({ code: 200009, msg: "Client token is invalid or expired" }), { status: 200 }),
  })
  try {
    await assert.rejects(
      () => request("https://ai.todeskai.com/aiApi", "/user/get", { token: "tok" }),
      (error) => {
        assert.equal(error.status, 401)
        assert.equal(error.code, "SESSION_EXPIRED")
        assert.equal(error.business, "200009")
        return true
      },
    )
  } finally {
    configureHttp({})
    globalThis.fetch = realFetch
  }
})

test("http：业务「余额不足」归成 402，别让上层当上游故障重试", async () => {
  const realFetch = globalThis.fetch
  configureHttp({
    fetch: async () => new Response(JSON.stringify({ code: 400001, msg: "余额不足" }), { status: 200 }),
  })
  try {
    await assert.rejects(
      () => request("https://ai.todeskai.com/aiApi", "/user/tasks", { token: "tok" }),
      (error) => {
        assert.equal(error.status, 402)
        assert.equal(error.code, "insufficient_quota")
        return true
      },
    )
  } finally {
    configureHttp({})
    globalThis.fetch = realFetch
  }
})
