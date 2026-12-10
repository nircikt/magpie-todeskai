// 统一错误形状：给 magpie/opencode 的 OpenAI 兼容错误体。

export const CODES = Object.freeze({
  invalidRequest: "invalid_request_error",
  authentication: "authentication_error",
  sessionExpired: "SESSION_EXPIRED",
  upstream: "upstream_error",
  notImplemented: "not_implemented",
  rateLimit: "rate_limit_error",
})

export function jsonError(status, message, code = CODES.upstream, type = "upstream_error") {
  // 429 必须带 retry-after：不带的话调用方（opencode / 各 agent）只能瞎猜重试间隔，
  // 会把限流打成雪崩。60 秒是 ToDesk 侧限流窗口的保守值。
  const headers = { "cache-control": "no-store", ...(status === 429 ? { "retry-after": "60" } : {}) }
  return Response.json({ error: { message: String(message ?? "未知错误"), type, code } }, { status, headers })
}

export function signInRequired(message) {
  return jsonError(401, message, CODES.authentication, "authentication_error")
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
  constructor(message, { status = 502, code = CODES.upstream, retryable = false, business = "" } = {}) {
    super(String(message ?? "未知错误"))
    this.name = "TodeskError"
    this.status = status
    this.code = code
    this.retryable = retryable
    this.business = business // 上游业务错误码（如 400011）
  }
}

/** 状态码 → OpenAI 风格的 error.type（调用方常按 type 决定要不要重试） */
function typeOfStatus(status) {
  if (status === 401 || status === 403) return "authentication_error"
  if (status === 402) return "insufficient_quota"
  if (status === 429) return "rate_limit_error"
  if (status === 400 || status === 422) return "invalid_request_error"
  if (status === 501) return "not_implemented"
  return "upstream_error"
}

export function errorResponse(errorObject) {
  if (errorObject instanceof TodeskError) {
    // retryable 以前在这里丢掉：上层只能靠状态码猜，遇到 5xx + retryable=false 会白重试
    return jsonError(errorObject.status, errorObject.message, errorObject.code, typeOfStatus(errorObject.status))
  }
  const status = Number(errorObject?.status) || 502
  return jsonError(status, String(errorObject?.message || errorObject), errorObject?.code || CODES.upstream, typeOfStatus(status))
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
