// ai.todeskai.com / uc.todeskai.com 的 HTTP 客户端。
//
// 两处约定（逆向自 web 端，见 docs/protocol.md）：
//   1. 鉴权头是裸 token：`Authorization: <access_token>`（不带 Bearer）；下载类接口才要 `Bearer `。
//   2. 业务错误常常是 200 + {code, msg}，code 为 0/200 才算成功。

import { TodeskError, codeOf, isSuccessCode, messageOf, withCreditHint } from "./errors.mjs"

const DEFAULT_HEADERS = Object.freeze({
  accept: "application/json, text/plain, */*",
  "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
  "content-type": "application/json",
  origin: "https://ai.todeskai.com",
  referer: "https://ai.todeskai.com/client-ai/chatbox",
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
})

// ⚠ 必须优先用宿主注入的 fetch（magpie 传给插件工厂的 options.fetch）：
//   Bun 宿主在启动时就固化了代理与证书环境，插件自己拿 globalThis.fetch 会绕开它，
//   在「需要代理 / 自签 CA」的机器上表现为全部请求 502。没有注入时才退回全局 fetch。
let injectedFetch = null

export function configureHttp({ fetch: fetchImpl } = {}) {
  injectedFetch = typeof fetchImpl === "function" ? fetchImpl : null
  return injectedFetch
}

export function httpFetch() {
  return injectedFetch || globalThis.fetch
}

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
  // 自卫兜底：注入 fetch 可能吞掉 abort 永不 settle（超时后 Promise 一直挂）。
  // 跟超时 promise 赛跑，谁先落定用谁（第六轮怀疑项收敛）。
  // ⚠ 赛跑赢定后必须清掉这个定时器：不清的话每个请求都留一个最长 timeoutMs+100 的
  //   活定时器，短命进程（CLI/测试）请求 13ms 完成却要白等 30s 才能退出（第七轮 L-1 实测）。
  let hungTimer = null
  const hung = new Promise((_, reject) => {
    hungTimer = setTimeout(() => reject(new DOMException("请求超时（注入 fetch 吞了取消）", "TimeoutError")), timeoutMs + 100)
  })
  hung.catch(() => {}) // 赛跑赢定后这条 reject 不能变成 unhandledRejection

  let response
  let text
  try {
    const fetchPromise = httpFetch()(url, {
      method,
      headers: { ...DEFAULT_HEADERS, ...authHeaders(token), ...(headers || {}) },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      signal: controller.signal,
    })
    fetchPromise.catch(() => {}) // 赛跑输掉后它的 rejection 不能变成 unhandledRejection
    const settled = await Promise.race([fetchPromise.then((r) => r.text().then((bodyText) => [r, bodyText])), hung])
    response = settled[0]
    text = settled[1]
  } catch (networkError) {
    // 宿主注入的 fetch 可能抛自带状态的 TodeskError（如 499 取消）：原样透传，别重包成 502
    if (networkError instanceof TodeskError) throw networkError
    // 调用方主动取消 → 499，绝不重试；本地超时 → 504，也不重试（POST 重发=双倍计费）；
    // 只有 GET 的连接层错误才标 retryable（契约：重试只给 GET 一次）。
    if (signal?.aborted) {
      throw new TodeskError("请求被取消", { status: 499, code: "aborted" })
    }
    if (controller.signal.aborted) {
      throw new TodeskError(`请求超时（${timeoutMs}ms）：${url.host} 没读完响应体`, { status: 504, code: "upstream_error" })
    }
    // 注入 fetch 自带的超时/取消 DOMException（我们的 controller 没 abort）也要归一：
    // 包成 502 会让目录失败缓存把「取消/超时」记成「目录接口挂了」（第六轮 P3-1）。
    if (networkError?.name === "TimeoutError") {
      throw new TodeskError(`请求超时：${url.host}（注入 fetch 自带超时）`, { status: 504, code: "upstream_error" })
    }
    if (networkError?.name === "AbortError") {
      throw new TodeskError("请求被取消", { status: 499, code: "aborted" })
    }
    throw new TodeskError(`连不上 ${url.host}：${networkError?.message || networkError}`, {
      status: 502,
      retryable: method === "GET",
    })
  } finally {
    clearTimeout(timer)
    clearTimeout(hungTimer)
    signal?.removeEventListener?.("abort", onAbort)
  }

  let payload = null
  let parseOk = true
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    parseOk = false
    payload = null
  }
  // 200 但 body 不是 JSON（代理/认证门户拦截的 HTML）：以前静默返回 null，
  // 调用方把 null 当「成功但没数据」，签到/任务/目录全都假成功。
  // ⚠ 字面 "null" 是合法 JSON（parseOk=true），不能误判成非 JSON：
  //   /user/get 返回 null 时要交给 session 的 null-user 守卫去拒。
  if (response.ok && String(text || "").trim() && !parseOk) {
    throw new TodeskError(`上游返回了非 JSON 响应（HTTP ${response.status}，疑似被代理或认证门户拦截）`, {
      status: 502,
      retryable: method === "GET",
    })
  }

  if (response.status === 401) {
    throw new TodeskError(
      messageOf(payload) || "令牌不被接受：重新登录 ToDesk AI 客户端，复制一条新的访问令牌",
      { status: 401, code: "SESSION_EXPIRED" },
    )
  }
  if (!response.ok) {
    const code = codeOf(payload)
    // 4xx 原样透传（403 权限/模型级、404 模型不存在、402 余额）：折成 502 会让网关
    // 把「该搁置模型/该去充值」当成服务器故障去重试换号；403 折成 401 会误标账号退出。
    const status = response.status >= 500 ? 502 : response.status
    // 429 错误体带「余额不足/额度不足」命中词：网关据此走 failCredit 秒透，
    // 而不是按 failRate 指数 again 重试把限流打成雪崩（retry-after 由 errors.mjs 补）。
    const upstreamMessage = messageOf(payload) || `HTTP ${response.status} ${response.statusText || ""}`.trim()
    const message = status === 429 ? withCreditHint(upstreamMessage) : upstreamMessage
    // 上游 Retry-After 优先：秒数或 HTTP-date 都认；听上游的窗口，别自己瞎猜 60
    let retryAfter = null
    if (status === 429) {
      const raw = response.headers?.get?.("retry-after")
      if (raw != null && String(raw).trim()) {
        const seconds = Number(raw)
        retryAfter = Number.isFinite(seconds) ? seconds : Math.max(0, (Date.parse(raw) - Date.now()) / 1000)
      }
    }
    throw new TodeskError(
      message,
      {
        status,
        retryAfter,
        code:
          status === 429
            ? "rate_limit_error"
            : status === 402
              ? "insufficient_quota"
              : status === 403
                ? "forbidden"
                : status === 404
                  ? "model_not_found"
                  : status === 400 || status === 422
                    ? "invalid_request_error"
                    : "upstream_error",
        retryable: method === "GET" && (response.status >= 500 || response.status === 429),
        business: code === null ? "" : String(code),
      },
    )
  }

  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const code = codeOf(payload)
    if (!isSuccessCode(code)) {
      // 200009 = Client token is invalid or expired（实测 /user/login/token 的报错码），
      // 200006 = access 过期应续期（web 端拦截器就是拿它触发 refresh 重放），
      // 和 401/200007 一样属于「令牌真的不能用」，其余业务码算上游错（不打死账号）。
      // 200012 = refresh 还没到期（不是失败）：保留 business 给调用方判，别折成 502 触发上游故障路由。
      const authCode = code === 401 || code === 200006 || code === 200007 || code === 200009
      const notDue = code === 200012 || code === 200012.0
      const text = messageOf(payload) || `ToDesk 返回 code=${code}`
      const status = authCode ? 401 : notDue ? 409 : isCreditShortage(text) ? 402 : 502
      throw new TodeskError(text, {
        status,
        code: status === 401 ? "SESSION_EXPIRED" : status === 402 ? "insufficient_quota" : status === 409 ? "not_due" : "upstream_error",
        business: String(code),
      })
    }
    if ("data" in payload) return payload.data
  }
  return payload
}

/** 余额 / 积分不够：这既不是账号失效，也不该让上层以为是上游故障 */
export function isCreditShortage(message) {
  return /余额不足|积分不足|额度不足|insufficient\s+(?:\w+\s+){0,2}(credit|balance|quota|funds)|no\s*credit|out\s*of\s*credit|quota\s*exceeded/i.test(String(message || ""))
}
