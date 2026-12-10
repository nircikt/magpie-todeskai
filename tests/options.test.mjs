import assert from "node:assert/strict"
import test from "node:test"

import { TodeskPlugin } from "../index.mjs"
import { flagOf } from "../src/options.mjs"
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
      // 第七轮 L7-4：空信封不算领取成功，真实领取带积分
      return new Response(JSON.stringify({ code: 0, data: { points: 5 } }), { status: 200 })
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

test("选项传字符串 \"false\" / \"0\" 时也算关闭（不能静默忽略用户的关）", () => {
  assert.equal(flagOf(false, true), false)
  assert.equal(flagOf("false", true), false)
  assert.equal(flagOf("FALSE", true), false)
  assert.equal(flagOf("0", true), false)
  assert.equal(flagOf(0, true), false)
  assert.equal(flagOf("off", true), false)
  assert.equal(flagOf("关闭", true), false)
  assert.equal(flagOf("true", false), true)
  assert.equal(flagOf("1", false), true)
  assert.equal(flagOf(1, false), true)
  assert.equal(flagOf(undefined, true), true)
  assert.equal(flagOf(null, true), true)
  assert.equal(flagOf("", false), false)
})

test("checkin 收到字符串形式的关闭也真的不调接口", async () => {
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
  }
  try {
    const plugin = await TodeskPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({ key: TOKEN }), null, {
      input: { auto_daily_signin: "false", auto_tasks: "0" },
    })
    assert.equal(result.outcome, "inactive")
    assert.equal(calls, 0)
  } finally {
    delete globalThis.fetch
  }
})

test("签到没报分数时不谎报 +100", async () => {
  globalThis.fetch = async (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, "")
    if (path === "/aiApi/user/signin/claim") {
      return new Response(JSON.stringify({ code: 0, data: { success: true } }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
  }
  try {
    const plugin = await TodeskPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({ key: TOKEN }), null, {
      input: { auto_daily_signin: true, auto_tasks: false },
    })
    assert.equal(result.credit, undefined)
    assert.match(result.message, /签到完成/)
    assert.doesNotMatch(result.message, /\+100/)
  } finally {
    delete globalThis.fetch
  }
})

test("签到接口报错时如实说失败，不写成「今日已签到」", async () => {
  globalThis.fetch = async (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, "")
    if (path === "/aiApi/user/signin/claim") {
      return new Response(JSON.stringify({ code: 500, message: "服务异常" }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
  }
  try {
    const plugin = await TodeskPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({ key: TOKEN }), null, {
      input: { auto_daily_signin: true, auto_tasks: false },
    })
    assert.match(result.message, /签到失败/)
    assert.doesNotMatch(result.message, /今日已签到/)
  } finally {
    delete globalThis.fetch
  }
})

test("签到和每日积分都失败时 outcome=failed，magpie 明天还会再试（不会记成已完成）", async () => {
  globalThis.fetch = async (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, "")
    return new Response(JSON.stringify({ code: 500, message: "服务异常" }), { status: 200 })
  }
  try {
    const plugin = await TodeskPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({ key: TOKEN }), null, {
      input: { auto_daily_signin: true, auto_tasks: false },
    })
    assert.equal(result.outcome, "failed")
    assert.equal(result.credit, undefined)
    assert.match(result.message, /签到失败/)
    assert.match(result.message, /每日积分领取失败/)
  } finally {
    delete globalThis.fetch
  }
})

test("插件选项改完立刻生效：chatMode=off 时当次请求就拒", async () => {
  const options = {}
  const plugin = await TodeskPlugin({}, options)
  const loader = await plugin.auth.loader(async () => ({ key: TOKEN }))
  // 创建之后再改选项（模拟「插件选项」页保存）
  options.chatMode = "off"
  const response = await loader.fetch("https://ai.todeskai.com/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "kimi-k2.5", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(response.status, 503)
})
