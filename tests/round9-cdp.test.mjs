// 第九轮补充回归：CDP 握手超时必须关 socket，且晚到 open 不得复活
import test from "node:test"
import assert from "node:assert/strict"

const { connectCdp } = await import(new URL("../src/browser.mjs", import.meta.url).href)

class FakeSocket {
  constructor() {
    this.readyState = 0
    this.listeners = new Map()
    this.closedCalls = 0
    this.sent = []
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) || []
    list.push(fn)
    this.listeners.set(type, list)
  }
  emit(type, payload = {}) {
    for (const fn of this.listeners.get(type) || []) fn(payload)
  }
  send(data) { this.sent.push(data) }
  close() { this.closedCalls += 1; this.readyState = 3; this.emit("close") }
}

test("round9: connectCdp 握手超时会关闭 socket 并拒绝", async () => {
  const prev = globalThis.WebSocket
  let socket
  globalThis.WebSocket = class { constructor() { socket = new FakeSocket(); return socket } }
  try {
    await assert.rejects(connectCdp("ws://fake", { timeoutMs: 40 }), /CDP 握手超时/)
    assert.equal(socket.closedCalls, 1)
    socket.emit("open") // 晚到 open 不能复活
    assert.equal(socket.readyState, 3)
  } finally {
    globalThis.WebSocket = prev
  }
})
