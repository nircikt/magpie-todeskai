import assert from "node:assert/strict"
import test from "node:test"

import { TodeskPlugin } from "../index.mjs"

const TOKEN = "tok_" + "y".repeat(40)

function mockFetch(routes) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, "")
    calls.push({ path, method: init?.method || "GET" })
    const route = routes[path]
    if (!route) return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
    const body = typeof route === "function" ? route(init) : route
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 })
  }
  return calls
}

test("magpie 官方 checkin / action hook 已注册", async () => {
  const plugin = await TodeskPlugin({}, {})
  assert.equal(typeof plugin.auth.checkin, "function")
  assert.equal(typeof plugin.auth.action, "function")
})

test("usage 在 magpie 支持 cardActions 时返回按钮", async () => {
  const plugin = await TodeskPlugin({ magpie: { cardActions: true } }, {})
  mockFetch({
    "/aiApi/user/get": { data: { nickname: "T" } },
    "/aiApi/user/balance/summary": { data: { total: 2000, remaining: 1900 } },
    "/aiApi/users/me/quota": { data: {} },
  })
  try {
    const usage = await plugin.auth.usage(async () => ({ key: TOKEN }))
    assert.ok(Array.isArray(usage.actions))
    assert.equal(usage.actions[0].id, "auto-tasks")
    assert.match(usage.actions[0].label, /积分/)
    assert.ok(usage.actions[0].confirm)
  } finally {
    delete globalThis.fetch
  }
})

test("usage 无条件返回按钮（老版 magpie 会忽略未知字段）", async () => {
  const plugin = await TodeskPlugin({}, {})
  mockFetch({
    "/aiApi/user/get": { data: { nickname: "T" } },
    "/aiApi/user/balance/summary": { data: { total: 2000, remaining: 1900 } },
  })
  try {
    const usage = await plugin.auth.usage(async () => ({ key: TOKEN }))
    assert.equal(usage.actions[0].id, "auto-tasks")
  } finally {
    delete globalThis.fetch
  }
})

test("action 未知 id 给明确提示", async () => {
  const plugin = await TodeskPlugin({}, {})
  const result = await plugin.auth.action(async () => ({ key: TOKEN }), null, { id: "unknown" })
  assert.match(result.message, /未知操作/)
})

test("checkin 已签到时返回 done/claimed 而不是 failed", async () => {
  const plugin = await TodeskPlugin({}, {})
  mockFetch({
    "/aiApi/user/signin/claim": () => ({ code: 400, message: "今日已领取" }),
    "/aiApi/user/scores/claim": { data: {} },
  })
  try {
    const result = await plugin.auth.checkin(async () => ({ key: TOKEN }))
    assert.ok(["claimed", "done"].includes(result.outcome), JSON.stringify(result))
  } finally {
    delete globalThis.fetch
  }
})
