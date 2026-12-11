// OpenAI 兼容请求体里「消息内容」的形状检查。
//
// 为什么要单独检查：ToDesk AI 的网关接口 chat.send 只收**一个字符串** message，
// 本插件把多轮消息压成一段文本（见 chat.mjs 的 flattenMessages / composePrompt）。
// 图片 / PDF / 音频块没有地方放，压平过程会把它们丢掉。
// 「贴图成功、模型看不见」是最难查的坑，所以宁可当场 400 明说。

// 与 chat.mjs textOf 共用的文本块判据：只有这些类型会把 .text 送进 prompt。
// refusal / tool_use 等块虽可能带 text 字段，但语义不是用户正文，入口必须拒掉。
const TEXT_TYPES = new Set(["text", "input_text", "output_text", ""])

export function isTextPart(part) {
  if (typeof part === "string") return true
  if (!part || typeof part !== "object") return false
  const type = String(part.type || "").toLowerCase()
  return TEXT_TYPES.has(type) && typeof part.text === "string"
}


/**
 * 找第一条消息里的非文本内容块。
 * @returns {string} 块类型（"image_url" / "input_image" / "file" / "audio" …）；全是文本就返回 ""
 */
export function findNonTextPart(messages) {
  if (!Array.isArray(messages)) return ""
  for (const message of messages) {
    const content = message?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (typeof part === "string") continue
      if (!part || typeof part !== "object") continue
      const type = String(part.type || "").toLowerCase()
      if (!TEXT_TYPES.has(type)) return type
      if (typeof part.text !== "string") return type || "non_text"
    }
  }
  return ""
}
