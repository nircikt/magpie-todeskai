// 模型目录：实测内置表兜底 + 账号级 /aiApi/models/available 动态覆盖。
//
// ⚠ 契约要点（magpie 0.1.5560）：
//   · provider.models 里上游真正接受的 id 放 `api.id`；旧字段 `apiId` 已不被识别（这里不再输出）
//   · capabilities.input / output 必须是五类布尔（text/image/audio/video/pdf），
//     只写 {text:true} 会被当成「厂商未表态」回退 models.dev 投票 → 收不了图的模型被当能收图
//   · free 的判据是「是否消耗订阅额度」，ToDesk AI 按积分扣费 → false
//   · limit.context 上游没给，就不填（禁止凭印象编，填小了 agent 会提前压缩）
//
// ⚠ 暴露 id 编码（0.12.0，路径 A）：`tds-` 前缀 + 上游 id 的单横线写双横线。
//   magpie 网关 /v1/models 会按模型 id 套内置 models.dev 目录——裸 id（deepseek-v4.1-flash 等）
//   命中内置条目后，context_length / pricing / reasoning_levels 全被目录值覆盖，
//   插件声明的诚实值（context:0 / cost:0）在目录出口失效（2026-12-10 实测）。
//   实测只加 tds- 前缀仍命中（宿主按家族/后缀匹配），把横线打断成双横线才脱开目录键；
//   双横线可无损还原，上游真实 id 保留在 api.id，对话链路用 upstreamIdOf() 还原。

import { BUILTIN_MODELS, PROVIDER_NAME } from "./context.mjs"

const SDK_PACKAGE = "@ai-sdk/openai-compatible"

// 暴露给 magpie / 客户端的 id 前缀；上游 id 不带它。
export const EXPOSED_PREFIX = "tds-"

// 宿主目录按「家族/后缀」匹配 models.dev 条目（实测：加 tds- 前缀仍命中，反转/打断 id 才脱开）。
// 所以暴露 id 把上游 id 的每个单横线写成双横线：后缀不再等于目录键，且可无损还原。
const breakId = (id) => String(id).replace(/-/g, "--")
const healId = (id) => String(id).replace(/--/g, "-")

/** 上游 id → 暴露 id（避开 magpie 内置 models.dev 目录的家族/后缀匹配）。 */
export function exposedId(upstreamId) {
  return `${EXPOSED_PREFIX}${breakId(upstreamId)}`
}

/** 暴露 id → 上游 id；没带前缀的原样返回（兼容旧客户端直接发上游 id）。前缀大小写不敏感。 */
export function upstreamIdOf(modelId) {
  const id = String(modelId ?? "")
  return /^tds-/i.test(id) ? healId(id.slice(EXPOSED_PREFIX.length)) : id
}

const ALL_FALSE = Object.freeze({ text: false, image: false, audio: false, video: false, pdf: false })

export function modelEntry({ id, name, note, apiId, mult, score }) {
  const multiplier = typeof mult === "number" && mult > 0 ? mult : null
  const description = [note, multiplier ? `消耗 ×${multiplier}` : "", score ? `智能 ${score}` : ""]
    .filter(Boolean)
    .join(" · ")
  return {
    id,
    name: name || id,
    // 上游接受的 id：动态目录的 modelId 可能和展示 id 不同
    api: { id: apiId || id, url: "", npm: SDK_PACKAGE },
    status: "active",
    // ⚠ 不声明 variants：chat.send 的参数是**严格 schema**，多一个字段整条请求被拒
    //   （实测 `unexpected property 'tools'`），上游没有任何「思考强度」开关，写了也只是让 UI
    //   选一个不起作用的东西。
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    // 上游只报「倍率」，不报上下文档位：0 = 未知，绝不凭印象编（编小了 agent 会提前压缩）
    limit: { context: 0, output: 0 },
    // 消耗的是账号积分，不是免费额度
    free: false,
    // ⚠ 上游**没有工具调用**：chat.send 拒收 tools（实测 INVALID_REQUEST: unexpected property 'tools'），
    //   声明 true 只会让宿主把 tools 发过来、插件再默默丢掉 → agent 以为自己有工具，白烧 token。
    tool_call: false,
    // ⚠ 同样不能声明图片/PDF 输入：chat.send 的 message 只收**一个字符串**，
    //   插件把消息压成文本（textOf 只取 text 块），图片块会被丢掉。
    //   声明 true 的话，用户贴图会「发出去但模型看不见」，比直接说收不了更坑。
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      temperature: true,
      // 上游会把 thinking 块推下来，插件转成 reasoning_content
      reasoning: true,
      toolcall: false,
      attachment: false,
      // 五类布尔一个不少：缺项会被当成「未表态」
      input: { ...ALL_FALSE, text: true },
      output: { ...ALL_FALSE, text: true },
    },
    ...(description ? { description } : {}),
    owned_by: PROVIDER_NAME,
  }
}

export function fallbackModels() {
  const catalog = {}
  for (const builtin of BUILTIN_MODELS) {
    const id = exposedId(builtin.id)
    catalog[id] = modelEntry({
      id,
      apiId: builtin.id,
      name: builtin.name,
      note: builtin.note,
      mult: builtin.mult,
      score: builtin.score,
    })
  }
  // 兜底目录打标记：宿主据此知道「这不是权威在线目录」，稍后还会重试拉真目录
  Object.defineProperty(catalog, Symbol.for("magpie.fellBack"), { value: true, enumerable: false })
  return catalog
}

function pickId(item) {
  if (!item || typeof item !== "object") return ""
  // ⚠ 不用展示名兜底：上游对未知 id 不拒收、会照跑默认模型并扣它的积分，
  //   拿 display name 当上游 id 等于静默烧错模型的钱（第六轮怀疑项收敛）
  for (const key of ["modelId", "id", "model", "model_id", "model_name", "code", "key"]) {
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
  if (payload && typeof payload === "object" && (payload.id || payload.model || payload.modelId)) return [payload]
  return []
}

// /aiApi/models/available 实测形状：[{provider,name,modelId,identity,desc,type,selectable,default,
//   display:{intelligenceScore,consumptionMultiplier}}]。这里对常见包装都做兼容，
// 认出 0 个模型时返回空对象，让上层回落静态表。
export function fromAvailableModels(payload) {
  const catalog = {}
  for (const item of listOf(payload)) {
    const upstream = pickId(item)
    if (!upstream) continue
    const id = exposedId(upstream)
    if (catalog[id]) continue
    if (item?.enabled === false || item?.available === false || item?.selectable === false || item?.status === "disabled") continue
    const display = item?.display ?? item?.meta ?? {}
    const mult = typeof display?.consumptionMultiplier === "number" ? display.consumptionMultiplier : undefined
    const score = typeof display?.intelligenceScore === "number" ? display.intelligenceScore : undefined
    const note =
      (typeof item?.desc === "string" && item.desc.trim()) ||
      (typeof item?.description === "string" && item.description.trim()) ||
      (typeof item?.provider === "string" && item.provider.trim()) ||
      undefined

    catalog[id] = modelEntry({
      id,
      name: pickName(item, upstream),
      note,
      apiId: upstream,
      mult,
      score,
    })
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
