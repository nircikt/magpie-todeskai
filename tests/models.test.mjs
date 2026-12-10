import assert from "node:assert/strict"
import test from "node:test"

import { BUILTIN_MODELS } from "../src/context.mjs"
import { fallbackModels, fromAvailableModels, modelListOf } from "../src/models.mjs"

test("静态表只放实测存在的模型（旧的官网抓取值上游已不认）", () => {
  assert.equal(BUILTIN_MODELS.length, 7)
  const catalog = fallbackModels()
  assert.deepEqual(Object.keys(catalog), [
    "deepseek-v4.1-flash",
    "glm-5.3-flash",
    "qwen3.8-flash",
    "step-5-preview",
    "glm-5v-turbo",
    "kimi-k2.7-code",
    "kimi-k3.1-pro",
  ])
  // 旧死 id 一个都不能留
  for (const dead of ["glm-5v-turbo-32", "qwen-3.5-plus", "kimi-k2.5", "doubao-2.0-pro", "minimax-m2.7"]) {
    assert.equal(catalog[dead], undefined, `${dead} 不该出现在兜底表`)
  }
})

test("每个模型：api.id 有值、无 apiId、free=false、capabilities 五类布尔齐全", () => {
  const catalog = fallbackModels()
  const FIVE = ["text", "image", "audio", "video", "pdf"]
  for (const [id, model] of Object.entries(catalog)) {
    assert.equal(model.api.id, id)
    assert.equal("apiId" in model, false, `${id} 不该再有 apiId（0.1.5560 不认）`)
    assert.equal(model.free, false, `${id} 消耗积分，不是免费额度`)
    for (const key of FIVE) {
      assert.equal(typeof model.capabilities.input[key], "boolean", `${id}.input.${key}`)
      assert.equal(typeof model.capabilities.output[key], "boolean", `${id}.output.${key}`)
    }
    assert.equal(model.capabilities.output.text, true)
    assert.equal(typeof model.limit.context, "number")
  }
})

test("⚠ 任何模型都不声明 image/pdf 输入：chat.send 只收一个字符串，图片块会被丢掉", () => {
  for (const [id, model] of Object.entries(fallbackModels())) {
    assert.equal(model.capabilities.input.image, false, `${id} 不能声明收图`)
    assert.equal(model.capabilities.input.pdf, false, `${id} 不能声明收 PDF`)
    assert.equal(model.capabilities.attachment, false, `${id} attachment 必须是 false`)
    assert.deepEqual(model.modalities.input, ["text"], `${id} 输入模态只有 text`)
    // 五类布尔一个不能少
    for (const key of ["text", "image", "audio", "video", "pdf"]) {
      assert.equal(typeof model.capabilities.input[key], "boolean", `${id}.input.${key} 必须是布尔`)
      assert.equal(typeof model.capabilities.output[key], "boolean", `${id}.output.${key} 必须是布尔`)
    }
  }
  // 在线目录（含名字里带 v / vision 的）走同一套 modelEntry，不能只在兜底表里对
  const online = fromAvailableModels([{ modelId: "glm-5v-turbo", display: { consumptionMultiplier: 1 } }])
  assert.equal(online["glm-5v-turbo"].capabilities.input.image, false)
  assert.equal(online["glm-5v-turbo"].capabilities.attachment, false)
})

test("⚠ 工具调用必须声明 false：上游 chat.send 拒收 tools", () => {
  for (const [id, model] of Object.entries(fallbackModels())) {
    assert.equal(model.tool_call, false, `${id} 顶层 tool_call 必须是 false`)
    assert.equal(model.capabilities.toolcall, false, `${id} capabilities.toolcall 必须是 false`)
    assert.equal("variants" in model, false, `${id} 不该声明 variants（上游没有思考强度开关）`)
  }
  // 在线目录走同一套 modelEntry，不能只在兜底表里对
  const online = fromAvailableModels([{ modelId: "qwen3.8-flash" }])
  assert.equal(online["qwen3.8-flash"].tool_call, false)
  assert.equal(online["qwen3.8-flash"].capabilities.toolcall, false)
})

test("在线目录：数组、data 包装、字段别名都能认", () => {
  const fromArray = fromAvailableModels([{ modelId: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash" }])
  assert.deepEqual(Object.keys(fromArray), ["deepseek-v4.1-flash"])

  const wrapped = fromAvailableModels({ data: [{ model: "qwen3.8-flash", display_name: "Qwen3.8-Flash" }] })
  assert.equal(wrapped["qwen3.8-flash"].name, "Qwen3.8-Flash")

  const aliased = fromAvailableModels({ list: [{ model_id: "kimi-k3.1-pro" }] })
  assert.deepEqual(Object.keys(aliased), ["kimi-k3.1-pro"])
})

test("在线目录带上消耗倍率：description 里能看出成本差", () => {
  const catalog = fromAvailableModels([
    {
      modelId: "qwen3.8-flash",
      name: "Qwen3.8-Flash",
      provider: "通义",
      display: { intelligenceScore: 40, consumptionMultiplier: 0.46 },
    },
    {
      modelId: "kimi-k3.1-pro",
      name: "Kimi-K3.1-Pro",
      provider: "月之暗面",
      display: { intelligenceScore: 55, consumptionMultiplier: 6.43 },
    },
  ])
  assert.match(catalog["qwen3.8-flash"].description, /0\.46/)
  assert.match(catalog["kimi-k3.1-pro"].description, /6\.43/)
})

test("不可选 / 已下线的模型不进目录", () => {
  const catalog = fromAvailableModels([
    { modelId: "a", selectable: false },
    { modelId: "b", status: "disabled" },
    { modelId: "c" },
  ])
  assert.deepEqual(Object.keys(catalog), ["c"])
})

test("modelListOf 给出 OpenAI /models 形状", () => {
  const list = modelListOf(fallbackModels())
  assert.equal(list.length, 7)
  assert.equal(list[0].object, "model")
  assert.equal(list[0].owned_by, "ToDesk AI")
})
