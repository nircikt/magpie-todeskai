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
import { createHash } from "node:crypto"

import { TodeskError, isAuthMessage, isModelLevelMessage, isRateLimitMessage, withCreditHint } from "./errors.mjs"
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
        // ⚠ 与 messages.mjs 的 TEXT_TYPES 对齐：input_text/output_text 也是纯文本块，
        //   入口放行它们到这里却被丢掉 → 整条消息静默变空、甚至误报 400（第七轮 L-3）
        const kind = String(part?.type || "")
        if ((kind === "text" || kind === "input_text" || kind === "output_text") && typeof part.text === "string") return part.text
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
  const last = turns[turns.length - 1]
  // 末条也可能是 assistant（客户端 prefill / 续写）：按真实角色标，别一律写「用户：」
  parts.push(`${last.role === "assistant" ? "助手" : "用户"}：${last.text}`)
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

// ⚠ 缓存键必须带账号指纹：多账号共用同一个 body.user/conversation_id 时，
//   不带指纹会让账号 B 拿着账号 A 的 agent:<uidA>:… 会话键发 chat.send（串会话/被拒）。
function cacheKeyOf(id, token) {
  const clean = String(id || "")
  if (!clean) return ""
  const fingerprint = createHash("sha256").update(String(token || "")).digest("hex").slice(0, 12)
  return `${fingerprint}:${clean}`
}

export function rememberSessionKey(id, key, token = "") {
  const clean = cacheKeyOf(id, token)
  if (!clean || !key) return ""
  // 无界 Map 会随会话数一直涨：留最近 200 条足够复用，旧的淘汰
  if (sessionKeys.size >= 200) {
    const oldest = sessionKeys.keys().next().value
    sessionKeys.delete(oldest)
  }
  sessionKeys.set(clean, { key: String(key), at: Date.now() })
  return String(key)
}

export function cachedSessionKey(id, token = "") {
  const clean = cacheKeyOf(id, token)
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
    // ⚠ 只收文本块（第七轮 B4）：tool_result/image 等块的 .text 是工具输出/图注，
    //   混进正文会把服务端 agent 的工具产物当模型回答吐给用户
    else if ((kind === "text" || kind === "" || kind === "input_text" || kind === "output_text") && typeof block?.text === "string") text += block.text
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
    // 已经推给客户端的正文 / 思考：按「累计前缀」去重，不用子串匹配
    // （includes 会把思考流里合法重复的短语吞掉；单向守卫会让 agent→chat 同段推两遍）
    let emitted = ""
    let reasoningEmitted = ""
    let thinkingTotal = ""
    let useChatStream = false
    let runId = ""
    // 网关真扣费事件（balance.change {amount:-1}）：token 数上游不给，但积分增量是真的，别丢
    let creditDelta = 0
    // chat.send→ack 的 RTT 窗口里 runId 还没登记：先缓冲事件，ack 后按归属放行，
    // 否则别轮 final 会在窗口内把本轮 resolve 成别轮答案。
    const preAck = []
    // 只缓冲「chat.send 已发出」之后的事件：send 之前到达的复用会话残留帧（上一轮迟到的
    // final/delta，可能不带 runId）不属于本轮，缓冲回放会让残留 final 抢答本轮（第六轮探针实证）。
    let chatSendIssued = false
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

    const succeed = (truncated = false) => {
      if (settled) return
      const text = (useChatStream ? chatText : agentText) || agentText || chatText
      cleanup()
      resolve({ text, sessionKey, truncated, creditDelta })
    }

    const onAbort = () => fail(abortError())
    if (signal) {
      if (signal.aborted) return onAbort()
      signal.addEventListener("abort", onAbort, { once: true })
    }

    // 出过字之后的超时/静默：半截回答如实标 truncated 交回（与 close 路一致），
    // 非流式客户端也能拿到半截；一个字都没出过才算 504 失败。
    const timeoutOutcome = (message) => {
      if (emitted) succeed(true)
      else fail(new TodeskError(message, { status: 504 }))
    }
    const totalTimer = setTimeout(() => {
      timeoutOutcome(`对话超时：${Math.round(timeoutMs / 1000)} 秒内没有结束（积分可能已经扣了）`)
    }, timeoutMs)
    timers.push(totalTimer)
    const idleWatch = setInterval(() => {
      if (Date.now() - lastActivity > idleTimeoutMs) {
        timeoutOutcome(`上游 ${Math.round(idleTimeoutMs / 1000)} 秒没有新内容，已放弃`)
      }
    }, 5000)
    timers.push(idleWatch)

    const send = (method, params = {}) => {
      const id = nextId(method.replace(/\./g, "-"))
      return new Promise((resolveFrame, rejectFrame) => {
        // 先登记再发：send 抛错（socket 已关）时也要 reject，不能让 await 挂到超时
        pending.set(id, { resolve: resolveFrame, reject: rejectFrame, method })
        try {
          socket.send(JSON.stringify({ type: "req", id, method, params }))
        } catch (error) {
          pending.delete(id)
          rejectFrame(error)
        }
      })
    }

    // 正文按「累计全文」推：只发比已推部分多出来的尾巴（前缀对齐），
    // 两条流（chat / agent）同段文字不会推两遍，一条断了另一条还能补尾。
    const pushText = (full) => {
      if (!full) return
      lastActivity = Date.now()
      if (full === emitted) return
      if (full.startsWith(emitted)) {
        const piece = full.slice(emitted.length)
        emitted = full
        if (piece && typeof onDelta === "function") onDelta(piece)
        return
      }
      // 另一条流已经推得更远（agent 先于 chat 到达）：这段是已推内容的前缀，丢掉不重推。
      // 以前这里走「分叉整段补发」，会把 emitted 缩短并重复推字。
      if (emitted.startsWith(full)) return
      // 真分叉（罕见）：以新流全文为准，整段补发，宁可重复不可丢
      emitted = full
      if (typeof onDelta === "function") onDelta(full)
    }

    // 思考同理：累计前缀去重；final 帧带全文时不会重推
    const pushReasoning = (full) => {
      if (!full || full === reasoningEmitted) return
      if (full.startsWith(reasoningEmitted)) {
        const piece = full.slice(reasoningEmitted.length)
        reasoningEmitted = full
        if (piece && typeof onReasoning === "function") onReasoning(piece)
        return
      }
      if (reasoningEmitted.startsWith(full)) return
      reasoningEmitted = full
      if (typeof onReasoning === "function") onReasoning(full)
    }

    const statusOfGatewayError = (text) =>
      isCreditShortage(text) ? 402 : isAuthMessage(text) ? 401 : isModelLevelMessage(text) ? 403 : isRateLimitMessage(text) ? 429 : 502
    // WS 路 429 也要带积分命中词（与 HTTP 路同一份 helper，第六轮 P2-4）
    const messageOfGatewayError = (text) => (statusOfGatewayError(text) === 429 ? withCreditHint(text) : text)
    const codeOfGatewayError = (text, fallback) =>
      isCreditShortage(text)
        ? "insufficient_quota"
        : isAuthMessage(text)
          ? "SESSION_EXPIRED"
          : isModelLevelMessage(text)
            ? "model_not_allowed"
            : isRateLimitMessage(text)
              ? "rate_limit_error"
              : fallback

    const handleChatEvent = (payload) => {
      if (!payload || typeof payload !== "object") return
      if (!runStarted) {
        if (chatSendIssued) preAck.push(["chat", payload])
        return
      }
      const keyOfEvent = payload.sessionKey
      if (sessionKey && keyOfEvent && keyOfEvent !== sessionKey) return
      // 同会话并发轮次：只认本轮 runId 的事件，别把别轮的字串进来
      const eventRunId = String(payload.runId || "")
      if (runId && eventRunId && eventRunId !== runId) return

      const state = String(payload.state || "")
      const { text: eventText, thinking } = textOfChatEvent(payload)
      const delta = eventText
      // 空帧不续看门狗：只有真内容/真状态才算活动
      if (state || delta || thinking) lastActivity = Date.now()

      if (state === "delta" || (!state && delta)) {
        useChatStream = true
        chatText += delta
        pushText(chatText)
        if (thinking) {
          thinkingTotal += thinking
          pushReasoning(thinkingTotal)
        }
        return
      }
      if (state === "final") {
        // 最后一条可能带完整文本；pushText 只补已推前缀之外的尾巴
        if (delta) {
          if (useChatStream) {
            chatText = delta
            pushText(chatText)
          } else {
            agentText = delta.startsWith(agentText) ? delta : agentText || delta
            pushText(agentText)
          }
        }
        if (thinking) {
          if (thinking.length > thinkingTotal.length && thinking.startsWith(thinkingTotal)) thinkingTotal = thinking
          pushReasoning(thinkingTotal || thinking)
        }
        runStarted = false
        succeed(false)
        return
      }
      if (state === "error" || state === "aborted") {
        const text = payload.errorMessage || payload.error || (state === "aborted" ? "上游中止了这一轮" : "上游返回错误")
        fail(new TodeskError(messageOfGatewayError(text), { status: statusOfGatewayError(text), code: codeOfGatewayError(text, "upstream_error") }))
      }
    }

    const handleAgentEvent = (payload) => {
      if (!payload || typeof payload !== "object") return
      if (!runStarted) {
        if (chatSendIssued) preAck.push(["agent", payload])
        return
      }
      const data = payload.data || payload
      const stream = String(data.stream || payload.stream || "")
      if (stream && stream !== "assistant") return
      const keyOfEvent = payload.sessionKey || data.sessionKey
      if (sessionKey && keyOfEvent && keyOfEvent !== sessionKey) return
      const eventRunId = String(payload.runId || data.runId || "")
      if (runId && eventRunId && eventRunId !== runId) return
      const delta = typeof data.delta === "string" ? data.delta : ""
      if (!delta) return
      lastActivity = Date.now()
      if (/think/i.test(String(data.kind || ""))) {
        thinkingTotal += delta
        pushReasoning(thinkingTotal)
        return
      }
      agentText += delta
      pushText(agentText)
    }

    const startTurn = async () => {
      // 命中缓存就跳过 sessions.create（省一次 RPC + 不再堆孤儿会话）；键带账号指纹
      const cached = cachedSessionKey(sessionId, token)
      if (cached) {
        sessionKey = cached
      } else {
        const created = await send("sessions.create", { key: sessionKeyFor(upstreamModel, sessionId) })
        sessionKey = created?.sessionKey || created?.key || ""
        rememberSessionKey(sessionId, sessionKey, token)
      }

      chatSendIssued = true
      let ack
      try {
        ack = await send("chat.send", {
          sessionKey,
          idempotencyKey: crypto.randomUUID(),
          message: prompt,
          ...(upstreamModel ? { model: upstreamModel } : {}),
        })
      } catch (error) {
        // 缓存会话被网关判死（重启/过期/drain）时清缓存：不清的话同 sessionId
        // 会拿着死键持续 502 直到 30min TTL（第七轮 B1 探针：换代后 turn2/3/4 全挂）
        sessionKeys.delete(cacheKeyOf(sessionId, token))
        throw error
      }
      runStarted = true
      runId = String(ack?.runId || "")
      lastActivity = Date.now()
      if (ack?.runStarted === false && ack?.runError) {
        const text = String(ack.runError)
        throw new TodeskError(messageOfGatewayError(text), {
          status: statusOfGatewayError(text),
          code: codeOfGatewayError(text, "upstream_error"),
        })
      }
      // ack 窗口里缓冲的事件按 runId 归属回放（第六轮 P1-4）：
      //   带别轮 runId 的帧一律丢；ack 没给 runId 时无法归属，整段丢弃靠 ack 之后的 live 事件。
      //   无 runId 的 delta/agent 帧放行（正文累积，final 全文会兜底纠正）；
      //   无 runId 的 **final** 丢弃：复用 sessionKey 的上一轮残留 final 会抢答本轮
      //   （实测网关 final 帧带 runId，见 docs/AUDIT.md；丢残留比抢答安全。
      for (const [kind, payload] of preAck.splice(0)) {
        if (!runId) continue
        const eventRunId = String(payload?.runId || "")
        if (eventRunId && eventRunId !== runId) continue
        if (!eventRunId && kind === "chat" && String(payload?.state || "") === "final") continue
        if (kind === "chat") handleChatEvent(payload)
        else handleAgentEvent(payload)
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

    // 帧处理只写一份：addEventListener 与 onmessage 两条装配路共用，
    // 以前 onmessage 那条漏了 402 余额映射和 session.drain，同一网关错误在两种 socket 上形状不同。
    const handleFrame = (frame) => {
      if (!frame || typeof frame !== "object") return

      if (frame.type === "event") {
        const eventName = String(frame.event || "")
        if (eventName === "connect.challenge") return handshake()
        if (eventName === "chat") return handleChatEvent(frame.payload)
        if (eventName === "agent") return handleAgentEvent(frame.payload)
        if (eventName === "balance.change") {
          const amount = Number(frame.payload?.amount ?? frame.payload?.delta ?? NaN)
          if (Number.isFinite(amount)) creditDelta += amount
          return
        }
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
          // 余额不足 → 402（去签到/做任务）；真鉴权失败 → 401（宿主续期/标账号）；其余 502
          entry.reject(
            new TodeskError(messageOfGatewayError(text), {
              status: statusOfGatewayError(text),
              code: String(error.code || codeOfGatewayError(text, "upstream_error")),
            }),
          )
          return
        }
        entry.resolve(frame.payload ?? {})
      }
    }
    const parseAndHandle = (data) => {
      let frame
      try {
        frame = JSON.parse(String(data ?? ""))
      } catch {
        return
      }
      handleFrame(frame)
    }
    const onClose = (event) => {
      if (settled) return
      // 出过字但没收到 final：是截断的半截回答，标 truncated 让上层 finish_reason=length，
      // 不能伪装成 stop 的完整回答
      if (runStarted && (chatText || agentText)) return succeed(true)
      fail(new TodeskError(`网关主动断开（code=${event?.code ?? "?"}${event?.reason ? `, ${event.reason}` : ""}）`, { status: 502, retryable: true }))
    }
    const onError = (event) => {
      fail(new TodeskError(`网关连接出错：${event?.message || event?.error?.message || "WebSocket error"}`, { status: 502, retryable: true }))
    }
    const onOpen = () => {
      lastActivity = Date.now()
      // 少数网关不发 challenge，兜底
      timers.push(setTimeout(() => handshake(), 1200))
    }

    if (typeof socket.addEventListener === "function") {
      socket.addEventListener("message", (event) => parseAndHandle(event?.data))
      socket.addEventListener("error", onError)
      socket.addEventListener("close", onClose)
      socket.addEventListener("open", onOpen)
    } else {
      socket.onmessage = (event) => parseAndHandle(event?.data)
      socket.onerror = onError
      socket.onclose = onClose
      socket.onopen = onOpen
    }
  })
}

