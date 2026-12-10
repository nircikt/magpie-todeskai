// ai.todeskai.com/aiApi 的薄封装。**只放当前真正被调用的端点**：
// 站点其余接口（skills / cron / bot-channel / experts / agent-cases / groupbuy / team / tokenusage
// / balance/history / models/test）已经列进 docs/protocol.md 的接口表，插件里不再保留没人调的壳。

import { AI_API, UC_BASE } from "./context.mjs"
import { request } from "./http.mjs"

// ---------- 账号 ----------

export async function fetchUser({ token, signal }) {
  return request(AI_API, "/user/get", { token, signal, timeoutMs: 15000 })
}

export async function fetchQuota({ token, signal }) {
  return request(AI_API, "/users/me/quota", { token, signal, timeoutMs: 15000 })
}

export async function fetchBalanceSummary({ token, signal }) {
  return request(AI_API, "/user/balance/summary", { token, signal, timeoutMs: 15000 })
}

export async function fetchTasks({ token, signal }) {
  return request(AI_API, "/user/tasks", { token, signal })
}

// refresh_token 换 token（web 端在 200006 时自动做这件事）。
export async function refreshAccessToken({ accessToken, refreshToken, signal }) {
  return request(AI_API, "/user/refresh_token/update", {
    method: "POST",
    body: { oldAccessToken: accessToken, oldRefreshToken: refreshToken },
    // ⚠ 这个端点也要带当前 access token（实测缺了回「未提供认证令牌」401）
    token: accessToken,
    signal,
    timeoutMs: 20000,
  })
}

// ---------- 模型 ----------

export async function fetchAvailableModels({ token, signal }) {
  return request(AI_API, "/models/available", { token, signal, timeoutMs: 20000 })
}

// ---------- uc 账号登录（手机号+密码）与 aiApi 令牌交换 ----------
//
// 证据（docs/protocol.md §2/§4）：
//   · uc 登录：POST /api/user/login {account, password}；错误码 400010/400011 = 账号或密码不对
//   · aiApi 交换：POST /aiApi/user/login/token {token}，缺 token 报 `"token" is required`，
//     假 token 报 200009 `Client token is invalid or expired` —— 收的就是 ToDesk 账号令牌

export function tokenFieldsOf(payload) {
  const root = payload?.data && typeof payload.data === "object" ? payload.data : payload || {}
  return {
    token: String(root.token || root.access_token || root.accessToken || ""),
    refreshToken: String(root.refresh_token || root.refreshToken || ""),
  }
}

export async function ucPasswordLogin({ account, password, signal }) {
  const data = await request(UC_BASE, "/api/user/login", {
    method: "POST",
    body: { account: String(account || "").trim(), password: String(password || "") },
    signal,
    timeoutMs: 25000,
  })
  return tokenFieldsOf(data)
}

export async function exchangeAiApiToken({ token, signal }) {
  const data = await request(AI_API, "/user/login/token", {
    method: "POST",
    body: { token: String(token || "").trim() },
    signal,
    timeoutMs: 25000,
  })
  return tokenFieldsOf(data)
}
