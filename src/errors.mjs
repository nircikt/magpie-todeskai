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
  return Response.json(
    { error: { message: String(message ?? "未知错误"), type, code } },
    { status, headers: { "cache-control": "no-store" } },
  )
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

export function errorResponse(errorObject) {
  if (errorObject instanceof TodeskError) {
    return jsonError(errorObject.status, errorObject.message, errorObject.code)
  }
  return jsonError(502, String(errorObject?.message || errorObject))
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
