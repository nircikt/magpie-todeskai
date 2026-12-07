// 用量 / 积分窗口。数据来自 /aiApi/user/balance/summary 与 /users/me/quota。
// 字段名在 ToDesk 侧未公开，这里按常见写法取，取不到就少显示一项，不编数字。

import { PROVIDER_NAME } from "./context.mjs"
import { fetchBalanceSummary, fetchQuota } from "./api.mjs"
import { accountLabel } from "./credential.mjs"

function numberAt(object, keys) {
  for (const key of keys) {
    const value = object?.[key]
    const numeric = typeof value === "string" ? Number(value) : value
    if (typeof numeric === "number" && Number.isFinite(numeric)) return numeric
  }
  return null
}

function sumOfCredits(payload) {
  if (payload == null) return null
  if (Array.isArray(payload)) {
    const parts = payload.map((entry) => numberAt(entry, ["balance", "remaining", "amount", "credits"]) ?? 0)
    return parts.length ? parts.reduce((total, part) => total + part, 0) : null
  }
  return numberAt(payload, ["remaining", "balance", "total", "available", "credits", "left"])
}

export function formatCredits(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return ""
  if (Math.abs(value) >= 10000) return `${(value / 10000).toFixed(2)} 万`
  return String(Math.round(value * 100) / 100)
}

export function windowsOf({ balance, quota }) {
  const windows = []

  const creditBalance = sumOfCredits(balance)
  if (creditBalance !== null) {
    windows.push({
      name: "积分",
      used: 0,
      amount: creditBalance,
      limit: null,
      unit: "积分",
      display: `剩余 ${formatCredits(creditBalance)} 积分`,
    })
  }

  const quotaRemaining = numberAt(quota, ["remaining", "left", "available", "balance", "quota"])
  const quotaTotal = numberAt(quota, ["total", "limit", "quotaTotal", "max"])
  if (quotaRemaining !== null || quotaTotal !== null) {
    const limit = quotaTotal ?? null
    const amount = quotaRemaining ?? null
    const usedPercent =
      limit && amount !== null ? Math.max(0, Math.min(100, Math.round(((limit - amount) / limit) * 10000) / 100)) : 0
    windows.push({
      name: "额度",
      used: usedPercent,
      amount: amount ?? 0,
      limit,
      unit: "次",
      display: amount !== null ? `剩余 ${formatCredits(amount)}` : "额度未知",
    })
  }

  return windows
}

export async function readUsage({ token, user, signal }) {
  const [balance, quota] = await Promise.all([
    fetchBalanceSummary({ token, signal }).catch(() => null),
    fetchQuota({ token, signal }).catch(() => null),
  ])

  const label = accountLabel(user) || accountLabel(balance) || ""
  const plan =
    user?.vip?.level || user?.memberLevel || user?.vipLevel || user?.plan || PROVIDER_NAME

  return {
    plan: `ToDesk AI · ${String(plan)}`,
    user: label || undefined,
    renew: "manual",
    // ⚠ 不要返回 signIn: "kept"！magpie 的 notePluginLapse 把 "kept" 当无条件空操作，
    //   一旦账号被标过 lapsed（哪怕是一次瞬时 401），之后 200 的干净读取也永远清不掉，
    //   UI 就一直显示「已退出登录」（magpie issue #6078）。
    //   不返回 signIn + 无 error 时，magpie 走 `u.Error == ""` 分支把标记清掉。
    windows: windowsOf({ balance, quota }),
  }
}
