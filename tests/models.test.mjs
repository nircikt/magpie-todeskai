import assert from "node:assert/strict"
import test from "node:test"

import { BUILTIN_MODELS } from "../src/context.mjs"
import { fallbackModels, fromAvailableModels, modelListOf } from "../src/models.mjs"

test("静态表覆盖官网 7 个内置模型", () => {
  assert.equal(BUILTIN_MODELS.length, 7)
  const catalog = fallbackModels()
  assert.deepEqual(Object.keys(catalog), [
    "glm-5v-turbo-32",
    "qwen-3.5-plus",
    "kimi-k2.5",
    "doubao-2.0-pro",
    "minimax-m2.7",
    "doubao-2.0-lite",
    "step-3.5-flash",
  ])
  assert.equal(catalog["kimi-k2.5"].description, "长文本与深度研报")
})

test("在线目录：数组、data 包装、字段别名都能认", () => {
  const fromArray = fromAvailableModels([{ id: "glm-5v-turbo-32", name: "GLM-5V-Turbo 32+" }])
  assert.deepEqual(Object.keys(fromArray), ["glm-5v-turbo-32"])

  const wrapped = fromAvailableModels({ data: [{ model: "qwen-3.5-plus", display_name: "Qwen 3.5 Plus" }] })
  assert.equal(wrapped["qwen-3.5-plus"].name, "Qwen 3.5 Plus")

  const aliased = fromAvailableModels({ list: [{ model_id: "kimi-k2.5" }] })
  assert.deepEqual(Object.keys(aliased), ["kimi-k2.5"])
})

test("在线目录会跳过停用项与重复项", () => {
  const catalog = fromAvailableModels({
    data: [
      { id: "a", enabled: false },
      { id: "b" },
      { id: "b", name: "重复的 b" },
      {},
      null,
    ],
  })
  assert.deepEqual(Object.keys(catalog), ["b"])
  assert.equal(catalog.b.name, "b")
})

test("认不出就返回空对象，交给上层回落", () => {
  assert.deepEqual(fromAvailableModels(null), {})
  assert.deepEqual(fromAvailableModels({}), {})
  assert.deepEqual(fromAvailableModels("nope"), {})
})

test("OpenAI 风格 /v1/models 列表", () => {
  const catalog = fallbackModels()
  const list = modelListOf(catalog)
  assert.equal(list.length, 7)
  assert.equal(list[0].object, "model")
  assert.equal(list[0].owned_by, "ToDesk AI")
})
