// 冒烟检查：把插件按 magpie 的调用方式跑一遍，不依赖 magpie 进程。
//
//   node tools/smoke.mjs            # 离线部分（无令牌、静态目录、错误分支）
//   node tools/smoke.mjs --live     # 额外打一次 wss://ai.todeskai.com/api/openclaw 看握手形状
//
// --live 需要一个真令牌：TODESK_TOKEN=… node tools/smoke.mjs --live

import assert from "node:assert/strict"

import { TodeskPlugin, _internal } from "../index.mjs"
import { configureHttp } from "../src/http.mjs"

const results = []
function check(name, fn) {
  try {
    fn()
    results.push(["ok", name])
  } catch (error) {
    results.push(["FAIL", `${name} — ${error?.message || error}`])
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    results.push(["ok", name])
  } catch (error) {
    results.push(["FAIL", `${name} — ${error?.message || error}`])
  }
}

const plugin = await TodeskPlugin({}, {})
const auth = plugin.auth
const provider = plugin.provider

check("入口导出插件函数", () => assert.equal(typeof TodeskPlugin, "function"))
check("provider id 是 todeskai", () => assert.equal(provider.id, "todeskai"))
check("登录方法 ≥5 条（粘贴 / 客户端导入 / 浏览器粘贴 / 手机号密码 / 微信扫码）", () => {
  const methods = auth.methods
  assert.ok(methods.length >= 5, `只有 ${methods.length} 条`)
  for (const method of methods) {
    assert.equal(typeof method.authorize, "function")
    assert.ok(method.label)
  }
})

// 离线段不打真实上游：注入 fetch stub（一律 401 业务码），--live 段再恢复真 fetch。
// 以前「离线」冒烟其实会向 ai.todeskai.com 发免费 auth/catalog 请求，名不副实。
const realFetch = globalThis.fetch
const offlineFetch = async () => new Response(JSON.stringify({ code: 200007, msg: "offline stub" }), { status: 401 })
configureHttp({ fetch: offlineFetch })

await checkAsync("假令牌 completeLogin 必须返回 failed（登录态读取）", async () => {
  const result = await _internal.completeLogin({ token: "bogus-token-probe-0001", refreshToken: "" }, "测试")
  assert.equal(result.type, "failed")
  assert.ok(result.error.length > 0)
})

await checkAsync("config 钩子写入 provider", async () => {
  const config = { provider: {} }
  await plugin.config(config)
  assert.ok(config.provider.todeskai)
  assert.equal(Object.keys(config.provider.todeskai.models).length, 7)
})

await checkAsync("没登录时模型列表用静态表", async () => {
  const models = await provider.models(provider, { auth: undefined })
  assert.equal(Object.keys(models).length, 7)
})

await checkAsync("假令牌时 /models 回落静态表", async () => {
  const models = await provider.models(provider, { auth: { key: "abcdef0123456789abcdef" } })
  assert.equal(Object.keys(models).length, 7)
})

await checkAsync("没登录时对话返回 401 且信息可读", async () => {
  const loader = await auth.loader(async () => undefined)
  const response = await loader.fetch("http://x/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "kimi-k2.5", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(response.status, 401)
  const payload = await response.json()
  assert.match(payload.error.message, /还没有登录/)
})

await checkAsync("未实现的路径给 501", async () => {
  const loader = await auth.loader(async () => ({ key: "abcdef0123456789abcdef" }))
  const response = await loader.fetch("http://x/v1/embeddings", { method: "POST", body: "{}" })
  assert.equal(response.status, 501)
})

await checkAsync("chatMode=off 时对话 503", async () => {
  const offPlugin = await TodeskPlugin({}, { chatMode: "off" })
  // 工厂会 configureHttp(options.fetch)：第二次建插件把离线 stub 清成 null，
  // 后面的离线检查会偷打真实上游。建完立刻重装 stub。
  configureHttp({ fetch: offlineFetch })
  const loader = await offPlugin.auth.loader(async () => ({ key: "abcdef0123456789abcdef" }))
  const response = await loader.fetch("http://x/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "kimi-k2.5", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(response.status, 503)
})

check("/models 的 OpenAI 列表形状", () => {
  const list = _internal.modelListOf(_internal.fallbackModels())
  assert.equal(list.length, 7)
  assert.equal(list[0].object, "model")
  assert.ok(list.every((m) => m.id.startsWith("tds-")), "暴露 id 必须带 tds- 前缀")
})

if (process.argv.includes("--live")) {
  configureHttp({ fetch: realFetch })
  const token = process.env.TODESK_TOKEN || ""
  await checkAsync("live：OpenClaw 网关握手（需要 TODESK_TOKEN）", async () => {
    assert.ok(token, "没给 TODESK_TOKEN")
    const started = Date.now()
    try {
      await _internal.runOpenClawChat({
        token,
        messages: [{ role: "user", content: "只回答两个字：收到" }],
        model: "tds-qwen3.8--flash",
        timeoutMs: 60000,
        idleTimeoutMs: 45000,
      })
      results.push(["ok", `live：对话成功（${Date.now() - started}ms）`])
    } catch (error) {
      results.push(["FAIL", `live：${error?.message || error}`])
    }
  })
}

for (const [status, line] of results) console.log(`${status === "ok" ? "✓" : "✗"} ${line}`)
const failures = results.filter(([status]) => status !== "ok")
console.log(`\n${results.length - failures.length}/${results.length} 通过`)
if (failures.length) process.exitCode = 1
