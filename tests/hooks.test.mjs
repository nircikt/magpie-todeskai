import assert from "node:assert/strict"
import test from "node:test"

import { TodeskPlugin } from "../index.mjs"
import { findNonTextPart } from "../src/messages.mjs"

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

test("⚠ 账号只有 refresh 没有 access 时当未登录处理，不能拿 refresh_token 去打上游", async () => {
  const plugin = await TodeskPlugin({}, {})
  const loader = await plugin.auth.loader(async () => ({ refresh: TOKEN }))
  let touched = false
  globalThis.fetch = async () => {
    touched = true
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
  }
  try {
    const response = await loader.fetch("https://ai.todeskai.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "kimi-k2.5", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(touched, false, "不该发出任何上游请求")
    assert.equal(response.status, 401)
  } finally {
    delete globalThis.fetch
  }
})

test("⚠ 带图片/文件块时直接 400 说清楚，不静默丢图", async () => {
  const plugin = await TodeskPlugin({}, {})
  const loader = await plugin.auth.loader(async () => ({ key: TOKEN }))
  let touched = false
  globalThis.fetch = async () => {
    touched = true
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
  }
  try {
    const response = await loader.fetch("https://ai.todeskai.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "glm-5v-turbo",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "这是什么" },
              { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
            ],
          },
        ],
      }),
    })
    assert.equal(touched, false, "不该发出任何上游请求")
    assert.equal(response.status, 400)
    const payload = await response.json()
    assert.match(payload.error.message, /只收文本/)
    assert.match(payload.error.message, /image_url/)
    assert.equal(payload.error.code, "invalid_request_error")
  } finally {
    delete globalThis.fetch
  }
})

test("纯文本的多段内容不会被误判成附件", async () => {
  const plugin = await TodeskPlugin({}, {})
  assert.equal(findNonTextPart([{ role: "user", content: [{ type: "text", text: "hi" }] }]), "")
  assert.equal(findNonTextPart([{ role: "user", content: "hi" }]), "")
  assert.equal(findNonTextPart(undefined), "")
  assert.equal(findNonTextPart([{ role: "user", content: [{ type: "input_image" }] }]), "input_image")
  assert.equal(findNonTextPart([{ role: "user", content: [{ type: "file" }] }]), "file")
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
    // 第七轮 L7-4：daily 空信封不再算成功；「已领」的真实形状是带确认文案
    "/aiApi/user/scores/claim": { data: { msg: "今日已领取" } },
  })
  try {
    const result = await plugin.auth.checkin(async () => ({ key: TOKEN }))
    // 收紧：已签到且没领到积分必须是 done；放行 claimed 会让「谎报 credit」的回归测不出
    assert.equal(result.outcome, "done", JSON.stringify(result))
    assert.equal(result.credit, undefined, JSON.stringify(result))
  } finally {
    delete globalThis.fetch
  }
})
