// OpenClaw 网关对话客户端。
//
// 事实来源（docs/protocol.md 有完整证据链）：
//   - web 端用 `wss://<host>/api/openclaw` + token 连一个 OpenClaw Gateway；
//   - 帧形状 {type:"req",id,method,params} / {type:"res",id,ok,payload} / {type:"event",event,payload}；
//   - 对话事件族 `chat`：state=delta 时增量为 `deltaText`，终态是 final / aborted / error；
//   - 另有 `agent` 事件，assistant 文本走 data.delta（与 chat 二选一，不能叠加）。
//
// 这里只做「一层对话」：建会话 → 订阅 → 发一条用户消息 → 把增量吐给调用方。

import { TodeskError } from "./errors.mjs"

const CLIENT = { id: "magpie-todeskai", version: "0.1.0", platform: "node", mode: "operator" }
const PROTOCOL = { min: 4, max: 4 }

let frameSeq = 0
function nextId(prefix = "m") {
  frameSeq += 1
  return `${prefix}${frameSeq}`
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function flattenMessages(messages) {
  const systemParts = []
  const turns = []
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = message?.role
    const text = textOf(message)
    if (!text) continue
    if (role === "system" || role === "developer") {
      systemParts.push(text)
      continue
    }
    turns.push({ role: role === "assistant" ? "assistant" : "user", text })
  }
  return { system: systemParts.join("\n\n"), turns }
}

export function textOf(message) {
  const content = message?.content
  if (typeof content === "string") return content.trim()
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part?.type === "text" && typeof part.text === "string") return part.text
        return ""
      })
      .filter(Boolean)
      .join("\n")
      .trim()
  }
  if (typeof message?.text === "string") return message.text.trim()
  return ""
}

// 把多轮转成一次 chat.send：网关侧是 agent 会话，历史只能整段塞给提示词。
export function composePrompt({ system, turns }) {
  const parts = []
  if (system) parts.push(system)
  if (turns.length <= 1) {
    if (turns.length) parts.push(turns[0].text)
    return parts.join("\n\n")
  }
  const history = turns
    .slice(0, -1)
    .map((turn) => `${turn.role === "assistant" ? "助手" : "用户"}：${turn.text}`)
    .join("\n")
  parts.push(`以下是此前的对话记录，请据此继续：\n${history}`)
  parts.push(`用户：${turns[turns.length - 1].text}`)
  return parts.join("\n\n")
}

export function sessionKeyFor(model) {
  const suffix = String(model || "default").replace(/[^\w.]+/g, "-").slice(0, 40)
  // 同一毫秒内也要唯一：时间戳 + 随机尾巴
  const stamp = Date.now().toString(36)
  const noise = Math.random().toString(36).slice(2, 6).padEnd(4, "0")
  return `magpie-todeskai:${suffix}:${stamp}${noise}`
}

export function createSocket() {
  if (typeof WebSocket !== "function") {
    throw new TodeskError("当前 Node 没有内置 WebSocket（需要 Node 22+）", { status: 500, code: "unsupported_runtime" })
  }
  return (url) => new WebSocket(url)
}

// 一次对话。返回 { text, reasoning }。
export async function runOpenClawChat({
  token,
  messages,
  model,
  signal,
  timeoutMs = 180000,
  idleTimeoutMs = 90000,
  onDelta,
  onReasoning,
  openSocket = createSocket(),
  wsUrl,
}) {
  const { system, turns } = flattenMessages(messages)
  if (!turns.length) throw new TodeskError("请求里没有可发送的用户消息", { status: 400, code: "invalid_request_error" })
  const prompt = composePrompt({ system, turns })
  const key = sessionKeyFor(model)

  const url = new URL(wsUrl || "wss://ai.todeskai.com/api/openclaw")
  url.searchParams.set("token", token)

  const socket = openSocket(url.toString())

  return new Promise((resolve, reject) => {
    let settled = false
    let sessionKey = key
    let chatText = ""
    let agentText = ""
    let usedAgentStream = false
    let lastActivity = Date.now()
    let runStarted = false
    let subscriptionAcked = false
    let connectStarted = false

    const pending = new Map()
    const timers = []

    const cleanup = () => {
      settled = true
      for (const timer of timers) clearTimeout(timer)
      timers.length = 0
      for (const { reject: rejectPending } of pending.values()) {
        try {
          rejectPending(new TodeskError("对话连接已关闭", { status: 499, code: "aborted" }))
        } catch {
          // ignore
        }
      }
      pending.clear()
      try {
        socket.close()
      } catch {
        // ignore
      }
      signal?.removeEventListener?.("abort", onAbort)
    }

    const fail = (error) => {
      if (settled) return
      const wrapped =
        error instanceof TodeskError
          ? error
          : new TodeskError(String(error?.message || error), { status: 502, retryable: true })
      cleanup()
      reject(wrapped)
    }

    const succeed = () => {
      if (settled) return
      const text = (usedAgentStream ? agentText : chatText) || agentText || chatText
      cleanup()
      resolve({ text, sessionKey })
    }

    const onAbort = () => fail(new TodeskError("请求被取消", { status: 499, code: "aborted" }))
    if (signal) {
      if (signal.aborted) return onAbort()
      signal.addEventListener("abort", onAbort, { once: true })
    }

    const totalTimer = setTimeout(
      () => fail(new TodeskError(`对话超时：${Math.round(timeoutMs / 1000)} 秒内没有结束（积分可能已经扣了）`, { status: 504 })),
      timeoutMs,
    )
    timers.push(totalTimer)
    const idleWatch = setInterval(() => {
      if (Date.now() - lastActivity > idleTimeoutMs) {
        fail(new TodeskError(`上游 ${Math.round(idleTimeoutMs / 1000)} 秒没有新内容，已放弃`, { status: 504 }))
      }
    }, 5000)
    timers.push(idleWatch)

    const send = (method, params, { optional = false } = {}) => {
      const id = nextId(method.replace(/\./g, "-"))
      const frame = { type: "req", id, method, params }
      socket.send(JSON.stringify(frame))
      return new Promise((resolveFrame, rejectFrame) => {
        pending.set(id, { resolve: resolveFrame, reject: rejectFrame, method, optional })
      })
    }

    const emit = (delta) => {
      if (!delta) return
      lastActivity = Date.now()
      if (typeof onDelta === "function") onDelta(delta)
    }

    const handleChatEvent = (payload) => {
      if (!payload || typeof payload !== "object") return
      const payloadKey = payload.sessionKey || payload.key
      if (payloadKey && sessionKey && payloadKey !== sessionKey) return
      lastActivity = Date.now()

      const state = String(payload.state || payload.status || "")
      const delta = typeof payload.deltaText === "string" ? payload.deltaText : typeof payload.delta === "string" ? payload.delta : ""

      if (state === "delta" || (!state && delta)) {
        usedAgentStream = false
        chatText += delta
        emit(delta)
        return
      }
      if (state === "final") {
        const finalText =
          typeof payload.text === "string"
            ? payload.text
            : typeof payload.message?.text === "string"
              ? payload.message.text
              : typeof payload.message?.content === "string"
                ? payload.message.content
                : ""
        if (!chatText && finalText) {
          chatText = finalText
          emit(finalText)
        }
        runStarted = false
        succeed()
        return
      }
      if (state === "error" || state === "aborted") {
        fail(
          new TodeskError(
            payload.errorMessage || payload.error || (state === "aborted" ? "上游中止了这一轮" : "上游返回错误"),
            { status: 502 },
          ),
        )
      }
    }

    const handleAgentEvent = (payload) => {
      if (!payload || typeof payload !== "object") return
      const data = payload.data || payload
      const stream = String(data.stream || payload.stream || "")
      if (stream && stream !== "assistant") return
      const keyOfEvent = payload.sessionKey || data.sessionKey
      if (keyOfEvent && sessionKey && keyOfEvent !== sessionKey) return
      lastActivity = Date.now()
      const delta = typeof data.delta === "string" ? data.delta : ""
      if (!delta) return
      // chat 流已经在出字时，agent 流只做兜底，避免重复
      if (chatText) return
      usedAgentStream = true
      agentText += delta
      if (typeof onReasoning === "function" && data.kind === "thinking") onReasoning(delta)
      else emit(delta)
    }

    const routeFrame = (raw) => {
      let frame
      try {
        frame = JSON.parse(String(raw))
      } catch {
        return
      }
      if (!frame || typeof frame !== "object") return

      if (frame.type === "event") {
        const event = String(frame.event || "")
        if (event === "connect.challenge") {
          sendConnect().catch(() => {})
          return
        }
        if (event === "chat") return handleChatEvent(frame.payload)
        if (event === "agent") return handleAgentEvent(frame.payload)
        if (event === "session.drain" || event === "socket.drain") {
          if (runStarted) fail(new TodeskError("会话被重置或删除，本轮已中断", { status: 502 }))
        }
        return
      }

      if (frame.type === "res") {
        const entry = pending.get(frame.id)
        if (!entry) return
        pending.delete(frame.id)
        if (frame.ok === false || frame.error) {
          const error = frame.error || {}
          entry.reject(
            new TodeskError(error.message || `网关拒绝了 ${entry.method}`, {
              status: 502,
              code: String(error.code || "upstream_error"),
            }),
          )
          return
        }
        entry.resolve(frame.payload ?? {})
      }
    }

    const sendConnect = async () => {
      if (connectStarted) return
      connectStarted = true
      try {
        await send("connect", {
          minProtocol: PROTOCOL.min,
          maxProtocol: PROTOCOL.max,
          client: { ...CLIENT },
          role: "operator",
          scopes: ["operator.read", "operator.write"],
          auth: { token },
          locale: "zh-CN",
          userAgent: `magpie-todeskai/0.1.0 node/${process.versions.node}`,
        })
        await startTurn()
      } catch (error) {
        fail(error)
      }
    }

    const startTurn = async () => {
      try {
        const created = await send("sessions.create", {
          key: sessionKey,
          ...(model ? { model } : {}),
          ...(system ? { systemPrompt: system } : {}),
        })
        sessionKey = created?.sessionKey || created?.key || sessionKey
      } catch (error) {
        if (error?.code !== "INVALID_REQUEST") throw error
        // 建会话被拒（参数不合这个网关的口味）就退到默认主会话
        sessionKey = "main"
      }

      try {
        await send("sessions.messages.subscribe", { key: sessionKey })
      } catch {
        // 订阅失败仍可能收到 chat 事件；不阻断
      }
      subscriptionAcked = true

      const variants = [
        { key: sessionKey, message: { role: "user", text: prompt }, ...(model ? { model } : {}) },
        { sessionKey, message: { role: "user", text: prompt }, ...(model ? { model } : {}) },
        { sessionKey, text: prompt, ...(model ? { model } : {}) },
        { key: sessionKey, text: prompt, ...(model ? { model } : {}) },
      ]

      let lastError = null
      for (const params of variants) {
        try {
          const ack = await send("chat.send", params)
          runStarted = true
          lastActivity = Date.now()
          if (ack?.runStarted === false && ack?.runError) {
            throw new TodeskError(String(ack.runError), { status: 502 })
          }
          return
        } catch (error) {
          lastError = error
          if (error?.code !== "INVALID_REQUEST") throw error
        }
      }
      throw lastError || new TodeskError("网关不接受任何 chat.send 参数形状", { status: 502 })
    }

    if (typeof socket.addEventListener === "function") {
      socket.addEventListener("message", (event) => routeFrame(event?.data ?? event))
      socket.addEventListener("error", (event) => {
        fail(new TodeskError(`网关连接出错：${event?.message || event?.error?.message || "WebSocket error"}`, { status: 502, retryable: true }))
      })
      socket.addEventListener("close", (event) => {
        if (settled) return
        const reason = event?.reason || ""
        if (runStarted && (chatText || agentText)) return succeed()
        fail(new TodeskError(`网关主动断开（code=${event?.code ?? "?"}${reason ? `, ${reason}` : ""}）`, { status: 502, retryable: true }))
      })
      socket.addEventListener("open", () => {
        lastActivity = Date.now()
        // 部分网关不发 challenge，直接连；1.2 秒没 challenge 也主动发 connect。
        timers.push(setTimeout(() => sendConnect().catch(() => {}), 1200))
      })
    } else {
      socket.onmessage = (event) => routeFrame(event?.data ?? event)
      socket.onerror = () => fail(new TodeskError("网关连接出错", { status: 502, retryable: true }))
      socket.onclose = (event) => {
        if (settled) return
        if (runStarted && (chatText || agentText)) return succeed()
        fail(new TodeskError(`网关主动断开（code=${event?.code ?? "?"}）`, { status: 502, retryable: true }))
      }
      socket.onopen = () => {
        lastActivity = Date.now()
        timers.push(setTimeout(() => sendConnect().catch(() => {}), 1200))
      }
    }

    // 订阅确认后仍无事件时，超时由上面的 idleWatch 负责
  })
}

export { sleep }
