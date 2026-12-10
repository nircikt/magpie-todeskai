// 登录态解析与校验。
//
// 「登录了一定要读取到登录状态」：任何一条登录路拿到的令牌都要过一遍
// /aiApi/user/get —— 通过才算成功（返回昵称/uid/到期时间）；token 已过期但带
// refresh_token 的，先 /aiApi/user/refresh_token/update 换新再验。

import { exchangeAiApiToken, fetchUser, refreshAccessToken } from "./api.mjs"
import { isExpired, normalizeCredential } from "./credential.mjs"
import { TodeskError } from "./errors.mjs"

/** 把粘贴回来的内容（JSON / 请求头 / 裸 token / query）解析成 {token, refreshToken} */
export function parsePastedLogin(text) {
  const normalized = normalizeCredential(text)
  if (!normalized.ok) return null
  return { token: normalized.credential.token, refreshToken: normalized.credential.refreshToken }
}

/**
 * ToDesk 账号令牌 → aiApi 令牌。
 * 先直连 /aiApi/user/get 试；不行就走交换口 POST /aiApi/user/login/token {token}（
 * 实测缺 token 报 `"token" is required`，假 token 报 200009 —— 收的就是账号令牌）。
 */
export async function accountLoginToAiApi({ accountToken, refreshToken = "", signal } = {}) {
  const token = String(accountToken || "").trim()
  if (!token) return { ok: false, error: "登录响应里没有 token" }

  // 1) 直连
  try {
    const user = await fetchUser({ token, signal })
    if (user && typeof user === "object") {
      return { ok: true, token, refreshToken, user, note: "（账号令牌直连）" }
    }
  } catch {
    // 落到交换
  }

  // 2) 交换
  try {
    const swapped = await exchangeAiApiToken({ token, signal })
    if (!swapped.token) {
      return { ok: false, error: "交换接口没返回 access token" }
    }
    const user = await fetchUser({ token: swapped.token, signal })
    // 200 + null/非对象用户 = 代理/门户假成功：记 verified 会入库一个无 uid 的假账号
    if (!user || typeof user !== "object") {
      return { ok: false, error: "登录态没有通过校验：交换后 /user/get 没返回用户信息" }
    }
    return {
      ok: true,
      token: swapped.token,
      refreshToken: swapped.refreshToken || refreshToken,
      user,
      note: "（账号令牌交换）",
    }
  } catch (error) {
    return { ok: false, error: `这个账号在 AI 侧不可用：${String(error?.message || error)}` }
  }
}

export async function resolveLoginState({ token, refreshToken, signal, allowRefresh = true } = {}) {
  const rawToken = String(token || "").replace(/^Bearer\s+/i, "").trim()
  if (!rawToken) {
    return { ok: false, error: "没有令牌：这条登录路没拿到任何 token" }
  }

  // 过期了但还有 refresh_token → 先换新
  const normalized = normalizeCredential(rawToken)
  if (!normalized.ok) return { ok: false, error: normalized.message }
  const credential = { ...normalized.credential, refreshToken: String(refreshToken || normalized.credential.refreshToken) }

  // ⚠ allowRefresh=false：只验不轮换。refresh 轮换不可逆（服务端作废旧 refresh），
  //   磁盘跟随路拿别账号/过期的盘令牌去轮换会把客户端自己的续期能力打死（第六轮 P1）。
  let refreshAttempted = false
  if (allowRefresh && isExpired(credential) && credential.refreshToken) {
    refreshAttempted = true
    try {
      const swapped = await refreshAccessToken({ accessToken: credential.token, refreshToken: credential.refreshToken, signal })
      const newToken = swapped?.access_token || swapped?.token || swapped?.accessToken || ""
      const newRefresh = swapped?.refresh_token || swapped?.refreshToken || credential.refreshToken
      if (newToken) {
        return await verifyToken({ token: newToken, refreshToken: newRefresh, signal, note: "（已用 refresh_token 换新）", allowRefresh: false })
      }
    } catch {
      // 换不动就带着原 token 去验，让 /user/get 给出真正的错误
    }
  }

  // 同一条链已经 POST 过 refresh 就不再发第二次（POST 绝不重试：服务端可能已轮换但响应丢失，
  // 再拿旧 refresh 发一次必 200007，第一次轮换出的新凭据从未落库 → 续期链断，第六轮 P2-3）
  return verifyToken({ token: credential.token, refreshToken: credential.refreshToken, signal, allowRefresh: allowRefresh && !refreshAttempted })
}

async function verifyToken({ token, refreshToken, signal, note = "", allowRefresh = true }) {
  try {
    const user = await fetchUser({ token, signal })
    // 200 但 body 是 null/非对象：不算校验通过（否则「verified」是假的）
    if (!user || typeof user !== "object") {
      return { ok: false, error: "登录态没有通过校验：/user/get 没返回用户信息" }
    }
    return { ok: true, token, refreshToken: refreshToken || "", user, note }
  } catch (error) {
    if (allowRefresh && error instanceof TodeskError && (error.status === 401 || error.code === "SESSION_EXPIRED") && refreshToken) {
      // 服务端说无效 → 再给 refresh 一次机会（很多场景 access 已死但 refresh 还活着）
      try {
        const swapped = await refreshAccessToken({ accessToken: token, refreshToken, signal })
        const newToken = swapped?.access_token || swapped?.token || swapped?.accessToken || ""
        if (newToken) {
          const freshUser = await fetchUser({ token: newToken, signal })
          // 与主路同款守卫：200 + null body 不算校验通过（第三轮只补了主路，漏了这条重试路）
          if (!freshUser || typeof freshUser !== "object") {
            return { ok: false, error: "登录态没有通过校验：刷新后 /user/get 没返回用户信息" }
          }
          return { ok: true, token: newToken, refreshToken: swapped?.refresh_token || swapped?.refreshToken || refreshToken, user: freshUser, note: "（已自动刷新并校验）" }
        }
      } catch {
        // 落到下面的统一错误
      }
    }
    return { ok: false, error: `登录态没有通过校验：${String(error?.message || error)}` }
  }
}
