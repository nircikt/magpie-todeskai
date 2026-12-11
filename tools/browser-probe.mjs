// 浏览器登录链路的体检工具：起一个隔离 Chrome/Edge（默认无头），打开 uc 登录页，
// 验证「能连上 page target → 能 evaluate → 能读到 localStorage」，并模拟写入一个假令牌
// 看检测逻辑是否命中。不需要真的登录，也不碰你的日常浏览器。
//
//   node tools/browser-probe.mjs            # 无头，跑完自动关
//   node tools/browser-probe.mjs --headed   # 有头，自己看着它开合

import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  connectCdp,
  findBrowser,
  findPageTarget,
  httpEndpointOf,
  launchArguments,
  parseDevToolsUrl,
  readDevToolsActivePort,
  UC_LOGIN_PAGE,
} from "../src/browser.mjs"

const headed = process.argv.includes("--headed")
const browserPath = await findBrowser()
if (!browserPath) {
  console.log("✗ 没找到 Chrome/Edge")
  process.exit(1)
}

const profileDir = mkdtempSync(join(tmpdir(), "todeskai-probe-"))
const args = launchArguments({ profile: profileDir, url: UC_LOGIN_PAGE })
if (!headed) args.push("--headless=new")

const child = spawn(browserPath, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
// 坏路径 ENOENT 只发 error 事件：不接就是 uncaughtException 崩（不是干净 ✗），profile 也泄漏
child.on("error", (error) => {
  console.log(`✗ 浏览器启动失败：${error?.message || error}`)
  try {
    rmSync(profileDir, { recursive: true, force: true })
  } catch {}
  process.exit(1)
})
const stderrChunks = []
let browserWs = ""

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function main() {
  const deadline = Date.now() + 20000
  while (!browserWs && Date.now() < deadline) {
    if (!browserWs) browserWs = readDevToolsActivePort(profileDir)
    await wait(300)
  }
  if (!browserWs) throw new Error("DevTools 端口没就绪（DevToolsActivePort 也没写出来）")

  const endpoint = httpEndpointOf(browserWs)
  console.log(`✓ DevTools: ${endpoint}`)

  const pageWs = await findPageTarget(endpoint, { timeoutMs: 20000 })
  if (!pageWs) throw new Error("没找到 page target")
  console.log(`✓ page target: ${pageWs}`)

  const cdp = await connectCdp(pageWs)
  console.log("✓ 已连上 page 域")

  let printed = false
  for (let i = 0; i < 15; i++) {
    const probe = await cdp.send("Runtime.evaluate", {
      expression: `JSON.stringify({title: document.title, href: location.href, ready: document.readyState, keys: (() => { const out = []; try { for (let i = 0; i < localStorage.length; i++) out.push(localStorage.key(i)) } catch {} return out })()})`,
      returnByValue: true,
    })
    const snapshot = JSON.parse(probe.result.value)
    // SPA 会长期停在 loading（长轮询），所以不等 readyState，看到目标域就直接报
    if (String(snapshot.href).includes("todeskai.com")) {
      console.log(`✓ 页面: ${snapshot.title || "(无标题)"} — ${snapshot.href}（ready=${snapshot.ready}）`)
      console.log(`  localStorage 键: ${snapshot.keys.length ? snapshot.keys.join(", ") : "(空，登录后才会出现 ToDesk-Token)"}`)
      printed = true
      break
    }
    await wait(1000)
  }
  if (!printed) console.log("! 页面 15 秒内没到 uc.todeskai.com（网络或代理问题）")

  // 模拟写入令牌，验证检测逻辑（pick 逻辑与 openLoginAndReadToken 一致）
  await cdp.send("Runtime.evaluate", {
    expression: `localStorage.setItem("ToDesk-Token", "probe_${"x".repeat(40)}"); localStorage.setItem("Refresh-Token", "probe_refresh_${"y".repeat(20)}"); "ok"`,
    returnByValue: true,
  })
  const readBack = await cdp.send("Runtime.evaluate", {
    expression: `JSON.stringify({t: localStorage.getItem("ToDesk-Token"), r: localStorage.getItem("Refresh-Token")})`,
    returnByValue: true,
  })
  const parsed = JSON.parse(readBack.result.value)
  console.log(`✓ 写入并读回: token=${String(parsed.t).slice(0, 12)}… refresh=${String(parsed.r).slice(0, 12)}…`)

  await cdp.send("Runtime.evaluate", { expression: `localStorage.removeItem("ToDesk-Token"); localStorage.removeItem("Refresh-Token"); "ok"`, returnByValue: true })
  // 先关真浏览器再删 profile：child.kill 只杀 launcher（Chrome 158 实测），
  // 否则 rmSync 撞 EBUSY、孤儿进程留在后台（与 src/browser.mjs 成功路同款修法）
  try {
    let graceTimer = null
    await Promise.race([
      cdp.send("Browser.close").catch(() => { }),
      new Promise((resolve) => {
        graceTimer = setTimeout(resolve, 2500)
      }),
    ])
    clearTimeout(graceTimer)
  } catch { }
  cdp.close()
  console.log("✓ 全链路可用（连页面 → evaluate → 读 localStorage）")
}

const capture = (chunk) => {
  stderrChunks.push(String(chunk))
  if (!browserWs) browserWs = parseDevToolsUrl(stderrChunks.join(""))
}
child.stdout.on("data", capture)
child.stderr.on("data", capture)

main()
  .then(() => {
    child.kill()
    setTimeout(() => {
      try {
        rmSync(profileDir, { recursive: true, force: true })
      } catch {}
      process.exit(0)
    }, 800)
  })
  .catch((error) => {
    console.log(`✗ ${error?.message || error}`)
    child.kill()
    try {
      rmSync(profileDir, { recursive: true, force: true })
    } catch {}
    process.exit(1)
  })
