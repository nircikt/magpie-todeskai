// OpenClaw 网关对话客户端（ToDesk AI 实测协议 v3）。
//
// 实测证据（2026-12-06，用真实客户端 token 跑通完整对话）：
//   URL:  wss://ai.todeskai.com/api/openclaw?token=<客户端JWT>
//   connect: {minProtocol:3,maxProtocol:3,client:{id:"webchat-ui",mode:"webchat",...},auth:{token}}
//     ⚠ id/mode 是白名单常量；4.x 会 protocol mismatch，必须 3
//   sessions.create {key} → {sessionKey:"agent:1092776:<uuid>"}
//   chat.send {sessionKey, idempotencyKey, message:"..."} → {runId,status:"started"}
//     ⚠ 必须 idempotencyKey；external user 不能 sessions.messages.subscribe
//   事件: chat {state:"delta",deltaText / message.content} → {state:"final"}
//         agent {stream:"assistant",data:{text,delta}}（同一路文本，别重复累加）
//
// 这里把 OpenAI 兼容请求转成上述链路，把 chat 增量吐给调用方。

import { readFileSync } from "node:fs"

import { TodeskError } from "./errors.mjs"
import { isCreditShortage } from "./http.mjs"
import { upstreamIdOf } from "./models.mjs"

let frameSeq = 0
function nextId(prefix = "m") {
  frameSeq += 1
  return `${prefix}${frameSeq}`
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

export function composePrompt({ system, turns, maxHistory = 6 }) {
  const parts = []
  if (system) parts.push(system)
  if (turns.length <= 1) {
    if (turns.length) parts.push(turns[0].text)
    return parts.join("\n\n")
  }
  // ⚠ 只带最近 maxHistory 轮。两个原因：① ToDesk 按输入+输出扣积分，全量历史会让长会话越来越贵；
  //   ② 实测（2026-12-10）网关**不保留上下文**——复用同一 sessionKey 时模型仍回 «This is a fresh session»，
  //   所以历史必须自己带；但也没必要全带，截断是纯粹的成本控制。
  const recent = turns.slice(-(maxHistory + 1), -1)
  if (recent.length) {
    const history = recent
      .map((turn) => `${turn.role === "assistant" ? "助手" : "用户"}：${turn.text}`)
      .join("\n")
    parts.push(`以下是最近的对话记录：\n${history}`)
  }
  parts.push(`用户：${turns[turns.length - 1].text}`)
  return parts.join("\n\n")
}

export function sessionKeyFor(model = "", sessionId = "") {
  // sessionId 稳定时复用同一 gateway 会话（⚠ 只为省一次 sessions.create，网关并不保留上下文），
  // 没有 sessionId 才每次新建。
  if (sessionId) {
    const clean = String(sessionId).replace(/[^\w.-]+/g, "-").slice(0, 60)
    return `magpie-todeskai:${clean}`
  }
  const suffix = String(model || "default").replace(/[^\w.]+/g, "-").slice(0, 40)
  return `magpie-todeskai:${suffix}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`
}

// 会话键缓存：sessions.create 传进去的 key 会被网关**忽略**，网关自己发
// `agent:<uid>:<uuid>` 这种 key。以前每轮都拿自己的 key 去建会话 → 每轮都是新会话、
// 白白多一次 RPC，网关侧还会堆一堆孤儿会话。
// 实测（2026-12-10）：把上一轮返回的 sessionKey 直接喂给 chat.send 可以复用，
// 冷启动首字 2124ms → 复用 900ms。
// ⚠ 但网关**不保留对话历史**（复用会话时模型仍说 «This is a fresh session»），
//   所以 history 依然要自己发，别指望服务端记忆。
const SESSION_TTL_MS = 30 * 60_000
const sessionKeys = new Map()

export function rememberSessionKey(id, key) {
  const clean = String(id || "")
  if (!clean || !key) return ""
  sessionKeys.set(clean, { key: String(key), at: Date.now() })
  return String(key)
}

export function cachedSessionKey(id) {
  const clean = String(id || "")
  if (!clean) return ""
  const hit = sessionKeys.get(clean)
  if (!hit) return ""
  if (Date.now() - hit.at > SESSION_TTL_MS) {
    sessionKeys.delete(clean)
    return ""
  }
  return hit.key
}

export function resetSessionCache() {
  sessionKeys.clear()
}

/** 余额 / 积分不够：不是账号失效，也不是上游故障，别让上层当成 502 重试
 *  （实现放在 http.mjs，这里再导出一次只是给测试和旧调用点用，别再写第二份正则） */
export { isCreditShortage }

const PROTOCOL = 3
const CLIENT = Object.freeze({ id: "webchat-ui", version: "0.4.0", platform: "web", mode: "webchat" })
const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || "0.0.0"
  } catch {
    return "0.0.0"
  }
})()

/**
 * 从一条 chat 事件里抠出文本。
 * ⚠ 网关的 `message.content` 是**块数组**（`[{type:"thinking",thinking:"…"},{type:"text",text:"…"}]`），
 *   不是字符串；只判断 string 会让「没有 deltaText、只有最终块」的那种轮次返回空文本
 *   （实测 2026-12-10：kimi 系列有这种轮次，插件拿到的 text 是 ""）。
 * 返回 { text, thinking }，thinking 单独给 reasoning_content，不混进正文。
 */
export function textOfChatEvent(payload) {
  if (!payload || typeof payload !== "object") return { text: "", thinking: "" }
  const direct = typeof payload.deltaText === "string" ? payload.deltaText : ""
  const content = payload.message?.content
  if (typeof content === "string") return { text: direct || content, thinking: "" }
  if (!Array.isArray(content)) {
    const text = typeof payload.message?.text === "string" ? payload.message.text : ""
    return { text: direct || text, thinking: "" }
  }
  let text = ""
  let thinking = ""
  for (const block of content) {
    if (typeof block === "string") {
      text += block
      continue
    }
    const kind = String(block?.type || "")
    if (kind === "thinking" || kind === "reasoning") thinking += String(block?.thinking ?? block?.text ?? "")
    else if (typeof block?.text === "string") text += block.text
  }
  return { text: direct || text, thinking }
}

function abortError() {
  return new TodeskError("请求被取消", { status: 499, code: "aborted" })
}

/** 一次对话。返回 { text, sessionKey }。 */
export async function runOpenClawChat({
  token,
  messages,
  model,
  signal,
  timeoutMs = 180000,
  idleTimeoutMs = 90000,
  onDelta,
  onReasoning,
  wsUrl = "wss://ai.todeskai.com/api/openclaw",
  openSocket,
  sessionId = "",
  maxHistory = 6,
}) {
  // 暴露 id（tds- 前缀，避开 magpie 内置目录）→ 上游真实 id；旧客户端直发上游 id 也原样接受
  const upstreamModel = upstreamIdOf(model)
  const { system, turns } = flattenMessages(messages)
  if (!turns.length) {
    throw new TodeskError("请求里没有可发送的用户消息", { status: 400, code: "invalid_request_error" })
  }
  const prompt = composePrompt({ system, turns, maxHistory })

  const url = new URL(wsUrl)
  url.searchParams.set("token", token)

  const socket = openSocket ? openSocket(url.toString()) : new WebSocket(url.toString())

  return new Promise((resolve, reject) => {
    let settled = false
    let sessionKey = ""
    let chatText = ""
    let agentText = ""
    // 已经交给 reasoning_content 的思考文本：final 帧里再出现同一段就不再推一遍
    let reasoningSeen = ""
    let useChatStream = false
    let lastActivity = Date.now()
    let runStarted = false
    let connectStarted = false
    let connected = false

    const pending = new Map()
    const timers = []

    const cleanup = () => {
      settled = true
      for (const timer of timers) clearTimeout(timer)
      timers.length = 0
      for (const entry of pending.values()) {
        try {
          entry.reject(abortError())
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
      const wrapped = error instanceof TodeskError ? error : new TodeskError(String(error?.message || error), { status: 502, retryable: true })
      cleanup()
      reject(wrapped)
    }

    const succeed = () => {
      if (settled) return
      const text = (useChatStream ? chatText : agentText) || agentText || chatText
      cleanup()
      resolve({ text, sessionKey })
    }

    const onAbort = () => fail(abortError())
    if (signal) {
      if (signal.aborted) return onAbort()
      signal.addEventListener("abort", onAbort, { once: true })
    }

    const totalTimer = setTimeout(() => {
      fail(new TodeskError(`对话超时：${Math.round(timeoutMs / 1000)} 秒内没有结束（积分可能已经扣了）`, { status: 504 }))
    }, timeoutMs)
    timers.push(totalTimer)
    const idleWatch = setInterval(() => {
      if (Date.now() - lastActivity > idleTimeoutMs) {
        fail(new TodeskError(`上游 ${Math.round(idleTimeoutMs / 1000)} 秒没有新内容，已放弃`, { status: 504 }))
      }
    }, 5000)
    timers.push(idleWatch)

    const send = (method, params = {}) => {
      const id = nextId(method.replace(/\./g, "-"))
      socket.send(JSON.stringify({ type: "req", id, method, params }))
      return new Promise((resolveFrame, rejectFrame) => {
        pending.set(id, { resolve: resolveFrame, reject: rejectFrame, method })
      })
    }

    const emit = (delta) => {
      if (!delta) return
      lastActivity = Date.now()
      if (typeof onDelta === "function") onDelta(delta)
    }

    const handleChatEvent = (payload) => {
      if (!payload || typeof payload !== "object") return
      const keyOfEvent = payload.sessionKey
      if (sessionKey && keyOfEvent && keyOfEvent !== sessionKey) return
      lastActivity = Date.now()

      const state = String(payload.state || "")
      const { text: eventText, thinking } = textOfChatEvent(payload)
      const delta = eventText

      // 思考块单独走 reasoning_content：不混进正文，也不丢
      const pushReasoning = (text) => {
        if (!text) return
        if (reasoningSeen.includes(text)) return
        reasoningSeen += text
        if (typeof onReasoning === "function") onReasoning(text)
      }

      if (state === "delta" || (!state && delta)) {
        useChatStream = true
        chatText += delta
        emit(delta)
        pushReasoning(thinking)
        return
      }
      if (state === "final") {
        // 最后一条可能带完整文本；只要任一流已经出过字就不再重复
        if (!chatText && !agentText && delta) {
          chatText = delta
          emit(delta)
        }
        pushReasoning(thinking)
        runStarted = false
        succeed()
        return
      }
      if (state === "error" || state === "aborted") {
        fail(new TodeskError(payload.errorMessage || payload.error || (state === "aborted" ? "上游中止了这一轮" : "上游返回错误"), { status: 502 }))
      }
    }

    const handleAgentEvent = (payload) => {
      if (!payload || typeof payload !== "object") return
      const data = payload.data || payload
      const stream = String(data.stream || payload.stream || "")
      if (stream && stream !== "assistant") return
      const keyOfEvent = payload.sessionKey || data.sessionKey
      if (sessionKey && keyOfEvent && keyOfEvent !== sessionKey) return
      lastActivity = Date.now()
      const delta = typeof data.delta === "string" ? data.delta : ""
      if (!delta) return
      if (chatText) return // chat 流已经在出字，agent 流只兜底
      agentText += delta
      if (typeof onReasoning === "function" && /think/i.test(String(data.kind || ""))) onReasoning(delta)
      else emit(delta)
    }

    const startTurn = async () => {
      // 命中缓存就跳过 sessions.create（省一次 RPC + 不再堆孤儿会话）
      const cached = cachedSessionKey(sessionId)
      if (cached) {
        sessionKey = cached
      } else {
        const created = await send("sessions.create", { key: sessionKeyFor(upstreamModel, sessionId) })
        sessionKey = created?.sessionKey || created?.key || ""
        rememberSessionKey(sessionId, sessionKey)
      }

      const ack = await send("chat.send", {
        sessionKey,
        idempotencyKey: crypto.randomUUID(),
        message: prompt,
        ...(upstreamModel ? { model: upstreamModel } : {}),
      })
      runStarted = true
      lastActivity = Date.now()
      if (ack?.runStarted === false && ack?.runError) {
        throw new TodeskError(String(ack.runError), {
          status: isCreditShortage(ack.runError) ? 402 : 502,
          code: isCreditShortage(ack.runError) ? "insufficient_quota" : "upstream_error",
        })
      }
    }

    const handshake = async () => {
      if (connectStarted) return
      connectStarted = true
      try {
        await send("connect", {
          minProtocol: PROTOCOL,
          maxProtocol: PROTOCOL,
          client: { ...CLIENT },
          role: "operator",
          scopes: ["operator.read", "operator.write"],
          auth: { token },
          locale: "zh-CN",
          userAgent: `magpie-todeskai/${PLUGIN_VERSION} node/${process.versions.node}`,
        })
        connected = true
        await startTurn()
      } catch (error) {
        fail(error)
      }
    }

    if (typeof socket.addEventListener === "function") {
      socket.addEventListener("message", (event) => {
        let frame
        try {
          frame = JSON.parse(String(event?.data ?? ""))
        } catch {
          return
        }
        if (!frame || typeof frame !== "object") return

        if (frame.type === "event") {
          const eventName = String(frame.event || "")
          if (eventName === "connect.challenge") return handshake()
          if (eventName === "chat") return handleChatEvent(frame.payload)
          if (eventName === "agent") return handleAgentEvent(frame.payload)
          if (eventName === "session.drain" || eventName === "socket.drain") {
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
            const text = error.message || `网关拒绝了 ${entry.method}`
            // 余额不足不是账号失效、也不是上游故障：给 402，让上层显示「去签到/做任务」
            entry.reject(
              new TodeskError(text, {
                status: isCreditShortage(text) ? 402 : 502,
                code: String(error.code || (isCreditShortage(text) ? "insufficient_quota" : "upstream_error")),
              }),
            )
            return
          }
          entry.resolve(frame.payload ?? {})
        }
      })
      socket.addEventListener("error", (event) => {
        fail(new TodeskError(`网关连接出错：${event?.message || event?.error?.message || "WebSocket error"}`, { status: 502, retryable: true }))
      })
      socket.addEventListener("close", (event) => {
        if (settled) return
        if (runStarted && (chatText || agentText)) return succeed()
        fail(new TodeskError(`网关主动断开（code=${event?.code ?? "?"}${event?.reason ? `, ${event.reason}` : ""}）`, { status: 502, retryable: true }))
      })
      socket.addEventListener("open", () => {
        lastActivity = Date.now()
        // 少数网关不发 challenge，兜底
        timers.push(setTimeout(() => handshake(), 1200))
      })
    } else {
      socket.onmessage = (event) => {
        let frame
        try {
          frame = JSON.parse(String(event?.data ?? ""))
        } catch {
          return
        }
        if (frame?.type === "event" && frame.event === "connect.challenge") return handshake()
        if (frame?.type === "event" && frame.event === "chat") return handleChatEvent(frame.payload)
        if (frame?.type === "event" && frame.event === "agent") return handleAgentEvent(frame.payload)
        if (frame?.type === "res") {
          const entry = pending.get(frame.id)
          if (!entry) return
          pending.delete(frame.id)
          frame.ok === false || frame.error
            ? entry.reject(new TodeskError(frame.error?.message || `网关拒绝了 ${entry.method}`, { status: 502 }))
            : entry.resolve(frame.payload ?? {})
        }
      }
      socket.onerror = () => fail(new TodeskError("网关连接出错", { status: 502, retryable: true }))
      socket.onclose = () => {
        if (settled) return
        if (runStarted && (chatText || agentText)) return succeed()
        fail(new TodeskError("网关主动断开", { status: 502, retryable: true }))
      }
      socket.onopen = () => {
        lastActivity = Date.now()
        timers.push(setTimeout(() => handshake(), 1200))
      }
    }
  })
}

