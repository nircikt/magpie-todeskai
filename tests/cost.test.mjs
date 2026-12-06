import assert from "node:assert/strict"
import test from "node:test"

import { composePrompt, sessionKeyFor } from "../src/chat.mjs"

test("composePrompt 只带最近 N 轮历史（省积分），不带全部", () => {
  const turns = []
  for (let i = 1; i <= 9; i++) {
    turns.push({ role: "user", text: `第${i}问` })
    turns.push({ role: "assistant", text: `第${i}答` })
  }
  turns.push({ role: "user", text: "第10问" }) // 最后一个总是用户消息
  const full = composePrompt({ system: "", turns, maxHistory: 2 })
  assert.match(full, /用户：第10问$/)
  assert.doesNotMatch(full, /第1问/)
  assert.doesNotMatch(full, /第5问/)
})

test("composePrompt maxHistory 大时保留更多历史", () => {
  const turns = [
    { role: "user", text: "A" },
    { role: "assistant", text: "B" },
    { role: "user", text: "C" },
    { role: "assistant", text: "D" },
    { role: "user", text: "E" },
  ]
  const prompt = composePrompt({ system: "", turns, maxHistory: 6 })
  assert.match(prompt, /用户：A/)
  assert.match(prompt, /助手：B/)
  assert.match(prompt, /用户：E$/)
})

test("sessionKeyFor 用 sessionId 时稳定复用", () => {
  const a = sessionKeyFor("kimi-k2.5", "conv-123")
  const b = sessionKeyFor("kimi-k2.5", "conv-123")
  assert.equal(a, b)
  assert.equal(a, "magpie-todeskai:conv-123")
})

test("sessionKeyFor 没 sessionId 时每次唯一", () => {
  const a = sessionKeyFor("kimi-k2.5")
  const b = sessionKeyFor("kimi-k2.5")
  assert.notEqual(a, b)
})
