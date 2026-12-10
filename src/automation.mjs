// 自动化任务积分：把已验证「服务端认可真实行为」的任务做成一键流程。
//
// 实测结论（2026-12-06，账号 1500134916）：
//   可自动（服务端验真实行为）：
//     upload_image / upload_pdf  —— POST /aiApi/upload 上传文件即完成（已实测 +100/+100）
//     conversation_30            —— OpenClaw 建 30 个会话对话（已实测 +300）
//     read_guide / set_workspace —— POST complete 直接给分（已实测 +200/+100）
//     first_conversation / install_skill / create_agent / use_agent / switch_model —— 已完成
//   自动化受限（external user 禁止 / 需真人）：
//     create_schedule_task —— cron.add / aiApi cron.jobs 都需内部权限（external user 被拒）
//     share_link_extract   —— 需真的从分享链接打开网页（track 接口不触发）
//     multi_device_login / bind_chat_tool / clawbot_command / cross_device_file —— 需第二台设备或真人扫码


import { readFromClientDisk } from "./client.mjs"
import { TodeskError, codeOf, isAuthFailure, isRateLimitMessage, isSuccessCode, messageOf } from "./errors.mjs"
import { httpFetch, isCreditShortage } from "./http.mjs"
import { AI_API } from "./context.mjs"
import { runOpenClawChat } from "./chat.mjs"
import { claimAllTasks, claimDaily, claimSignIn, listTasks } from "./tasks.mjs"

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
)
const PDF_MIN = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF",
  "utf8",
)

export async function uploadFile({ token, name, buffer, mime, signal, timeoutMs = 60000 }) {
  const form = new FormData()
  form.append("file", new Blob([buffer], { type: mime }), name)
  // ⚠ 必须走宿主注入的 fetch（同 http.mjs）：绕开它的话，需要代理/自签 CA 的机器上
  //   其它请求都通、只有上传挂在 502，任务积分就永远领不到。
  // ⚠ 上传也要有超时：checkin/action 调它时不带 signal，上游卡住会把每日签到挂死。
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(new Error(`上传超时（${timeoutMs}ms）`)), timeoutMs)
  // 自卫兜底（第七轮 L-2，与 http.request 同款）：注入 fetch 可能吞掉 abort 永不 settle，
  // 没有这条赛跑时上传会把每日签到/用量卡按钮整个挂死（实测 timeoutMs=300 仍挂 >2s）。
  let hungTimer = null
  const hung = new Promise((_, reject) => {
    hungTimer = setTimeout(() => reject(new DOMException("上传超时（注入 fetch 吞了取消）", "TimeoutError")), timeoutMs + 100)
  })
  hung.catch(() => {})
  try {
    const work = (async () => {
      const response = await httpFetch()(`${AI_API}/upload`, {
        method: "POST",
        headers: { authorization: token },
        body: form,
        signal: controller.signal,
      })
      const text = await response.text()
      return [response, text]
    })()
    work.catch(() => {}) // 赛跑输掉后的 rejection 不能变成 unhandledRejection
    const [response, text] = await Promise.race([work, hung])
    if (!response.ok) throw new TodeskError(`上传失败（HTTP ${response.status}）：${text.slice(0, 200)}`, { status: 502 })
    let payload = null
    try {
      payload = JSON.parse(text)
    } catch {
      throw new TodeskError(`上传响应不是 JSON：${text.slice(0, 120)}`, { status: 502 })
    }
    // 200 + 业务错误码也要归一：以前直接 return data，上传失败被记成 ok:true 假成功
    if (payload && typeof payload === "object" && !isSuccessCode(codeOf(payload))) {
      const msg = messageOf(payload) || `上传返回 code=${codeOf(payload)}`
      throw new TodeskError(msg, { status: isCreditShortage(msg) ? 402 : 502, code: isCreditShortage(msg) ? "insufficient_quota" : "upstream_error" })
    }
    // data:null/{} 的空信封不算上传成功（第七轮 L7-4）：没有文件信息就是没确认，
    // 报 ok:true 会让任务报告把没传上去的文件记成已完成
    const data = payload?.data ?? payload
    if (!data || typeof data !== "object" || !(data.key || data.url || data.fileId || data.id)) {
      throw new TodeskError("上传响应没有文件信息（data 为空或缺 key/url）", { status: 502 })
    }
    return data
  } catch (error) {
    if (signal?.aborted) throw new TodeskError("上传被取消", { status: 499, code: "aborted" })
    if (controller.signal.aborted) throw new TodeskError(`上传超时（${timeoutMs}ms）`, { status: 504 })
    if (error?.name === "TimeoutError") throw new TodeskError(`上传超时（${timeoutMs}ms）：注入 fetch 吞了取消`, { status: 504 })
    if (error?.name === "AbortError") throw new TodeskError("上传被取消", { status: 499, code: "aborted" })
    throw error instanceof TodeskError ? error : new TodeskError(`上传失败：${String(error?.message || error)}`, { status: 502 })
  } finally {
    clearTimeout(timer)
    clearTimeout(hungTimer)
    signal?.removeEventListener?.("abort", onAbort)
  }
}

export async function ensureConversations({ token, target = 30, maxNew = 40, signal, onProgress }) {
  const list = await listTasks({ token, signal })
  const already = list.tasks.find((task) => task.id === "conversation_30")?.completed === true
  if (already) return { needed: false, done: 0, completed: true }

  // 用网关 sessions.list 看真实会话数（实测：30 个会话触发 conversation_30）
  // 这里简单做法：每个任务会话建一次，最多 maxNew 次
  let done = 0
  let stopReason = ""
  for (let index = 0; index < maxNew; index++) {
    if (signal?.aborted) break
    try {
      await runOpenClawChat({
        token,
        messages: [{ role: "user", content: "OK" }],
        timeoutMs: 40000,
        idleTimeoutMs: 30000,
        signal,
      })
      done += 1
      if (onProgress) onProgress(index + 1, maxNew)
      const current = await listTasks({ token, signal })
      if (current.tasks.find((task) => task.id === "conversation_30")?.completed) {
        return { needed: true, done, completed: true }
      }
    } catch (error) {
      // 余额不够就别再空转 39 次：既领不到积分，还会把限流打满
      const message = String(error?.message || error)
      // 限流最先判：429 的语义就是限流（哪怕文案里同时带「余额不足」字样），顶着刷只会把限流打满（第六轮）
      if (error?.status === 429 || isRateLimitMessage(message)) {
        stopReason = "上游限流，已停止刷对话"
        break
      }
      // 余额不够就别再空转 39 次：既领不到积分，还会把限流打满
      if (error?.status === 402 || isCreditShortage(message)) {
        stopReason = "余额不足，已停止刷对话"
        break
      }
      // 令牌失效也别空转：每轮都是一次必 401 的 WS 握手 + 对话
      if (isAuthFailure(error)) {
        stopReason = "登录态失效，已停止刷对话"
        break
      }
      // 单轮失败（网络抖动 / 上游限流）继续
    }
  }
  return { needed: true, done, completed: false, ...(stopReason ? { stopReason } : {}) }
}

/** 一键：签到 + 每日积分 + 所有可自动化的任务 */
export async function autoRunAll({
  token,
  signal,
  skipConversationGrind = false,
  skipSignIn = false,
  onProgress,
  // 定时签到/用量卡按钮路只跑少量对话（积分按输入+输出扣，40 轮全刷太贵也太久）；
  // CLI 手动跑默认 40 轮把 conversation_30 一次做完。
  maxConversationTurns = 40,
} = {}) {
  const report = { daily: null, signIn: null, uploads: null, conversation: null, claims: null, before: 0, after: 0 }

  const before = await listTasks({ token, signal })
  report.before = before.earned

  // 签到由 magpie 的 auth.checkin（设置里的每日自动签到开关）负责；
  // 这里默认跳过，只有 CLI 手动跑时才顺带领，避免两个入口重复。
  if (!skipSignIn) {
    report.daily = await claimDaily({ token, signal })
    report.signIn = await claimSignIn({ token, signal })
  } else {
    report.daily = { skipped: true }
    report.signIn = { skipped: true }
  }

  // 1) 上传图片（任务：upload_image）
  report.uploads = []
  try {
    const image = await uploadFile({ token, name: "auto-image.png", buffer: PNG_1PX, mime: "image/png", signal })
    report.uploads.push({ task: "upload_image", ok: true, key: image?.key || "" })
  } catch (error) {
    report.uploads.push({ task: "upload_image", ok: false, error: String(error?.message || error) })
  }

  // 2) 上传 PDF（任务：upload_pdf）
  try {
    const pdf = await uploadFile({ token, name: "auto-doc.pdf", buffer: PDF_MIN, mime: "application/pdf", signal })
    report.uploads.push({ task: "upload_pdf", ok: true, key: pdf?.key || "" })
  } catch (error) {
    report.uploads.push({ task: "upload_pdf", ok: false, error: String(error?.message || error) })
  }

  // 3) 累计对话（任务：conversation_30）—— 会消耗积分，默认可跳过
  if (!skipConversationGrind) {
    report.conversation = await ensureConversations({
      token,
      target: 30,
      maxNew: maxConversationTurns,
      signal,
      onProgress: (done, total) => onProgress?.(`对话 ${done}/${total}`),
    })
  } else {
    report.conversation = { skipped: true }
  }

  // 4) 领所有可直接 complete 的任务
  report.claims = await claimAllTasks({ token, signal })

  const after = await listTasks({ token, signal })
  report.after = after.earned
  // 任务总量：用量卡按钮 / CLI 的 「x/total」 显示靠它；以前从未赋值，totalText 恒空
  report.total = after.total
  report.remaining = after.total - after.earned
  report.remainingTasks = after.tasks.filter((task) => !task.completed && !task.transient)
  return report
}

/** 从客户端读令牌后运行（CLI 用） */
export async function autoRunFromClient(options = {}) {
  const found = readFromClientDisk()
  if (!found.token) {
    throw new TodeskError("没读到客户端登录态：先在 ToDesk AI 客户端里登录", { status: 401 })
  }
  return autoRunAll({ token: found.token, ...options })
}
