import assert from "node:assert/strict"
import test from "node:test"

import { windowsOf, formatCredits, readUsage } from "../src/usage.mjs"

test("积分余额进窗口", () => {
  const windows = windowsOf({ balance: { remaining: 12345 }, quota: null })
  assert.equal(windows.length, 1)
  assert.equal(windows[0].name, "积分")
  assert.equal(windows[0].amount, 12345)
  assert.match(windows[0].display, /剩余 1\.23 万 积分/)
})

test("balance 是数组时按条目求和", () => {
  const windows = windowsOf({ balance: [{ amount: 100 }, { amount: 250 }], quota: null })
  assert.equal(windows[0].amount, 350)
})

test("quota 有总量时算百分比", () => {
  const windows = windowsOf({ balance: null, quota: { remaining: 25, total: 100 } })
  assert.equal(windows[0].name, "额度")
  assert.equal(windows[0].used, 75)
  assert.equal(windows[0].limit, 100)
})

test("两个都拿不到就空窗口，不编数字", () => {
  assert.deepEqual(windowsOf({ balance: null, quota: null }), [])
  assert.deepEqual(windowsOf({ balance: {}, quota: {} }), [])
})

test("数字格式化", () => {
  assert.equal(formatCredits(9999), "9999")
  assert.equal(formatCredits(12345), "1.23 万")
  assert.equal(formatCredits(undefined), "")
})

test("readUsage 在接口全挂时仍返回空窗口结构", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error("offline")
  }
  try {
    const usage = await readUsage({ token: "abcdef0123456789abcdef", user: { nickname: "小粒" } })
    assert.equal(usage.user, "小粒")
    assert.deepEqual(usage.windows, [])
    assert.equal(usage.signIn, undefined, "不能返回 kept：magpie 会因此永远清不掉 lapsed 标记")
  } finally {
    globalThis.fetch = originalFetch
  }
})
