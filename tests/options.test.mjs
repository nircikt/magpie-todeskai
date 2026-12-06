import assert from "node:assert/strict"
import test from "node:test"

import { TodeskPlugin } from "../index.mjs"
import "../src/errors.mjs"

const TOKEN = "tok_" + "z".repeat(40)

test("checkin 在两个选项都关闭时返回 inactive，不调接口", async () => {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, "")
    calls.push({ path, method: init?.method || "GET" })
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
  }
  try {
    const plugin = await TodeskPlugin({}, { auto_daily_signin: false, auto_tasks: false })
    const result = await plugin.auth.checkin(async () => ({ key: TOKEN }), null, { input: {} })
    assert.equal(result.outcome, "inactive")
    assert.equal(calls.length, 0)
  } finally {
    delete globalThis.fetch
  }
})

test("checkin 从 extra.input 读选项：自动签到开启时领签到", async () => {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, "")
    calls.push({ path, method: init?.method || "GET" })
    if (path === "/aiApi/user/signin/claim") {
      return new Response(JSON.stringify({ code: 0, data: { success: true, points: 100, day: 3 } }), { status: 200 })
    }
    if (path === "/aiApi/user/scores/claim") {
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
  }
  try {
    const plugin = await TodeskPlugin({}, {})
    const result = await plugin.auth.checkin(
      async () => ({ key: TOKEN }),
      null,
      { input: { auto_daily_signin: true, auto_tasks: false } },
    )
    assert.equal(result.outcome, "claimed")
    assert.ok(result.credit >= 100)
    assert.ok(calls.some((call) => call.path === "/aiApi/user/signin/claim"))
    assert.ok(calls.some((call) => call.path === "/aiApi/user/scores/claim"))
  } finally {
    delete globalThis.fetch
  }
})
