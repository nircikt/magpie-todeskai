// 统一错误形状：给 magpie/opencode 的 OpenAI 兼容错误体。

export const CODES = Object.freeze({
  invalidRequest: "invalid_request_error",
  authentication: "authentication_error",
  sessionExpired: "SESSION_EXPIRED",
  upstream: "upstream_error",
  notImplemented: "not_implemented",
  rateLimit: "rate_limit_error",
})

export function jsonError(status, message, code = CODES.upstream, type = "upstream_error", extra = {}) {
  // 429 必须带 retry-after：不带的话调用方（opencode / 各 agent）只能瞎猜重试间隔，
  // 会把限流误判成雪崩。上游给了 Retry-After 就听上游的，没给才用 60 秒保守值。
  const { retryAfter, ...bodyExtra } = extra
  const wait = Number(retryAfter)
  const headers = {
    "cache-control": "no-store",
    ...(status === 429 ? { "retry-after": String(retryAfter != null && Number.isFinite(wait) && wait >= 0 ? Math.ceil(wait) : 60) } : {}),
  }
  return Response.json({ error: { message: String(message ?? "未知错误"), type, code, ...bodyExtra } }, { status, headers })
}

export function signInRequired(message) {
  return jsonError(401, message, CODES.authentication, "authentication_error")
}

/** 429 错误体补积分命中词：网关据此走 failCredit 秒透，而不是 failRate 指数重试把限流打雪崩。
 *  HTTP 路与 WS 路共用这一份（第六轮 P2-4：WS 路曾漏补）。 */
export function withCreditHint(message) {
  return `${message}（若持续限流请检查积分：余额不足/额度不足时先签到或做任务）`
}

export function notImplemented(path) {
  return jsonError(
    501,
    `${path || "这个路径"}还没实现：ToDesk AI 插件只反代 /models 和 /chat/completions`,
    CODES.notImplemented,
    "invalid_request_error",
  )
}

export class TodeskError extends Error {
  constructor(message, { status = 502, code = CODES.upstream, retryable = false, business = "", retryAfter = null } = {}) {
    super(String(message ?? "未知错误"))
    this.name = "TodeskError"
    this.status = status
    this.code = code
    this.retryable = retryable
    this.business = business // 上游业务错误码（如 400011）
    this.retryAfter = retryAfter // 上游 Retry-After（秒），429 时透传给调用方
  }
}

/** 状态码 → OpenAI 风格的 error.type（调用方常按 type 决定要不要重试） */
function typeOfStatus(status) {
  if (status === 401) return "authentication_error"
  // 403 是权限/模型级拒绝，不是鉴权失败：type 写 authentication_error 会让宿主把好账号标退出
  if (status === 403) return "invalid_request_error"
  if (status === 402) return "insufficient_quota"
  if (status === 429) return "rate_limit_error"
  if (status === 400 || status === 422) return "invalid_request_error"
  if (status === 501) return "not_implemented"
  return "upstream_error"
}

export function errorResponse(errorObject) {
  if (errorObject instanceof TodeskError) {
    // retryable 以前在这里丢掉：上层只能靠状态码猜，遇到 5xx + retryable=false 会白重试
    return jsonError(
      errorObject.status,
      errorObject.message,
      errorObject.code,
      typeOfStatus(errorObject.status),
      { retryable: errorObject.retryable === true, retryAfter: errorObject.retryAfter },
    )
  }
  const status = Number(errorObject?.status) || 502
  return jsonError(
    status,
    String(errorObject?.message || errorObject),
    errorObject?.code || CODES.upstream,
    typeOfStatus(status),
    { retryable: errorObject?.retryable === true, retryAfter: errorObject?.retryAfter },
  )
}

// ToDesk 侧响应经常把错误塞进 200 + {code, msg}。这里把「像错误」的 code 归一。
export function codeOf(payload) {
  const raw = payload?.statusCode ?? payload?.code
  if (raw == null) return null
  const numeric = Number(raw)
  return Number.isFinite(numeric) ? numeric : null
}

export function isSuccessCode(code) {
  return code === null || code === 0 || code === 200
}

export function messageOf(payload) {
  return (
    payload?.msg ||
    payload?.message ||
    payload?.errorMessage ||
    payload?.error?.message ||
    payload?.data?.msg ||
    ""
  )
}

/** 只有这些才算「令牌真的不能用了」；网络/5xx/模型级 403 不该把账号标成已退出 */
export function isAuthFailure(error) {
  if (!error) return false
  if (error.status === 401) return true
  if (String(error.code || "") === "SESSION_EXPIRED") return true
  const business = String(error.business || "")
  if (business === "200007" || business === "200009") return true
  return isAuthMessage(error.message)
}

/** 网关/上游错误文本里的真鉴权失败（WS res 错误、runError 都用它判 401）。
 *  ⚠ 模型级/订阅级文案（"Unauthorized to use this model"、"subscription invalid or expired"、
 *    "model requires premium token"）不是账号失效：判 401 会把好账号标「已退出」并触发无谓续期。 */
export function isAuthMessage(text) {
  const raw = String(text || "")
  // 订阅/档位级上下文优先排除：「subscription invalid or expired」「model requires premium token,
  // token invalid for this tier」是模型级拒绝，不是账号失效（skill 铁律 7）。
  if (/tier|premium|subscription|订阅|模型级/i.test(raw)) return false
  // 强鉴权词优先于 model 上下文：文案带 model 字样但明说令牌无效/过期仍是真鉴权失败
  // （第六轮探针："token is invalid for this model gateway" / "认证令牌无效：model 网关" 曾被吞成 403/502）。
  const strongAuth =
    /令牌不被接受|认证令牌无效|未提供认证令牌|SESSION_EXPIRED|token\s+(is\s+)?invalid|invalid\s+token|invalid\s+or\s+expired|authentication\s+failed|登录态已失效/i
  if (strongAuth.test(raw)) return true
  // 其余带 model/模型 字样的拒绝按模型级处理（403），不打死账号
  if (/model|模型/i.test(raw)) return false
  // 裸 "Unauthorized" / "invalid or expired" 仍是真鉴权失败（模型级/订阅级已被上一行排除）；
  // 第四轮收紧时把它们整族删掉，会把 WS 真 401 文案误判 502 → 账号不标失效也不续期。
  return /令牌不被接受|认证令牌无效|未提供认证令牌|SESSION_EXPIRED|token\s+(is\s+)?invalid|invalid\s+token|invalid\s+or\s+expired|authentication\s+failed|登录态已失效|\bunauthorized\b/i.test(raw)
}

/** 限流（不是余额、不是鉴权）：映射 429 + retry-after，别让上层当 502 重试风暴 */
export function isRateLimitMessage(text) {
  return /请求过于频繁|操作过于频繁|限流|频率限制|rate.?limit|too many requests|throttl/i.test(String(text || ""))
}

/** 模型级/订阅级拒绝：映射 403（权限），不是 401（账号失效）也不是 502（可重试上游错误） */
export function isModelLevelMessage(text) {
  const raw = String(text || "")
  return /model|tier|premium|subscription|订阅|模型级/i.test(raw) && /unauthori|invalid|expired|not allowed|permission|denied|requires/i.test(raw)
}
