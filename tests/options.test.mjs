import assert from "node:assert/strict"
import test from "node:test"

import { TodeskPlugin } from "../index.mjs"

test("auth.options 声明了自动签到 / 自动任务两个开关", async () => {
  const plugin = await TodeskPlugin({}, {})
  const options = plugin.auth.options
  assert.ok(Array.isArray(options), "auth.options 缺失")
  const keys = options.map((option) => option.key)
  assert.ok(keys.includes("auto_daily_signin"), "缺自动签到开关")
  assert.ok(keys.includes("auto_tasks"), "缺自动任务开关")
  for (const option of options) {
    assert.ok(option.label)
    assert.ok(option.description)
  }
})
