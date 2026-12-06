// ai.todeskai.com / uc.todeskai.com 的 HTTP 客户端。
//
// 两处约定（逆向自 web 端，见 docs/protocol.md）：
//   1. 鉴权头是裸 token：`Authorization: <access_token>`（不带 Bearer）；下载类接口才要 `Bearer `。
//   2. 业务错误常常是 200 + {code, msg}，code 为 0/200 才算成功。

import { TodeskError, codeOf, isSuccessCode, messageOf } from "./errors.mjs"

const DEFAULT_HEADERS = Object.freeze({
  accept: "application/json, text/plain, */*",
  "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
  "content-type": "application/json",
  origin: "https://ai.todeskai.com",
  referer: "https://ai.todeskai.com/client-ai/chatbox",
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
})

export function authHeaders(token, extra = {}) {
  return token ? { ...extra, authorization: String(token).replace(/^Bearer\s+/i, "") } : { ...extra }
}

export function bearerHeaders(token, extra = {}) {
  return token
    ? { ...extra, authorization: `Bearer ${String(token).replace(/^Bearer\s+/i, "")}` }
    : { ...extra }
}

// 统一请求：返回已经拆掉外层 {code,data} 的 data；业务错误抛 TodeskError。
export async function request(base, path, { token, method = "GET", body, query, signal, timeoutMs = 30000, headers } = {}) {
  // ⚠ base 常带路径前缀（…/aiApi），必须拼在尾斜杠后面，否则会被开头的 "/" 丢掉
  const baseUrl = new URL(String(base).endsWith("/") ? base : `${base}/`)
  const url = new URL(String(path || "").replace(/^\//, ""), baseUrl)
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue
    url.searchParams.set(key, String(value))
  }

  const controller = new AbortController()
  const onAbort = () => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(new Error(`请求超时（${timeoutMs}ms）`)), timeoutMs)

  let response
  try {
    response = await fetch(url, {
      method,
      headers: { ...DEFAULT_HEADERS, ...authHeaders(token), ...(headers || {}) },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      signal: controller.signal,
    })
  } catch (networkError) {
    throw new TodeskError(`连不上 ${url.host}：${networkError?.message || networkError}`, {
      status: 502,
      retryable: true,
    })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.("abort", onAbort)
  }

  const text = await response.text().catch(() => "")
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = null
  }

  if (response.status === 401 || response.status === 403) {
    throw new TodeskError(
      messageOf(payload) || "令牌不被接受：重新登录 ToDesk AI 客户端，复制一条新的访问令牌",
      { status: 401, code: "SESSION_EXPIRED" },
    )
  }
  if (!response.ok) {
    const code = codeOf(payload)
    throw new TodeskError(
      messageOf(payload) || `HTTP ${response.status} ${response.statusText || ""}`.trim(),
      { status: response.status === 429 ? 429 : 502, code: response.status === 429 ? "rate_limit_error" : "upstream_error", retryable: response.status >= 500 || response.status === 429 },
    )
  }

  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const code = codeOf(payload)
    if (!isSuccessCode(code)) {
      const status = code === 401 || code === 200007 ? 401 : 502
      throw new TodeskError(messageOf(payload) || `ToDesk 返回 code=${code}`, {
        status,
        code: status === 401 ? "SESSION_EXPIRED" : "upstream_error",
        business: String(code),
      })
    }
    if ("data" in payload) return payload.data
  }
  return payload
}
