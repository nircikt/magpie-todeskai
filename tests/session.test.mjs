import assert from "node:assert/strict"
import test from "node:test"

import { accountLoginToAiApi, parsePastedLogin, resolveLoginState } from "../src/session.mjs"

const TOKEN = "tok_" + "y".repeat(40)
const REFRESH = "ref_" + "z".repeat(30)

function mockFetch(routes) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, "")
    calls.push({ path, method: init?.method || "GET" })
    const route = routes[path]
    if (route instanceof Error) throw route
    if (!route) {
      return new Response(JSON.stringify({ code: 404, msg: "no route" }), { status: 200 })
    }
    if (route.status && route.status !== 200) {
      return new Response(JSON.stringify({ code: route.code ?? "x", msg: route.msg ?? "err" }), {
        status: route.status,
      })
    }
    return new Response(JSON.stringify({ code: 0, data: route.data }), { status: 200 })
  }
  return calls
}

test("校验通过 → ok + 用户信息", async () => {
  const calls = mockFetch({
    "/aiApi/user/get": { data: { nickname: "小粒", uid: "u-1" } },
  })
  try {
    const result = await resolveLoginState({ token: TOKEN })
    assert.equal(result.ok, true)
    assert.equal(result.user.nickname, "小粒")
    assert.equal(calls.length, 1)
  } finally {
    delete globalThis.fetch
  }
})

test("token 过期 + 有 refresh_token → 先换新再验", async () => {
  // 造一个过期的 JWT（exp 在过去）
  const expiredPayload = Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url")
  const expiredToken = `aaa.${expiredPayload}.bbb`

  const calls = mockFetch({
    "/aiApi/user/refresh_token/update": {
      data: { access_token: TOKEN, refresh_token: REFRESH },
    },
    "/aiApi/user/get": { data: { nickname: "新号" } },
  })
  try {
    const result = await resolveLoginState({ token: expiredToken, refreshToken: REFRESH })
    assert.equal(result.ok, true)
    assert.equal(result.token, TOKEN)
    assert.equal(result.refreshToken, REFRESH)
    assert.match(result.note, /换新/)
    assert.equal(calls[0].path, "/aiApi/user/refresh_token/update")
    assert.equal(calls[1].path, "/aiApi/user/get")
  } finally {
    delete globalThis.fetch
  }
})

test("服务端判无效 + refresh 也失败 → 明确报错", async () => {
  mockFetch({
    "/aiApi/user/get": { status: 401, code: 200007, msg: "expired" },
    "/aiApi/user/refresh_token/update": { status: 401, code: 200007, msg: "refresh also dead" },
  })
  try {
    const result = await resolveLoginState({ token: TOKEN, refreshToken: "dead-refresh" })
    assert.equal(result.ok, false)
    assert.match(result.error, /没有通过校验/)
  } finally {
    delete globalThis.fetch
  }
})

test("网络挂了也返回可读的失败，不抛异常", async () => {
  mockFetch({})
  try {
    const result = await resolveLoginState({ token: TOKEN })
    assert.equal(result.ok, false)
    assert.ok(result.error.length > 0)
  } finally {
    delete globalThis.fetch
  }
})

test("粘贴内容：JSON / 请求头 / 裸 token / query", () => {
  assert.deepEqual(parsePastedLogin(`{"token":"${TOKEN}","refresh_token":"${REFRESH}"}`), {
    token: TOKEN,
    refreshToken: REFRESH,
  })
  assert.deepEqual(parsePastedLogin(`authorization: Bearer ${TOKEN}`), {
    token: TOKEN,
    refreshToken: "",
  })
  assert.deepEqual(parsePastedLogin(TOKEN), {
    token: TOKEN,
    refreshToken: "",
  })
  assert.deepEqual(parsePastedLogin(`token=${TOKEN}&refresh_token=${REFRESH}`), {
    token: TOKEN,
    refreshToken: REFRESH,
  })
  assert.equal(parsePastedLogin("就这两句话"), null)
  assert.equal(parsePastedLogin(""), null)
})

test("账号令牌直连 aiApi 成功", async () => {
  mockFetch({ "/aiApi/user/get": { data: { nickname: "直连" } } })
  try {
    const result = await accountLoginToAiApi({ accountToken: TOKEN })
    assert.equal(result.ok, true)
    assert.equal(result.note, "（账号令牌直连）")
    assert.equal(result.token, TOKEN)
  } finally {
    delete globalThis.fetch
  }
})

test("账号令牌直连失败 → 走交换口 → 成功", async () => {
  const calls = []
  // 直连 /user/get 第一次 401，交换后第二次成功
  globalThis.fetch = async (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, "")
    calls.push({ path })
    if (path === "/aiApi/user/get") {
      const firstAttempt = calls.filter((c) => c.path === "/aiApi/user/get").length === 1
      const code = firstAttempt ? 200007 : 0
      return new Response(JSON.stringify({ code, data: firstAttempt ? {} : { nickname: "交换成功" } }), { status: 200 })
    }
    if (path === "/aiApi/user/login/token") {
      return new Response(JSON.stringify({ code: 0, data: { access_token: TOKEN, refresh_token: REFRESH } }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 404 }), { status: 200 })
  }
  try {
    const result = await accountLoginToAiApi({ accountToken: TOKEN })
    assert.equal(result.ok, true)
    assert.equal(result.note, "（账号令牌交换）")
    assert.equal(result.token, TOKEN)
    assert.equal(result.refreshToken, REFRESH)
    assert.ok(calls.some((c) => c.path === "/aiApi/user/login/token"))
  } finally {
    delete globalThis.fetch
  }
})

test("账号令牌两头都不行 → 明确失败", async () => {
  mockFetch({
    "/aiApi/user/get": { status: 401, code: 200007, msg: "no" },
    "/aiApi/user/login/token": { status: 401, code: 200009, msg: "Client token is invalid or expired" },
  })
  try {
    const result = await accountLoginToAiApi({ accountToken: TOKEN })
    assert.equal(result.ok, false)
    assert.match(result.error, /Client token is invalid/)
  } finally {
    delete globalThis.fetch
  }
})
