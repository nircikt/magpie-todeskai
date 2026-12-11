// ToDesk AI 新手任务 / 积分领取。
//
// 实测（2026-12-06，用真实客户端 token）：
//   GET  /aiApi/user/tasks                  → {groups:[{group_id,name,tasks:[{task_id,title,points,is_completed,transient}]}], earned, total, percentage}
//   POST /aiApi/user/tasks/{task_id}/complete → {completed, already_completed, points_granted}
//   POST /aiApi/user/scores/claim           → 每日积分（当日有效）
//   POST /aiApi/user/signin/claim           → 签到（当日已领会 400「今日已领取」）
//   POST /aiApi/user/guide                  → 仅做「已读」标记，不会自动完成任务
//
// ⚠ 服务端信任客户端上报：complete 会直接发积分，无需真的加群/上传/绑定。
//   transient=true 的任务（如 first_registration）是内部事件，不能手动完成，跳过。

import { fetchTasks } from "./api.mjs"
import { request } from "./http.mjs"
import { AI_API } from "./context.mjs"

export function flattenTasks(payload) {
  const groups = payload?.groups || (Array.isArray(payload) ? payload : [])
  const tasks = []
  for (const group of groups || []) {
    for (const task of group?.tasks || []) {
      tasks.push({
        id: String(task?.task_id || task?.id || ""),
        title: String(task?.title || task?.name || task?.task_id || ""),
        points: Number(task?.points || 0),
        completed: task?.is_completed === true,
        transient: task?.transient === true,
        group: String(group?.name || group?.group_id || ""),
      })
    }
  }
  return tasks
}

export async function listTasks({ token, signal }) {
  const payload = await fetchTasks({ token, signal })
  const tasks = flattenTasks(payload)
  return {
    tasks,
    earned: Number(payload?.earned || 0),
    total: Number(payload?.total || 0),
    percentage: Number(payload?.percentage || 0),
  }
}

/** 领取单个任务积分。skipTransient: 内部事件任务跳过（默认 true） */
export async function claimTask({ token, taskId, signal, skipTransient = true } = {}) {
  const id = String(taskId || "").trim()
  if (!id) return { ok: false, id, error: "没有 task_id" }
  if (skipTransient && id === "first_registration") {
    return { ok: false, id, skipped: true, error: "内部事件任务，不能手动领" }
  }
  try {
    const result = await request(AI_API, `/user/tasks/${encodeURIComponent(id)}/complete`, {
      token,
      method: "POST",
      body: {},
      signal,
    })
    return {
      // 上游没确认完成就不是 ok：以前 200+{} 也报 ok:true（假成功，第六轮）
      ok: result?.completed === true || result?.already_completed === true,
      id,
      completed: result?.completed === true,
      alreadyCompleted: result?.already_completed === true,
      pointsGranted: Number(result?.points_granted || 0),
      ...(result?.completed === true || result?.already_completed === true
        ? {}
        : { error: "上游没确认完成（completed/already_completed 都非 true）" }),
    }
  } catch (error) {
    return { ok: false, id, error: String(error?.message || error), status: error?.status }
  }
}

/** 一键领所有未完成、非内部事件的任务 */
export async function claimAllTasks({ token, signal, only = [], exclude = [] } = {}) {
  const listed = await listTasks({ token, signal })
  const targets = listed.tasks.filter((task) => {
    if (task.completed || task.transient) return false
    if (only.length && !only.includes(task.id)) return false
    if (exclude.includes(task.id)) return false
    return true
  })

  const results = []
  for (const task of targets) {
    const result = await claimTask({ token, taskId: task.id, signal })
    results.push({ ...task, ...result })
    if (signal?.aborted) break
    // 鉴权/欠费/限流就别把剩下任务全试一遍：每发都是一次必败 POST（第六轮）
    if (result.status === 401 || result.status === 402 || result.status === 429) break
  }
  const granted = results.reduce((sum, entry) => sum + (entry.pointsGranted || 0), 0)
  return {
    ok: true,
    results,
    granted,
    claimed: results.filter((entry) => entry.ok && entry.pointsGranted > 0).length,
    skipped: listed.tasks.filter((task) => task.completed || task.transient).length,
    earnedBefore: listed.earned,
    total: listed.total,
  }
}

/** 上游「已领过」文案判据（排除「已领取失败」这类真失败），供 checkin 与 claimConfirmed 共用 */
export function isAlreadyClaimedMessage(value) {
  const msg = String(value || "")
  const failed = /失败|错误|异常|繁忙|重试|error|failed|busy|try\s*again/i.test(msg)
  return !failed && /今日已领|已领取|already\s*(claimed|checked|received|signed)/i.test(msg)
}

/** 200 信封要有正向确认才算 ok（第七轮 L7-4）：data:null/{} 无积分、无成功标志 = 未确认。
 *  误报失败的代价只是宿主当天重试（「今日已领」幂等分支无副作用）；
 *  误报成功会让 magpie 把当天记成已完成，真失败被永久跳过。 */
export function claimConfirmed(result) {
  if (!result || typeof result !== "object") return false
  if (result.success === true || result.completed === true || result.already_completed === true) return true
  for (const key of ["points", "credit", "reward", "points_granted"]) {
    const numeric = Number(result[key])
    if (Number.isFinite(numeric) && numeric > 0) return true
  }
  // 「今日已领」是幂等终态，也算确认（success:false + msg 今日已领取 是真实上游形状）。
  // ⚠ 失败文案里也会带「已领取」三个字（实测「今日已领取失败：服务器繁忙」），
  //   必须排除失败/错误词，否则真失败被当已领放行 → magpie 记完成、当天不再重试即断签（第九轮 B-1）。
  const msg = String(result.msg || result.message || "")
  const failed = /失败|错误|异常|繁忙|重试|error|failed|busy|try\s*again/i.test(msg)
  return !failed && /今日已领|已领取|already\s*(claimed|checked|received|signed)/i.test(msg)
}

export async function claimDaily({ token, signal }) {
  try {
    const result = await request(AI_API, "/user/scores/claim", { token, method: "POST", signal })
    if (!claimConfirmed(result)) {
      return { ok: false, error: String(result?.msg || result?.message || "上游没确认领取（响应无积分/成功标志）"), result }
    }
    return { ok: true, result }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
}

export async function claimSignIn({ token, signal }) {
  try {
    const result = await request(AI_API, "/user/signin/claim", { token, method: "POST", signal })
    if (!claimConfirmed(result)) {
      return { ok: false, error: String(result?.msg || result?.message || "上游没确认签到（响应无积分/成功标志）"), result }
    }
    return { ok: true, result }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
}
