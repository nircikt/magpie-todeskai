// 插件选项的解析。
//
// magpie 把「插件选项」页保存的值作为**第二个参数**（pluginOptions）传进插件工厂；
// auth.checkin / auth.action 还能从第三个参数的 extra.input 再拿一份（更新更及时）。
//
// ⚠ 两条教训：
//   ① 选项类型不一定是布尔——走 JSON / 命令行 / 老版本时可能是 "false" / "0" / "off"，
//      只判 `=== false` 会让「关掉」被静默忽略（开关关了照样自动领积分）。
//   ② 工厂只在创建时执行一次，所以这些值要**每次请求现读**，不能存快照。

/** 选项的布尔归一：认得 true/false、1/0、"true"/"false"、"on"/"off"、开/关 */
export function flagOf(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback
  if (typeof value === "boolean") return value
  if (typeof value === "number") return value !== 0
  const text = String(value).trim().toLowerCase()
  if (["0", "false", "off", "no", "n", "关", "关闭"].includes(text)) return false
  if (["1", "true", "on", "yes", "y", "开", "开启"].includes(text)) return true
  return fallback
}

/**
 * 归一化后的选项。
 * chatMode: "openclaw"（转发对话）| "off"（只给模型列表和用量）
 * maxHistory: 重发多少轮历史（0 = 完全不带，最省积分）
 */
export function optionsOf(options) {
  const raw = options && typeof options === "object" ? options : {}
  const positive = (value, fallback) => {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
  }
  const maxHistoryRaw = raw.maxHistory
  // ⚠ 空串/空白串/null/undefined 回落默认 6：Number("")===0、Number(" ")===0 会把「宿主没给值」
  //   当成「用户要 0 轮历史」，模型静默失忆。false/[] 等非数字形状 likewise 回落。
  //   只有显式数字 0（或 "0"）才表示不带历史。
  const maxHistoryText = typeof maxHistoryRaw === "string" ? maxHistoryRaw.trim() : maxHistoryRaw
  // 只认十进制数字串："0x10"/"1e2" 这类有限数字串会被 Number 收成 16/100（第六轮 P3-2）
  const decimalText = typeof maxHistoryText === "string" && /^\d+(\.\d+)?$/.test(maxHistoryText)
  const maxHistoryGiven =
    maxHistoryText !== "" && maxHistoryText !== null && maxHistoryText !== undefined &&
    (typeof maxHistoryText === "number" || decimalText)
  return {
    chatMode: raw.chatMode === "off" ? "off" : "openclaw",
    requestTimeoutMs: positive(raw.requestTimeoutMs, 180000),
    idleTimeoutMs: positive(raw.idleTimeoutMs, 90000),
    maxHistory:
      maxHistoryGiven && Number(maxHistoryText) >= 0
        ? Math.floor(Number(maxHistoryText))
        : 6,
    autoDailySignin: flagOf(raw.auto_daily_signin, true),
    autoTasks: flagOf(raw.auto_tasks, false),
  }
}
