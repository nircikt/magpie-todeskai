// ai.todeskai.com/aiApi 的薄封装。所有路径都来自 web 端 chunk-api 的实测字符串
// （见 docs/protocol.md 的接口表）。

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

export async function fetchBalanceHistory({ token, page = 1, limit = 20, category, signal }) {
  return request(AI_API, "/user/balance/history", {
    token,
    signal,
    query: { page, limit, ...(category ? { category } : {}) },
  })
}

export async function fetchTokenUsage({ token, signal }) {
  return request(AI_API, "/user/tokenusage", { token, signal })
}

export async function claimDailyCredits({ token, signal }) {
  return request(AI_API, "/user/scores/claim", { token, method: "POST", signal })
}

export async function claimSignIn({ token, signal }) {
  return request(AI_API, "/user/signin/claim", { token, method: "POST", signal })
}

export async function fetchTasks({ token, signal }) {
  return request(AI_API, "/user/tasks", { token, signal })
}

export async function completeTask({ token, taskId, signal }) {
  return request(AI_API, `/user/tasks/${encodeURIComponent(taskId)}/complete`, {
    token,
    method: "POST",
    signal,
  })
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

export async function fetchModelProviders({ token, signal }) {
  return request(AI_API, "/models/providers", { token, signal })
}

export async function testModelConfig({ token, config, signal }) {
  return request(AI_API, "/models/test", {
    token,
    method: "POST",
    body: config,
    signal,
    timeoutMs: 120000,
  })
}

// ---------- Skill / 定时任务 / IM 绑定（官网功能面板用） ----------

export async function fetchSkills({ token, params = {}, signal } = {}) {
  return request(AI_API, "/skills", { token, query: params, signal })
}

export async function fetchCronJobs({ token, agentId, signal } = {}) {
  return request(AI_API, "/openclaw/cron/jobs", {
    token,
    query: { sort: "createdAtMs", ...(agentId ? { agentId } : {}) },
    signal,
  })
}

export async function fetchBotChannels({ token, signal } = {}) {
  return request(AI_API, "/bot-channel/list", { token, signal })
}

export async function fetchBotQrcode({ token, botChannelId, agentId, signal } = {}) {
  return request(AI_API, `/bot-channel/user/${encodeURIComponent(botChannelId)}/qrcode`, {
    token,
    query: agentId ? { agentId } : {},
    signal,
  })
}

export async function fetchExperts({ token, signal } = {}) {
  return request(AI_API, "/experts", { token, signal })
}

export async function fetchAgentCases({ token, signal } = {}) {
  return request(AI_API, "/agent-cases/homepage", { token, signal })
}

// ---------- uc.todeskai.com（ToDesk 主账号：积分 / 套餐 / 拼团 / 团队） ----------

export async function fetchUcScores({ token, signal }) {
  return request(UC_BASE, "/api/user/scores", { token, signal })
}

export async function fetchUcProduct({ token, signal }) {
  return request(UC_BASE, "/api/user/product/info", { token, signal })
}

export async function fetchUcGroupBuyProducts({ token, signal }) {
  return request(UC_BASE, "/api/groupbuy/products", { token, signal })
}

export async function fetchUcTeamInfo({ token, signal }) {
  return request(UC_BASE, "/api/team/info", { token, signal })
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
