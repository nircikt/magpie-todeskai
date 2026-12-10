// http.mjs 的失败形状回归：body 读失败不能吞成成功；取消/超时绝不标 retryable；
// 只有 GET 的连接层错误才允许上层重试一次（契约：POST/超时/取消不重试）。
import assert from "node:assert/strict"
import test from "node:test"

import { configureHttp, request } from "../src/http.mjs"
import { TodeskError, errorResponse } from "../src/errors.mjs"

const BASE = "https://ai.todeskai.com/aiApi"

function stubFetch(impl) {
  configureHttp({ fetch: impl })
}

test("200 但 body 读失败：抛错而不是返回 null 假成功", async () => {
  stubFetch(async () => ({
    ok: true,
    status: 200,
    text: async () => {
      throw new Error("body stall")
    },
  }))
  await assert.rejects(
    () => request(BASE, "/user/get", { token: "t", method: "POST", timeoutMs: 500 }),
    (error) => {
      assert.ok(error instanceof TodeskError)
      assert.equal(error.status, 502)
      assert.equal(error.retryable, false) // POST 不重试
      return true
    },
  )
  configureHttp({})
})

test("body 卡住到本地超时：504 且不可重试", async () => {
  stubFetch(async (url, init) => ({
    ok: true,
    status: 200,
    text: () =>
      new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted by timer")), { once: true })
      }),
  }))
  await assert.rejects(
    () => request(BASE, "/user/get", { token: "t", timeoutMs: 30 }),
    (error) => {
      assert.equal(error.status, 504)
      assert.equal(error.retryable, false)
      assert.match(error.message, /没读完响应体/)
      return true
    },
  )
  configureHttp({})
})

test("调用方取消：499 且不可重试", async () => {
  const controller = new AbortController()
  stubFetch(async (url, init) => ({
    ok: true,
    status: 200,
    text: () =>
      new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted by caller")), { once: true })
      }),
  }))
  const pending = request(BASE, "/user/get", { token: "t", signal: controller.signal, timeoutMs: 5000 })
  queueMicrotask(() => controller.abort())
  await assert.rejects(pending, (error) => {
    assert.equal(error.status, 499)
    assert.equal(error.code, "aborted")
    assert.equal(error.retryable, false)
    return true
  })
  configureHttp({})
})

test("GET 连接层错误才标 retryable；POST 同类错误不标", async () => {
  stubFetch(async () => {
    throw new Error("ECONNRESET")
  })
  await assert.rejects(
    () => request(BASE, "/models/available", { token: "t", timeoutMs: 500 }),
    (error) => {
      assert.equal(error.status, 502)
      assert.equal(error.retryable, true)
      return true
    },
  )
  await assert.rejects(
    () => request(BASE, "/user/login/token", { token: "t", method: "POST", body: {}, timeoutMs: 500 }),
    (error) => {
      assert.equal(error.status, 502)
      assert.equal(error.retryable, false)
      return true
    },
  )
  configureHttp({})
})

test("errorResponse 把 retryable 写进错误体，429 带 retry-after", async () => {
  const retryable = await errorResponse(new TodeskError("x", { status: 502, retryable: true })).json()
  assert.equal(retryable.error.retryable, true)
  const fixed = await errorResponse(new TodeskError("x", { status: 504 })).json()
  assert.equal(fixed.error.retryable, false)
  const limited = errorResponse(new TodeskError("余额不足", { status: 429, code: "rate_limit_error" }))
  assert.equal(limited.headers.get("retry-after"), "60")
  const body = await limited.json()
  assert.equal(body.error.type, "rate_limit_error")
})

test("429 听上游 Retry-After（7 秒），不是一律 60", async () => {
  stubFetch(async () => ({
    ok: false,
    status: 429,
    statusText: "Too Many Requests",
    headers: new Headers({ "retry-after": "7" }),
    text: async () => JSON.stringify({ code: 429, msg: "请求过于频繁" }),
  }))
  await assert.rejects(
    () => request(BASE, "/models/available", { token: "t", timeoutMs: 500 }),
    (error) => {
      assert.equal(error.status, 429)
      assert.equal(error.retryAfter, 7)
      const response = errorResponse(error)
      assert.equal(response.headers.get("retry-after"), "7")
      return true
    },
  )
  configureHttp({})
})

test("200 但 body 是 HTML（代理/门户拦截）：502 而不是 null 假成功", async () => {
  stubFetch(async () => ({
    ok: true,
    status: 200,
    text: async () => "<html><body>login portal</body></html>",
  }))
  await assert.rejects(
    () => request(BASE, "/user/signin/claim", { token: "t", method: "POST", timeoutMs: 500 }),
    (error) => {
      assert.equal(error.status, 502)
      assert.match(error.message, /非 JSON/)
      assert.equal(error.retryable, false)
      return true
    },
  )
  configureHttp({})
})
