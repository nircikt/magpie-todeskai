// 用量 / 积分窗口。数据来自 /aiApi/user/balance/summary 与 /users/me/quota。
//
// ⚠ 路由铁律（magpie 契约）：厂商报了用量就必须把 used 原样给出。
//   早先这里恒填 used:0，结果余额 0（用光）的账号在 magpie 眼里是「全新账号」，
//   请求全被路由过去、全部撞「余额不足」——这就是那个 255/256 误路由事故的翻版。
//   现在：有 total 就用 (total-remaining)/total 算百分比；确实没有总量才省略 used。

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

/** 汇总 balance 的明细：{total, remaining}；读不到返回 null（绝不编 0） */
export function creditsOf(payload) {
  if (payload == null) return null
  const detail = Array.isArray(payload) ? payload : payload.detail ?? payload.data?.detail ?? null
  if (Array.isArray(detail) && detail.length) {
    let total = 0
    let remaining = 0
    let sawTotal = false
    let sawRemaining = false
    for (const entry of detail) {
      const t = numberAt(entry, ["total", "granted", "amount", "quota"])
      const r = numberAt(entry, ["remaining", "balance", "left", "available", "credits"])
      if (t !== null) {
        total += t
        sawTotal = true
      }
      if (r !== null) {
        remaining += r
        sawRemaining = true
      }
    }
    if (sawTotal || sawRemaining) {
      return { total: sawTotal ? total : null, remaining: sawRemaining ? remaining : null }
    }
  }
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const total = numberAt(payload, ["total", "granted"])
    const remaining = numberAt(payload, ["remaining", "balance", "available", "credits", "left"])
    if (total !== null || remaining !== null) return { total, remaining }
  }
  return null
}

function percentUsed(total, remaining) {
  if (!(total > 0)) return null
  // 剩余未知绝不能当满额算 used=0（调用方都已守卫，这里再兜一层防未来误用）
  if (remaining === null) return null
  // 上游偶发脏数据：remaining>total / remaining<0 不是「已用尽」也不是「全新账号」。
  // 一律钳成 0/100 会把异常窗口路由到队首/队尾；返回 null 让调用方省略 used。
  if (remaining < 0 || remaining > total) return null
  const used = ((total - remaining) / total) * 100
  if (!Number.isFinite(used)) return null
  return Math.max(0, Math.min(100, Math.round(used * 100) / 100))
}

export function formatCredits(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return ""
  if (Math.abs(value) >= 10000) return `${(value / 10000).toFixed(2)} 万`
  return String(Math.round(value * 100) / 100)
}

/** 每日免费额度的重置点：北京时间次日 00:00（quota 是按自然日发的） */
function nextResetIso(now = Date.now()) {
  const shanghai = new Date(now + 8 * 3600_000)
  shanghai.setUTCHours(24, 0, 0, 0)
  return new Date(shanghai.getTime() - 8 * 3600_000).toISOString()
}

export function windowsOf({ balance, quota }) {
  const windows = []

  const credits = creditsOf(balance)
  if (credits) {
    const { total, remaining } = credits
    // ⚠ 只知总量不知剩余时不能给 used=0：那会被当成「一点没用过」，
    //   余额已空的账号反而会被优先路由（P0-1 事故的另一种形状）。
    const used = remaining === null ? null : percentUsed(total, remaining)
    const anomaly = remaining !== null && total !== null && total > 0 && (remaining < 0 || remaining > total)
    const parts = []
    if (remaining !== null) parts.push(`剩余 ${formatCredits(remaining)}`)
    if (total !== null && total > 0) parts.push(`共 ${formatCredits(total)}`)
    if (anomaly) parts.push("数据异常")
    windows.push({
      name: "积分",
      // 只有真的知道总量且数据合理才给 used；给了 0 会被当成「没用过」
      ...(used !== null ? { used, limit: total } : { ...(total !== null && total > 0 ? { limit: total } : {}) }),
      ...(remaining !== null ? { amount: remaining } : {}),
      unit: "积分",
      display: `${parts.join(" / ")} 积分`.trim(),
    })
  }

  const daily = quota?.dailyUsage ?? quota?.daily ?? null
  const granted = numberAt(daily, ["granted", "total", "limit"]) ?? numberAt(quota, ["totalQuota", "total", "limit"])
  // 老形状（{remaining,total} 直接放顶层）也要认
  const dailyLeft = numberAt(daily, ["remaining", "left"]) ?? numberAt(quota, ["remaining", "left", "available"])
  const dailyUsedPercentRaw =
    numberAt(daily, ["usedPercentage"]) ??
    // ⚠ 只知总量不知剩余时绝不能算 used=0（percentUsed 会把 null 剩余当满额）：
    //   用尽的每日额度会被当成「全新账号」排到路由队首（积分窗口同款事故的每日版）。
    (dailyLeft !== null ? percentUsed(granted, dailyLeft) : null) ??
    (numberAt(daily, ["used"]) !== null && granted ? Math.round(((numberAt(daily, ["used"]) ?? 0) / granted) * 10000) / 100 : null)
  // 三条推算路统一钳 [0,100]：上游 usedPercentage 直通曾报 150、负 used 曾报 -5
  const rawOutOfRange =
    dailyUsedPercentRaw !== null && (dailyUsedPercentRaw < 0 || dailyUsedPercentRaw > 100)
  const dailyUsedPercent = dailyUsedPercentRaw === null || rawOutOfRange ? null : Math.max(0, Math.min(100, dailyUsedPercentRaw))
  // 0/0 的空白额度窗口只是噪声（这个账号就没有每日免费额度）：不显示
  if ((granted !== null && granted > 0) || (dailyLeft !== null && dailyLeft > 0)) {
    windows.push({
      name: "每日免费额度",
      ...(dailyUsedPercent !== null ? { used: dailyUsedPercent } : {}),
      ...(granted !== null ? { limit: granted } : {}),
      ...(dailyLeft !== null ? { amount: dailyLeft } : {}),
      unit: "点",
      resetsAt: nextResetIso(),
      display:
        rawOutOfRange
          ? `${granted !== null && dailyLeft !== null ? `${formatCredits(dailyLeft)} / ${formatCredits(granted)} 点` : granted !== null ? `共 ${formatCredits(granted)} 点` : `剩余 ${formatCredits(dailyLeft)} 点`} · 数据异常`
          : granted !== null && dailyLeft !== null
            ? `${formatCredits(dailyLeft)} / ${formatCredits(granted)} 点`
          : granted !== null
            ? `共 ${formatCredits(granted)} 点`
            : `剩余 ${formatCredits(dailyLeft)} 点`,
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
  const rawPlan = String(
    user?.vip?.level || user?.memberLevel || user?.vipLevel || user?.plan || quota?.planName || "",
  ).trim()
  // 没有真实套餐名就只显示厂商名，别拼出「ToDesk AI · ToDesk AI」
  const plan = rawPlan && rawPlan !== PROVIDER_NAME ? `${PROVIDER_NAME} · ${rawPlan}` : PROVIDER_NAME

  return {
    plan,
    user: label || undefined,
    renew: "manual",
    // ⚠ 不要返回 signIn: "kept"！magpie 的 notePluginLapse 把 "kept" 当无条件空操作，
    //   一旦账号被标过 lapsed（哪怕是一次瞬时 401），之后 200 的干净读取也永远清不掉，
    //   UI 就一直显示「已退出登录」（magpie issue #6078）。
    //   不返回 signIn + 无 error 时，magpie 走 `u.Error == ""` 分支把标记清掉。
    windows: windowsOf({ balance, quota }),
  }
}
