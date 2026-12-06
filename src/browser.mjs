// 隔离浏览器 + CDP：打开 uc.todeskai.com 登录页（有微信扫码 / 手机号 / 密码全部入口），
// 用户在里面登录，插件轮询 localStorage 的 `ToDesk-Token` / `Refresh-Token`，拿到即收工。
//
// marvis 同款思路：一次性 user-data-dir，不碰日常浏览器；有头窗口，不传自动化标记，
// `navigator.webdriver` 会保持正常值；窗口关掉后临时 profile 删除。

import { spawn, execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TodeskError } from "./errors.mjs"

export const UC_LOGIN_PAGE = "https://uc.todeskai.com/login"

const CANDIDATE_EXES = [
  "chrome.exe",
  "msedge.exe",
  "Brave.exe",
  "360ChromeX.exe",
  "360chrome.exe",
  "QQBrowser.exe",
  "SogouExplorer.exe",
]

function tryPaths(paths) {
  for (const path of paths) {
    if (path && existsSync(path)) return path
  }
  return ""
}

export function findBrowser(env = process.env) {
  const programFiles = env.ProgramFiles || "C:\\Program Files"
  const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)"
  const localAppData = env.LOCALAPPDATA || ""

  const candidates = [
    join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
    join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
    join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
    join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
    join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
  ]
  for (const name of CANDIDATE_EXES) {
    const fromRegistry = registryPath(name)
    if (fromRegistry) candidates.push(fromRegistry)
  }
  return tryPaths(candidates)
}

function registryPath(exeName) {
  const hiveRoots = [
    `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
    `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
    `HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
  ]
  for (const hive of hiveRoots) {
    try {
      const out = execFileSync("reg", ["query", hive, "/ve"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 8000,
        stdio: ["ignore", "pipe", "ignore"],
      })
      const match = /REG_SZ\s+(\S.*)/.exec(out)
      if (match && existsSync(match[1].trim())) return match[1].trim()
    } catch {
      // 继续下一个 hive
    }
  }
  return ""
}

/** 从浏览器 stderr 里抠 DevTools 的 ws 地址 */
export function parseDevToolsUrl(text) {
  const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(String(text || ""))
  return match ? match[1] : ""
}

let cdpSeq = 0

/** 最简 CDP 客户端：连上后发 method/params，按 id 对回应 */
export async function connectCdp(wsUrl) {
  const socket = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true })
    socket.addEventListener("error", () => reject(new Error("CDP 连接失败")), { once: true })
  })

  const pending = new Map()
  socket.addEventListener("message", (event) => {
    let frame
    try {
      frame = JSON.parse(String(event?.data ?? ""))
    } catch {
      return
    }
    if (frame?.id != null) {
      const entry = pending.get(frame.id)
      if (!entry) return
      pending.delete(frame.id)
      if (frame.error) entry.reject(new Error(frame.error.message || "CDP 调用失败"))
      else entry.resolve(frame.result || {})
    }
  })

  return {
    async send(method, params = {}) {
      const id = ++cdpSeq
      socket.send(JSON.stringify({ id, method, params }))
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
      })
    },
    close() {
      try {
        socket.close()
      } catch {
        // ignore
      }
    },
  }
}

/**
 * 打开隔离浏览器 → 等用户登录 → 轮询 localStorage 直到拿到令牌。
 * @returns {Promise<{token: string, refreshToken: string, profileDir: string}>}
 */
export async function openLoginAndReadToken({
  url = UC_LOGIN_PAGE,
  tokenKey = "ToDesk-Token",
  refreshKey = "Refresh-Token",
  pollMs = 2000,
  timeoutMs = 300000,
  signal,
  browserPath = findBrowser(),
} = {}) {
  if (!browserPath) {
    throw new TodeskError(
      "没找到 Chrome / Edge。装一个 Chromium 内核浏览器，或改用「手机号 + 密码」／「粘贴访问令牌」。",
      { status: 500 },
    )
  }

  const profileDir = mkdtempSync(join(tmpdir(), "magpie-todeskai-browser-"))
  const args = [
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-popup-blocking",
    "--disable-background-networking",
    url,
  ]

  const child = spawn(browserPath, args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] })

  return new Promise((resolve, reject) => {
    let settled = false
    let wsUrl = ""
    let cdp = null
    const stderrChunks = []

    const cleanup = () => {
      settled = true
      try {
        cdp?.close()
      } catch {}
      try {
        child.kill()
      } catch {}
      const timer = setTimeout(() => {
        try {
          rmSync(profileDir, { recursive: true, force: true })
        } catch {}
      }, 1500)
      timer.unref()
    }
    const fail = (error) => {
      if (settled) return
      cleanup()
      reject(error instanceof TodeskError ? error : new TodeskError(String(error?.message || error), { status: 502 }))
    }

    if (signal) {
      if (signal.aborted) return fail(new TodeskError("已取消", { status: 499 }))
      signal.addEventListener("abort", () => fail(new TodeskError("已取消", { status: 499 })), { once: true })
    }

    child.on("error", (error) => fail(new TodeskError(`浏览器启动失败：${error?.message || error}`, { status: 500 })))
    child.stderr.on("data", (chunk) => {
      stderrChunks.push(String(chunk))
      const text = stderrChunks.join("")
      if (!wsUrl) {
        const parsed = parseDevToolsUrl(text)
        if (parsed) wsUrl = parsed
      }
    })
    child.on("exit", (code) => {
      if (settled) return
      if (!wsUrl) fail(new TodeskError(`浏览器没起来（退出码 ${code ?? "?"}）。换 Chrome/Edge 再试，或改用其它登录方式。`, { status: 500 }))
    })

    const startedAt = Date.now()
    const poll = async () => {
      if (settled) return
      if (!wsUrl) {
        if (Date.now() - startedAt > 20000) {
          return fail(new TodeskError("浏览器调试端口 20 秒内没就绪。换 Chrome/Edge 再试。", { status: 500 }))
        }
        return setTimeout(poll, 500)
      }
      if (!cdp) {
        try {
          cdp = await connectCdp(wsUrl)
          await cdp.send("Page.enable")
          await cdp.send("Page.navigate", { url })
        } catch (error) {
          return fail(new TodeskError(`CDP 就绪失败：${error?.message || error}`, { status: 500 }))
        }
        return setTimeout(poll, 800)
      }

      try {
        const expression = `JSON.stringify({t:localStorage.getItem("${tokenKey}")||"",r:localStorage.getItem("${refreshKey}")||""})`
        const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true })
        const value = result?.result?.value
        if (typeof value === "string") {
          const parsed = JSON.parse(value)
          if (parsed?.t) {
            cleanup()
            return resolve({ token: parsed.t, refreshToken: parsed.r || "" })
          }
        }
      } catch {
        // 页面在跳转/上下文切换，继续等
      }

      if (Date.now() - startedAt > timeoutMs) {
        return fail(new TodeskError(
          `等了 ${Math.round(timeoutMs / 1000)} 秒没等到登录态。确认已在打开的窗口里登录成功（手机号 / 微信扫码都行），再点一次登录。`,
          { status: 504 },
        ))
      }
      setTimeout(poll, pollMs)
    }
    poll()
  })
}
