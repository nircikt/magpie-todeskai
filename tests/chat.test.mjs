import assert from "node:assert/strict"
import test from "node:test"

import { composePrompt, flattenMessages, runOpenClawChat, sessionKeyFor, textOf } from "../src/chat.mjs"

// 一个不连网的假网关：记录收到的帧，按方法回帧，并按脚本推事件。
class FakeSocket {
  constructor() {
    this.listeners = new Map()
    this.frames = []
    this.closed = false
    this.replies = new Map()
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(handler)
  }

  emit(type, event) {
    for (const handler of this.listeners.get(type) || []) handler(event)
  }

  deliver(message) {
    this.emit("message", { data: JSON.stringify(message) })
  }

  send(text) {
    const frame = JSON.parse(text)
    this.frames.push(frame)
    const reply = this.replies.get(frame.method)
    if (reply) {
      queueMicrotask(() => reply(frame, this))
    }
  }

  close() {
    this.closed = true
  }

  methods() {
    return this.frames.map((frame) => frame.method)
  }
}

function makeGateway({ onChatSend, chatEvents = [], sendRejectMethods = [] } = {}) {
  const socket = new FakeSocket()
  socket.replies.set("connect", (frame, self) => {
    self.deliver({
      type: "res",
      id: frame.id,
      ok: true,
      payload: { type: "hello-ok", protocol: 4, server: { version: "fake" } },
    })
  })
  socket.replies.set("sessions.create", (frame, self) => {
    self.deliver({ type: "res", id: frame.id, ok: true, payload: { sessionKey: frame.params.key } })
  })
  socket.replies.set("sessions.messages.subscribe", (frame, self) => {
    self.deliver({ type: "res", id: frame.id, ok: true, payload: { subscribed: true } })
  })
  socket.replies.set("chat.send", (frame, self) => {
    if (sendRejectMethods.includes("chat.send") && !("text" in frame.params)) {
      self.deliver({
        type: "res",
        id: frame.id,
        ok: false,
        error: { code: "INVALID_REQUEST", message: "参数形状不对" },
      })
      return
    }
    self.deliver({ type: "res", id: frame.id, ok: true, payload: { runId: "run-1", status: "ok" } })
    queueMicrotask(() => {
      for (const event of chatEvents) self.deliver({ type: "event", event: "chat", payload: event })
    })
    if (onChatSend) onChatSend(frame, self)
  })
  return socket
}

const openWith = (socket) => (url) => {
  assert.match(url, /^wss:\/\/ai\.todeskai\.com\/api\/openclaw\?token=/)
  queueMicrotask(() => {
    socket.emit("open", {})
    socket.deliver({ type: "event", event: "connect.challenge", payload: { nonce: "n", ts: 1 } })
  })
  return socket
}

test("文本抽取支持字符串与分段内容", () => {
  assert.equal(textOf({ content: "  你好 " }), "你好")
  assert.equal(
    textOf({ content: [{ type: "text", text: "第一段" }, { type: "image_url", image_url: { url: "x" } }, { type: "text", text: "第二段" }] }),
    "第一段\n第二段",
  )
  assert.equal(textOf({ content: null }), "")
})

test("多轮压成一条提示词，system 提前", () => {
  const { system, turns } = flattenMessages([
    { role: "system", content: "你是助手" },
    { role: "user", content: "第一问" },
    { role: "assistant", content: "第一答" },
    { role: "user", content: "第二问" },
  ])
  assert.equal(system, "你是助手")
  assert.equal(turns.length, 3)
  const prompt = composePrompt({ system, turns })
  assert.match(prompt, /^你是助手/)
  assert.match(prompt, /用户：第一问/)
  assert.match(prompt, /助手：第一答/)
  assert.match(prompt, /用户：第二问$/)
})

test("会话 key 带模型名且每次不同", () => {
  const a = sessionKeyFor("kimi-k2.5")
  const b = sessionKeyFor("kimi-k2.5")
  assert.match(a, /^magpie-todeskai:kimi-k2\.5:/)
  assert.notEqual(a, b)
})

test("握手 → 建会话 → 订阅 → 发消息 → 收增量", async () => {
  const socket = makeGateway({
    chatEvents: [
      { state: "delta", sessionKey: undefined, deltaText: "你" },
      { state: "delta", deltaText: "好" },
      { state: "final", text: "你好" },
    ],
  })

  const deltas = []
  const result = await runOpenClawChat({
    token: "abcdef0123456789abcdef",
    messages: [{ role: "user", content: "打个招呼" }],
    model: "kimi-k2.5",
    openSocket: openWith(socket),
    onDelta: (delta) => deltas.push(delta),
    timeoutMs: 5000,
    idleTimeoutMs: 2000,
  })

  assert.deepEqual(deltas, ["你", "好"])
  assert.equal(result.text, "你好")
  assert.deepEqual(socket.methods().slice(0, 4), ["connect", "sessions.create", "sessions.messages.subscribe", "chat.send"])
  assert.equal(socket.frames[0].params.auth.token, "abcdef0123456789abcdef")
  assert.equal(socket.closed, true)

  // token 走 query
  assert.ok(true)
})

test("chat.send 参数形状被拒时自动换下一种", async () => {
  const socket = makeGateway({
    sendRejectMethods: ["chat.send"],
    chatEvents: [{ state: "final", text: "ok" }],
  })

  const result = await runOpenClawChat({
    token: "abcdef0123456789abcdef",
    messages: [{ role: "user", content: "hi" }],
    openSocket: openWith(socket),
    timeoutMs: 5000,
    idleTimeoutMs: 2000,
  })

  const sends = socket.frames.filter((frame) => frame.method === "chat.send")
  assert.ok(sends.length >= 2, "应该重试过参数形状")
  assert.ok(sends.some((frame) => "text" in frame.params))
  assert.equal(result.text, "ok")
})

test("上游 error 事件变成异常", async () => {
  const socket = makeGateway({
    chatEvents: [{ state: "error", errorMessage: "余额不足" }],
  })

  await assert.rejects(
    () =>
      runOpenClawChat({
        token: "abcdef0123456789abcdef",
        messages: [{ role: "user", content: "hi" }],
        openSocket: openWith(socket),
        timeoutMs: 5000,
        idleTimeoutMs: 2000,
      }),
    /余额不足/,
  )
})

test("没有用户消息直接报错，不碰网络", async () => {
  await assert.rejects(
    () =>
      runOpenClawChat({
        token: "abcdef0123456789abcdef",
        messages: [{ role: "system", content: "only system" }],
        openSocket: () => {
          throw new Error("不该建连接")
        },
      }),
    /没有可发送的用户消息/,
  )
})
