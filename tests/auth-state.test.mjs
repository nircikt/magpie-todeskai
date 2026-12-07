import assert from "node:assert/strict"
import test from "node:test"

import { TodeskPlugin } from "../index.mjs"

const TOKEN = "tok_" + "q".repeat(40)

test("usage：网络故障不标 signIn expired（否则账号被永久记成已退出）", async () => {
  const plugin = await TodeskPlugin({}, {})
  globalThis.fetch = async () => {
    throw new Error("offline")
  }
  try {
    const usage = await plugin.auth.usage(async () => ({ key: TOKEN }))
    assert.ok(usage.error, "应该带错误信息")
    assert.notEqual(usage.signIn, "expired", "网络故障不能标成已退出")
  } finally {
    delete globalThis.fetch
  }
})

test("usage：真 401 才标 signIn expired", async () => {
  const plugin = await TodeskPlugin({}, {})
  globalThis.fetch = async () => new Response(JSON.stringify({ code: 200007, msg: "expired" }), { status: 401 })
  try {
    const usage = await plugin.auth.usage(async () => ({ key: TOKEN }))
    assert.equal(usage.signIn, "expired")
  } finally {
    delete globalThis.fetch
  }
})

test("refresh hook 存在，且令牌未过期时返回空对象（不改动账号）", async () => {
  const plugin = await TodeskPlugin({}, {})
  assert.equal(typeof plugin.auth.refresh, "function")

  // 客户端磁盘读不到 + refresh 端点回 200012（未过期）→ 应返回 {}
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ code: 200012, msg: "Access token has not expired yet" }), { status: 200 })
  try {
    const result = await plugin.auth.refresh({ key: TOKEN, access: TOKEN, refresh: "refresh-token-value", metadata: {} })
    assert.deepEqual(result, {})
  } finally {
    delete globalThis.fetch
  }
})

test("登录成功会带上 refresh 字段（magpie 靠它自动续期）", async () => {
  const plugin = await TodeskPlugin({}, {})
  // 直接构造一次 authorize：用 mock fetch 返回登录态
  globalThis.fetch = async (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, "")
    if (path === "/aiApi/user/get") {
      return new Response(JSON.stringify({ code: 0, data: { nickname: "T", uid: "u1" } }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
  }
  try {
    const result = await plugin.auth.methods[0].authorize({
      token: `{"token":"${TOKEN}","refresh_token":"refresh-abc"}`,
    })
    assert.equal(result.type, "success")
    assert.equal(result.refresh, "refresh-abc")
  } finally {
    delete globalThis.fetch
  }
})
