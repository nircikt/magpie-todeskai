import assert from "node:assert/strict"
import test from "node:test"

import { creditsOf, windowsOf, formatCredits, readUsage } from "../src/usage.mjs"

test("积分余额进窗口", () => {
  const windows = windowsOf({ balance: { remaining: 12345 }, quota: null })
  assert.equal(windows[0].name, "积分")
  assert.equal(windows[0].amount, 12345)
  assert.match(windows[0].display, /剩余 1\.23 万 积分/)
})

test("⚠ 余额用光必须判成 100% 已用（否则满额账号被当新账号，全量误路由）", () => {
  const windows = windowsOf({
    balance: { detail: [{ type: "activity", total: 3400, remaining: 0 }], total: 3400, remaining: 0 },
    quota: null,
  })
  const credits = windows.find((w) => w.name === "积分")
  assert.equal(credits.used, 100, "余额 0 必须是 used=100，magpie 才会把账号排到最后")
  assert.equal(credits.limit, 3400)
  assert.equal(credits.amount, 0)
  assert.match(credits.display, /剩余 0 \/ 共 3400 积分/)
})

test("⚠ 有真实用量时 used 按真实比例，不是恒 0", () => {
  const windows = windowsOf({
    balance: { detail: [{ type: "activity", total: 3400, remaining: 850 }] },
    quota: null,
  })
  assert.equal(windows[0].used, 75)
  assert.equal(windows[0].amount, 850)
})

test("⚠ 只有总量、没有剩余时不能给 used=0（等于宣称一点没用过）", () => {
  const windows = windowsOf({
    balance: { detail: [{ type: "activity", total: 3400 }] },
    quota: null,
  })
  const credits = windows.find((w) => w.name === "积分")
  assert.equal("used" in credits, false, "剩余未知时 used 必须省略，不能编 0")
  assert.equal("amount" in credits, false)
  assert.match(credits.display, /共 3400 积分/)
})

test("没有总量时省略 used（不编 0，也不编 100）", () => {
  const windows = windowsOf({ balance: { remaining: 500 }, quota: null })
  assert.equal("used" in windows[0], false)
  assert.equal(windows[0].amount, 500)
})

test("balance 明细数组按条目求和", () => {
  const windows = windowsOf({ balance: [{ remaining: 100 }, { remaining: 250 }], quota: null })
  assert.equal(windows[0].amount, 350)
})

test("creditsOf 读不到就 null，绝不返回 0", () => {
  assert.equal(creditsOf(null), null)
  assert.equal(creditsOf({}), null)
  assert.deepEqual(creditsOf({ detail: [{ total: 10, remaining: 4 }] }), { total: 10, remaining: 4 })
})

test("每日免费额度：有总量时算百分比并带重置时间", () => {
  const windows = windowsOf({
    balance: null,
    quota: { dailyUsage: { granted: 200, remaining: 50, used: 150, usedPercentage: 75 } },
  })
  const daily = windows.find((w) => w.name === "每日免费额度")
  assert.equal(daily.used, 75)
  assert.equal(daily.limit, 200)
  assert.equal(daily.amount, 50)
  assert.match(daily.resetsAt, /T.*Z$/)
})

test("老形状 quota（{remaining,total} 放顶层）也能算", () => {
  const windows = windowsOf({ balance: null, quota: { remaining: 25, total: 100 } })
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
