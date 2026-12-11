// 第九轮回归：签到/领积分「已领取失败」文案误判为已领（真失败被吞）
import test from "node:test"
import assert from "node:assert/strict"

const { configureHttp } = await import(new URL("../src/http.mjs", import.meta.url).href)
const { claimDaily, claimSignIn, claimConfirmed, isAlreadyClaimedMessage } = await import(new URL("../src/tasks.mjs", import.meta.url).href)
const { TodeskPlugin } = await import(new URL("../index.mjs", import.meta.url).href)

const TOKEN = "t".repeat(50)
const json = (s) => new Response(s, { status: 200, headers: { "content-type": "application/json" } })

test("round9: 「今日已领取失败」不算已领，签到报真失败", async () => {
  configureHttp({
    fetch: async (url) => {
      if (String(url).includes("/user/signin/claim")) {
        return json('{"code":200,"msg":"今日已领取失败：服务器繁忙","success":false}')
      }
      return json('{"code":200}')
    },
  })
  const result = await claimSignIn({ token: TOKEN })
  assert.equal(result.ok, false)
  assert.equal(isAlreadyClaimedMessage(result.error), false)
  assert.equal(claimConfirmed(result.result), false)
})

test("round9: 「今日已领取」幂等终态仍算已领", () => {
  assert.equal(isAlreadyClaimedMessage("今日已领取"), true)
  assert.equal(claimConfirmed({ success: false, msg: "今日已领取" }), true)
  assert.equal(claimConfirmed({ success: false, msg: "already claimed" }), true)
})

test("round9: 失败文案变体均不算已领", () => {
  for (const msg of [
    "今日已领取失败：服务器内部错误",
    "今日已领取异常",
    "今日已领取 busy，请稍后",
    "already claimed failed",
    "重试后今日已领取",
  ]) {
    assert.equal(isAlreadyClaimedMessage(msg), false, msg)
    assert.equal(claimConfirmed({ success: false, msg }), false, msg)
  }
})

test("round9: 每日积分同款文案也不误判", async () => {
  configureHttp({
    fetch: async (url) => {
      if (String(url).includes("/user/scores/claim")) {
        return json('{"code":200,"msg":"今日已领取失败：系统繁忙","success":false}')
      }
      return json('{"code":200}')
    },
  })
  const result = await claimDaily({ token: TOKEN })
  assert.equal(result.ok, false)
  assert.equal(isAlreadyClaimedMessage(result.error), false)
})

test("round9: earned 缓存不刷新时 action 仍按 points_granted 回显加分", async () => {
  const plugin = await TodeskPlugin({}, {})
  configureHttp({
    fetch: async (url, init) => {
      const path = String(url)
      const method = String(init?.method || "GET").toUpperCase()
      if (path.includes("/user/tasks") && method !== "POST") {
        return json('{"code":200,"data":{"groups":[{"tasks":[{"task_id":"x","points":10,"is_completed":false}]}],"earned":0,"total":10}}')
      }
      if (path.includes("/user/tasks/") && method === "POST") {
        return json('{"code":200,"data":{"completed":true,"points_granted":10}}')
      }
      if (path.includes("/upload")) return json('{"code":200,"data":{"key":"k"}}')
      return json('{"code":200}')
    },
  })
  const auth = { key: TOKEN, refresh: "", metadata: {} }
  const result = await plugin.auth.action(async () => auth, {}, { id: "auto-tasks" })
  assert.match(result.message, /\+10 积分/)
})
