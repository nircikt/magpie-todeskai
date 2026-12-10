import assert from "node:assert/strict"
import test from "node:test"

import { composePrompt, flattenMessages, runOpenClawChat, sessionKeyFor, textOf, textOfChatEvent } from "../src/chat.mjs"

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
    if (reply) queueMicrotask(() => reply(frame, this))
  }

  close() {
    this.closed = true
  }

  methods() {
    return this.frames.map((frame) => frame.method)
  }
}

function makeGateway({ chatEvents = [], sendError = null } = {}) {
  const socket = new FakeSocket()
  socket.replies.set("connect", (frame, self) => {
    self.deliver({ type: "res", id: frame.id, ok: true, payload: { protocol: 3 } })
  })
  socket.replies.set("sessions.create", (frame, self) => {
    self.deliver({ type: "res", id: frame.id, ok: true, payload: { sessionKey: "agent:1:test", sessionId: "test" } })
  })
  socket.replies.set("chat.send", (frame, self) => {
    if (sendError) {
      self.deliver({ type: "res", id: frame.id, ok: false, error: { code: "INVALID_REQUEST", message: sendError } })
      return
    }
    self.deliver({ type: "res", id: frame.id, ok: true, payload: { runId: "run-1", status: "started" } })
    queueMicrotask(() => {
      for (const event of chatEvents) self.deliver({ type: "event", event: "chat", payload: event })
    })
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

test("会话 key 唯一", () => {
  const a = sessionKeyFor("kimi-k2.5")
  const b = sessionKeyFor("kimi-k2.5")
  assert.match(a, /^magpie-todeskai:kimi-k2\.5:/)
  assert.notEqual(a, b)
})

test("v3 协议：connect(protocol 3) → sessions.create → chat.send(sessionKey+idempotencyKey) → 增量", async () => {
  const socket = makeGateway({
    chatEvents: [
      { sessionKey: "agent:1:test", state: "delta", deltaText: "你" },
      { sessionKey: "agent:1:test", state: "delta", deltaText: "好" },
      { sessionKey: "agent:1:test", state: "final", message: { content: "你好" } },
    ],
  })

  const deltas = []
  const result = await runOpenClawChat({
    token: "tok_test",
    messages: [{ role: "user", content: "打个招呼" }],
    model: "kimi-k2.5",
    openSocket: openWith(socket),
    onDelta: (delta) => deltas.push(delta),
    timeoutMs: 5000,
    idleTimeoutMs: 2000,
  })

  assert.deepEqual(deltas, ["你", "好"])
  assert.equal(result.text, "你好")
  assert.deepEqual(socket.methods(), ["connect", "sessions.create", "chat.send"])

  const connect = socket.frames[0]
  assert.equal(connect.params.minProtocol, 3)
  assert.equal(connect.params.maxProtocol, 3)
  assert.equal(connect.params.client.id, "webchat-ui")
  assert.equal(connect.params.client.mode, "webchat")

  const send = socket.frames[2]
  assert.equal(send.params.sessionKey, "agent:1:test")
  assert.ok(send.params.idempotencyKey)
  assert.equal(send.params.message, "打个招呼")
  assert.equal(send.params.model, "kimi-k2.5")
  assert.equal(socket.closed, true)
})

test("⚠ 暴露 id（tds- 前缀）发上游前剥掉：chat.send 与 sessionKey 都用上游真实 id", async () => {
  const socket = makeGateway({
    chatEvents: [{ sessionKey: "agent:1:test", state: "final", message: { content: "好" } }],
  })
  await runOpenClawChat({
    token: "tok_test",
    messages: [{ role: "user", content: "hi" }],
    model: "tds-kimi--k2.5",
    openSocket: openWith(socket),
    timeoutMs: 5000,
    idleTimeoutMs: 2000,
  })
  const create = socket.frames[1]
  assert.match(create.params.key, /kimi-k2\.5/)
  assert.equal(/tds-/.test(create.params.key), false, "sessionKey 不该带暴露前缀")
  const send = socket.frames[2]
  assert.equal(send.params.model, "kimi-k2.5", "上游只认真实 id，tds- 前缀必须剥掉")
})

test("chat 流不出字时，agent 流兜底", async () => {
  const socket = makeGateway({})
  socket.replies.set("chat.send", (frame, self) => {
    self.deliver({ type: "res", id: frame.id, ok: true, payload: { runId: "r", status: "started" } })
    queueMicrotask(() => {
      self.deliver({ type: "event", event: "agent", payload: { sessionKey: "agent:1:test", stream: "assistant", data: { delta: "收到" } } })
      self.deliver({ type: "event", event: "chat", payload: { sessionKey: "agent:1:test", state: "final", message: { content: "收到" } } })
    })
  })

  const deltas = []
  const result = await runOpenClawChat({
    token: "tok_test",
    messages: [{ role: "user", content: "hi" }],
    openSocket: openWith(socket),
    onDelta: (delta) => deltas.push(delta),
    timeoutMs: 5000,
    idleTimeoutMs: 2000,
  })
  assert.deepEqual(deltas, ["收到"])
  assert.equal(result.text, "收到")
})

test("上游 error 事件变成异常", async () => {
  const socket = makeGateway({})
  socket.replies.set("chat.send", (frame, self) => {
    self.deliver({ type: "res", id: frame.id, ok: true, payload: { runId: "r", status: "started" } })
    queueMicrotask(() => {
      self.deliver({ type: "event", event: "chat", payload: { sessionKey: "agent:1:test", state: "error", errorMessage: "余额不足" } })
    })
  })

  await assert.rejects(
    () =>
      runOpenClawChat({
        token: "tok_test",
        messages: [{ role: "user", content: "hi" }],
        openSocket: openWith(socket),
        timeoutMs: 5000,
        idleTimeoutMs: 2000,
      }),
    /余额不足/,
  )
})

test("chat.send 被拒时直接抛错", async () => {
  const socket = makeGateway({ sendError: "bad params" })
  await assert.rejects(
    () =>
      runOpenClawChat({
        token: "tok_test",
        messages: [{ role: "user", content: "hi" }],
        openSocket: openWith(socket),
        timeoutMs: 5000,
        idleTimeoutMs: 2000,
      }),
    /bad params/,
  )
})

test("没有用户消息直接报错，不碰网络", async () => {
  await assert.rejects(
    () =>
      runOpenClawChat({
        token: "tok_test",
        messages: [{ role: "system", content: "only system" }],
        openSocket: () => {
          throw new Error("不该建连接")
        },
      }),
    /没有可发送的用户消息/,
  )
})

test("⚠ final 帧的 message.content 是块数组：必须抠出正文，不能回空文本", async () => {
  // 实测形状（2026-12-10）：{state:"final", message:{content:[{type:"thinking",thinking:"…"},{type:"text",text:"好了"}]}}
  assert.deepEqual(textOfChatEvent({ message: { content: [{ type: "thinking", thinking: "想一下" }] } }), {
    text: "",
    thinking: "想一下",
  })
  assert.deepEqual(
    textOfChatEvent({
      message: {
        content: [
          { type: "thinking", thinking: "想一下" },
          { type: "text", text: "好了" },
        ],
      },
    }),
    { text: "好了", thinking: "想一下" },
  )
  // 只有块、没有 deltaText 的轮次
  assert.equal(textOfChatEvent({ state: "final", message: { content: [{ type: "text", text: "只回复两个字" }] } }).text, "只回复两个字")
})

test("⚠ 块数组里的正文能走完整轮（回归：以前这种轮次返回空字符串）", async () => {
  const socket = makeGateway({
    chatEvents: [
      {
        sessionKey: "agent:1:test",
        state: "final",
        message: {
          content: [
            { type: "thinking", thinking: "先想想" },
            { type: "text", text: "好了" },
          ],
        },
      },
    ],
  })

  const deltas = []
  const reasoning = []
  const result = await runOpenClawChat({
    token: "tok_test",
    messages: [{ role: "user", content: "只回复两个字：好了" }],
    openSocket: openWith(socket),
    onDelta: (delta) => deltas.push(delta),
    onReasoning: (delta) => reasoning.push(delta),
    timeoutMs: 5000,
    idleTimeoutMs: 2000,
  })

  assert.equal(result.text, "好了")
  assert.deepEqual(deltas, ["好了"])
  assert.deepEqual(reasoning, ["先想想"])
})

test("只有思考块、完全没有正文时，思考走 reasoning，不冒充正文", async () => {
  const socket = makeGateway({
    chatEvents: [
      {
        sessionKey: "agent:1:test",
        state: "final",
        message: { content: [{ type: "thinking", thinking: "只有我在想" }] },
      },
    ],
  })

  const deltas = []
  const reasoning = []
  const result = await runOpenClawChat({
    token: "tok_test",
    messages: [{ role: "user", content: "hi" }],
    openSocket: openWith(socket),
    onDelta: (delta) => deltas.push(delta),
    onReasoning: (delta) => reasoning.push(delta),
    timeoutMs: 5000,
    idleTimeoutMs: 2000,
  })

  assert.equal(result.text, "")
  assert.deepEqual(deltas, [])
  assert.deepEqual(reasoning, ["只有我在想"])
})

test("ack.runStarted=false + 余额不足 → 402，不是 502", async () => {
  const socket = makeGateway({})
  socket.replies.set("chat.send", (frame, self) => {
    self.deliver({
      type: "res",
      id: frame.id,
      ok: true,
      payload: { runStarted: false, runError: "余额不足，请充值" },
    })
  })

  await assert.rejects(
    () =>
      runOpenClawChat({
        token: "tok_test",
        messages: [{ role: "user", content: "hi" }],
        openSocket: openWith(socket),
        timeoutMs: 5000,
        idleTimeoutMs: 2000,
      }),
    (error) => {
      assert.equal(error.status, 402)
      assert.equal(error.code, "insufficient_quota")
      return true
    },
  )
})

// 只有 onmessage/onopen/onclose/onerror 的老式 socket（某些 polyfill）：
// 帧处理必须和 addEventListener 那条路完全一致（402 映射 / drain / 断线兜底）。
class LegacySocket {
  constructor() {
    this.frames = []
    this.replies = new Map()
    this.closed = false
  }
  send(text) {
    const frame = JSON.parse(text)
    this.frames.push(frame)
    const reply = this.replies.get(frame.method)
    if (reply) queueMicrotask(() => reply(frame, this))
  }
  deliver(message) {
    if (typeof this.onmessage === "function") this.onmessage({ data: JSON.stringify(message) })
  }
  close() {
    this.closed = true
  }
}

const openLegacyWith = (socket) => (url) => {
  assert.match(url, /^wss:\/\//)
  queueMicrotask(() => {
    if (typeof socket.onopen === "function") socket.onopen()
    socket.deliver({ type: "event", event: "connect.challenge", payload: {} })
  })
  return socket
}

function makeLegacyGateway({ sendError = null, events = [] } = {}) {
  const socket = new LegacySocket()
  socket.replies.set("connect", (frame, self) => self.deliver({ type: "res", id: frame.id, ok: true, payload: {} }))
  socket.replies.set("sessions.create", (frame, self) =>
    self.deliver({ type: "res", id: frame.id, ok: true, payload: { sessionKey: "agent:1:legacy" } }),
  )
  socket.replies.set("chat.send", (frame, self) => {
    if (sendError) {
      self.deliver({ type: "res", id: frame.id, ok: false, error: { message: sendError } })
      return
    }
    self.deliver({ type: "res", id: frame.id, ok: true, payload: { runId: "r", status: "started" } })
    queueMicrotask(() => {
      for (const event of events) self.deliver(event)
    })
  })
  return socket
}

test("老式 onmessage socket：余额不足同样映射 402", async () => {
  const socket = makeLegacyGateway({ sendError: "积分不足，请先签到" })
  await assert.rejects(
    () =>
      runOpenClawChat({
        token: "tok_test",
        messages: [{ role: "user", content: "hi" }],
        openSocket: openLegacyWith(socket),
        timeoutMs: 5000,
        idleTimeoutMs: 2000,
      }),
    (error) => {
      assert.equal(error.status, 402)
      assert.equal(error.code, "insufficient_quota")
      return true
    },
  )
})

test("老式 onmessage socket：session.drain 中断本轮报 502", async () => {
  const socket = makeLegacyGateway({
    events: [{ type: "event", event: "session.drain", payload: {} }],
  })
  await assert.rejects(
    () =>
      runOpenClawChat({
        token: "tok_test",
        messages: [{ role: "user", content: "hi" }],
        openSocket: openLegacyWith(socket),
        timeoutMs: 5000,
        idleTimeoutMs: 2000,
      }),
    (error) => {
      assert.equal(error.status, 502)
      assert.match(error.message, /会话被重置/)
      return true
    },
  )
})

test("final 带完整文本且已出字是其前缀时补发尾巴，不截断也不重复", async () => {
  const socket = makeGateway({})
  socket.replies.set("chat.send", (frame, self) => {
    self.deliver({ type: "res", id: frame.id, ok: true, payload: { runId: "r", status: "started" } })
    queueMicrotask(() => {
      self.deliver({ type: "event", event: "agent", payload: { stream: "assistant", data: { delta: "你好" } } })
      self.deliver({ type: "event", event: "chat", payload: { sessionKey: "agent:1:test", state: "final", message: { content: "你好世界" } } })
    })
  })
  const deltas = []
  const result = await runOpenClawChat({
    token: "tok_test",
    messages: [{ role: "user", content: "hi" }],
    openSocket: openWith(socket),
    onDelta: (delta) => deltas.push(delta),
    timeoutMs: 5000,
    idleTimeoutMs: 2000,
  })
  assert.equal(result.text, "你好世界")
  assert.deepEqual(deltas, ["你好", "世界"])
})
