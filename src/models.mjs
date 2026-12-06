// 模型目录：官网内置表兜底 + 账号级 /aiApi/models/available 动态覆盖。

import { BUILTIN_MODELS, PROVIDER_NAME } from "./context.mjs"

const SDK_PACKAGE = "@ai-sdk/openai-compatible"

const THINK_VARIANTS = Object.freeze({
  low: Object.freeze({ reasoningEffort: "low" }),
  medium: Object.freeze({ reasoningEffort: "medium" }),
  high: Object.freeze({ reasoningEffort: "high" }),
})

export function modelEntry({ id, name, note, apiId }) {
  return {
    id,
    name: name || id,
    apiId: apiId || id,
    api: { id: apiId || id, url: "", npm: SDK_PACKAGE },
    status: "active",
    variants: THINK_VARIANTS,
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 0, output: 0 },
    modalities: { input: ["text", "image"], output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: true,
      toolcall: true,
      attachment: true,
      input: { text: true, image: true, audio: false, video: false, pdf: true },
      output: { text: true },
    },
    ...(note ? { description: note } : {}),
    owned_by: PROVIDER_NAME,
  }
}

export function fallbackModels() {
  const catalog = {}
  for (const builtin of BUILTIN_MODELS) {
    catalog[builtin.id] = modelEntry({ id: builtin.id, name: builtin.name, note: builtin.note })
  }
  return catalog
}

function pickId(item) {
  if (!item || typeof item !== "object") return ""
  for (const key of ["id", "model", "model_id", "modelId", "model_name", "code", "key", "name"]) {
    const value = item[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return ""
}

function pickName(item, id) {
  if (!item || typeof item !== "object") return id
  for (const key of ["display_name", "displayName", "title", "name", "label", "model_name"]) {
    const value = item[key]
    if (typeof value === "string" && value.trim() && value.trim() !== id) return value.trim()
  }
  return id
}

function listOf(payload) {
  if (Array.isArray(payload)) return payload
  for (const key of ["data", "list", "items", "models", "results"]) {
    if (Array.isArray(payload?.[key])) return payload[key]
  }
  if (payload && typeof payload === "object" && (payload.id || payload.model)) return [payload]
  return []
}

// /aiApi/models/available 的形状没有公开文档：这里对常见包装都做兼容，
// 认出 0 个模型时返回空对象，让上层回落静态表。
export function fromAvailableModels(payload) {
  const catalog = {}
  for (const item of listOf(payload)) {
    const id = pickId(item)
    if (!id || catalog[id]) continue
    if (item?.enabled === false || item?.available === false || item?.status === "disabled") continue
    const note = typeof item?.description === "string" ? item.description : undefined
    catalog[id] = modelEntry({ id, name: pickName(item, id), note })
  }
  return catalog
}

export function modelListOf(catalog) {
  return Object.values(catalog).map((model) => ({
    id: model.id,
    object: "model",
    created: 0,
    owned_by: PROVIDER_NAME,
    ...(model.description ? { description: model.description } : {}),
  }))
}
