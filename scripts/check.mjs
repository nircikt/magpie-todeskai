#!/usr/bin/env node
// 交付前自检（skill §8-B2）：真 import 插件、断言契约形状、扫本机路径与疑似真令牌。
// 用法：node scripts/check.mjs       退出码 0 = 全过

import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const problems = []
const oks = []

function ok(condition, message) {
  if (condition) oks.push(message)
  else problems.push(message)
}

// ---------- manifest ----------
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
ok(pkg.type === "module", "package.json type=module")
ok(pkg.main === "./index.mjs" && pkg.exports === "./index.mjs", "main/exports 指向 index.mjs")
ok(typeof pkg.magpie?.name === "string" && pkg.magpie.name.trim(), "magpie.name 有值")
ok(/^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/.test(pkg.magpie?.icon || ""), "magpie.icon 是内联 SVG data URL")
ok(Number.isInteger(pkg.magpie?.maxConcurrency) && pkg.magpie.maxConcurrency >= 1, "maxConcurrency 是正整数")
ok(!JSON.stringify(pkg).includes("pointsPort"), "manifest 不再包含已删除的 pointsPort")

// ---------- 插件形状 ----------
const mod = await import(new URL("../index.mjs", import.meta.url).href)
const exported = Object.keys(mod).filter((key) => typeof mod[key] === "function")
ok(exported.length === 1, `入口只导出一个插件工厂（实际：${exported.join(",") || "无"}）`)
ok(Boolean(mod._internal), "_internal 暴露纯函数给测试")

const plugin = await (mod[exported[0]] || mod.TodeskPlugin)({}, pkg.magpie?.options ?? {})
ok(typeof plugin.config === "function", "config 钩子存在")
ok(typeof plugin.auth?.loader === "function", "auth.loader 存在")
ok(typeof plugin.auth?.usage === "function", "auth.usage 存在")
ok(typeof plugin.auth?.refresh === "function", "auth.refresh 存在")
ok(Array.isArray(plugin.auth?.options), "auth.options 是数组（插件选项开关）")
ok(plugin.auth?.provider === "todeskai", "auth.provider = todeskai（凭据按 id 存，不能改）")

const providerConfig = {}
await plugin.config(providerConfig)
const models = providerConfig.provider?.todeskai?.models ?? {}
ok(Object.keys(models).length >= 1, `config 未登录也给出静态模型（${Object.keys(models).length} 个）`)

const FIVE = ["text", "image", "audio", "video", "pdf"]
for (const [id, model] of Object.entries(models)) {
  ok(!("apiId" in model), `${id}: 不含已被 0.1.5560 忽略的 apiId`)
  ok(model.api?.id, `${id}: api.id 已声明`)
  ok(id.startsWith("tds-") && model.api.id === id.slice(4).replace(/--/g, "-"), `${id}: 暴露 id 带 tds- 前缀+双横线、api.id 是上游 id（避开 magpie 内置目录覆盖）`)
  ok(model.free === false, `${id}: free=false（消耗积分，不是免费额度）`)
  const inputKeys = FIVE.every((k) => typeof model.capabilities?.input?.[k] === "boolean")
  const outputKeys = FIVE.every((k) => typeof model.capabilities?.output?.[k] === "boolean")
  ok(inputKeys && outputKeys, `${id}: capabilities.input/output 五类布尔齐全`)
  ok(model.capabilities?.output?.text === true, `${id}: output.text=true（否则被踢出 chat 列表）`)
  ok(model.tool_call === false && model.capabilities?.toolcall === false, `${id}: 上游无工具调用，tool_call/toolcall 必须 false`)
  ok(!("variants" in model), `${id}: 不声明 variants（chat.send 严格 schema，没有思考强度开关）`)
  ok(Array.isArray(model.modalities?.input) && model.modalities.input.length > 0, `${id}: modalities.input 有值`)
  ok(typeof model.limit?.context === "number", `${id}: limit.context 是数字`)
}

// ---------- 源码卫生 ----------
const walk = (dir, out = []) => {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git") continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(mjs|js|json|md)$/.test(entry)) out.push(full)
  }
  return out
}
const files = walk(root)
const LOCAL_PATH = /[A-Za-z]:\\\\Users\\\\|[A-Za-z]:\\Users\\|D:\\\\DSH|D:\\DSH/
const TOKEN_LIKE = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/
const hygieneBefore = problems.length
let scanned = 0
for (const file of files) {
  const rel = file.replace(root, ".").replace(/\\/g, "/")
  // 严格只查会随包发布的源码；README/docs/tests 里出现示例路径与假令牌是正常的
  const strict = /^\.\/(index\.mjs|src\/)/.test(rel)
  const text = readFileSync(file, "utf8")
  scanned += 1
  if (strict && LOCAL_PATH.test(text)) problems.push(`本机绝对路径：${rel}`)
  if (strict && TOKEN_LIKE.test(text)) problems.push(`疑似真令牌：${rel}`)
}
ok(problems.length === hygieneBefore, `扫描 ${scanned} 个文件，源码无本机路径 / 真令牌`)

// 装配完整性：refresh 路①依赖 readFromClientDisk，漏 import 会被 try/catch 吞成静默失效
const indexText = readFileSync(join(root, "index.mjs"), "utf8")
ok(
  /import\s*\{[^}]*\breadFromClientDisk\b[^}]*\}\s*from\s*"\.\/src\/client\.mjs"/.test(indexText),
  "index.mjs 已 import readFromClientDisk（refresh 路①不会静默死掉）",
)
ok(
  !/response\.text\(\)\.catch\(\(\)\s*=>\s*""\)/.test(readFileSync(join(root, "src", "http.mjs"), "utf8")),
  "http.mjs 不再把 body 读失败吞成空字符串假成功",
)
// findBrowser 是 async：同步调用拿到 Promise（truthy）→ spawn(Promise) 必炸，登录路静默坏
const browserText = readFileSync(join(root, "src", "browser.mjs"), "utf8")
ok(/await findBrowser\(\)/.test(indexText), "index.mjs 浏览器登录路 await findBrowser()")
ok(!/browserPath\s*=\s*findBrowser\(\)/.test(browserText), "browser.mjs 默认参数不再同步调 findBrowser()")
ok(
  /await findBrowser\(\)/.test(readFileSync(join(root, "tools", "browser-probe.mjs"), "utf8")),
  "tools/browser-probe.mjs await findBrowser()",
)

// 第四轮：流内空正文守卫 / TodeskError 装配 / 目录不挂调用方取消 / daily 业务码守卫 /
// 部分失败 outcome / CDP closed 闸 / 字面 null 不误判非 JSON
ok(/import\s*\{[^}]*\bTodeskError\b[^}]*\}\s*from\s*"\.\/src\/errors\.mjs"/.test(indexText), "index.mjs 已 import TodeskError（流内守卫不会 ReferenceError）")
ok(/const turn = earlyTurn \|\| \(await turnPromise\)[\s\S]{0,220}if \(!turn\.text\)/.test(indexText), "流式空正文在流内再判一次（reasoning-only 不假成功）")
ok(/async function catalogFor\(token\)/.test(indexText) && /AbortSignal\.timeout\(15000\)/.test(indexText), "目录拉取用自己的超时，不挂调用方 abort")
ok(/dailyData\?\.success === false/.test(indexText), "checkin daily 有 success:false 守卫")
ok(/outcome: failures > 0 \? "failed"/.test(indexText), "checkin 部分失败报 failed 让宿主重试")
ok(/if \(closed \|\| socket\.readyState !== 1\)/.test(browserText), "connectCdp 关窗后 send 立刻拒（不白等 15s）")
ok(/let parseOk = true/.test(readFileSync(join(root, "src", "http.mjs"), "utf8")), "http.mjs 字面 null 是合法 JSON，不误判非 JSON")

// ---------- 输出 ----------
for (const line of oks) console.log(`✓ ${line}`)
for (const line of problems) console.log(`✗ ${line}`)
console.log(`\n${oks.length} 通过 / ${problems.length} 失败`)
process.exit(problems.length ? 1 : 0)
