// 隔离浏览器 + CDP：打开 uc.todeskai.com 登录页（有微信扫码 / 手机号 / 密码全部入口），
// 用户在里面登录，插件轮询 localStorage 的 `ToDesk-Token` / `Refresh-Token`，拿到即收工。
//
// marvis 同款思路：一次性 user-data-dir，不碰日常浏览器；有头窗口，不传自动化标记，
// `navigator.webdriver` 会保持正常值；窗口关掉后临时 profile 删除。

import { spawn, execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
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

/** ws://127.0.0.1:PORT/devtools/browser/<id> → http://127.0.0.1:PORT */
export function httpEndpointOf(wsUrl) {
  try {
    const url = new URL(wsUrl)
    return `${url.protocol === "wss:" ? "https" : "http"}://${url.host}`
  } catch {
    return ""
  }
}

/**
 * 从 profile 目录的 `DevToolsActivePort` 读出真实端口。
 * ⚠ `--remote-debugging-port=0` 时 Chrome 不一定把 "DevTools listening on" 打到 stderr，
 *   但一定会写这个文件：第一行端口，第二行 browser ws 路径。
 */
export function readDevToolsActivePort(profileDir) {
  try {
    const text = readFileSync(join(profileDir, "DevToolsActivePort"), "utf8")
    const [portLine, wsPath] = text.split(/\r?\n/)
    const port = Number(String(portLine || "").trim())
    if (!Number.isFinite(port) || port <= 0) return ""
    const path = String(wsPath || "").trim()
    return `ws://127.0.0.1:${port}${path.startsWith("/") ? path : `/devtools/browser${path ? `/${path}` : ""}`}`
  } catch {
    return ""
  }
}

/**
 * 取页面级 target 的 ws 地址。
 * ⚠ 必须连 **page** target：`Runtime.evaluate` / `Page.*` 在 browser target 上不存在，
 *   连错了只会一直报 "wasn't found"，然后轮询到超时（0.3.0 的坑）。
 */
export async function findPageTarget(httpEndpoint, { timeoutMs = 15000, urlPrefix = "http" } = {}) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(`${httpEndpoint}/json/list`)
      const list = await response.json()
      const pages = (Array.isArray(list) ? list : []).filter(
        (entry) => entry?.type === "page" && String(entry.url || "").startsWith(urlPrefix) && entry.webSocketDebuggerUrl,
      )
      const preferred = pages.find((entry) => String(entry.url).includes("uc.todeskai.com")) || pages[0]
      if (preferred) return preferred.webSocketDebuggerUrl
    } catch {
      // 端口还没起好，继续等
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  return ""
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
 * @returns {Promise<{token: string, refreshToken: string, keys: string[]}>}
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

  const child = spawn(browserPath, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })

  const expression = `(() => {
    const out = { title: document.title || "", href: location.href, ready: document.readyState, keys: [] };
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        const v = String(localStorage.getItem(k) || "");
        if (/token/i.test(k) || v.length >= 32) out.keys.push([k, v]);
      }
    } catch (error) { out.error = String(error && error.message || error); }
    return JSON.stringify(out);
  })()`

  return new Promise((resolve, reject) => {
    let settled = false
    let browserWs = ""
    let cdp = null
    const stderrChunks = []
    let lastSeen = { keys: [], title: "", href: "" }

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
    // 主路径：profile 里的 DevToolsActivePort；兜底：stdout/stderr 里的 "DevTools listening on"
    const capture = (chunk) => {
      stderrChunks.push(String(chunk))
      if (!browserWs) browserWs = parseDevToolsUrl(stderrChunks.join(""))
    }
    child.stdout?.on("data", capture)
    child.stderr?.on("data", capture)
    const activePortTimer = setInterval(() => {
      if (browserWs || settled) return
      const fromFile = readDevToolsActivePort(profileDir)
      if (fromFile) browserWs = fromFile
    }, 200)
    activePortTimer.unref?.()
    const stopActivePortWatch = () => clearInterval(activePortTimer)
    child.on("exit", stopActivePortWatch)
    child.on("exit", (code) => {
      if (settled) return
      if (!browserWs) fail(new TodeskError(`浏览器没起来（退出码 ${code ?? "?"}）。换 Chrome/Edge 再试，或改用其它登录方式。`, { status: 500 }))
    })

    const startedAt = Date.now()

    const poll = async () => {
      if (settled) return

      // 1) 等 DevTools 端口
      if (!browserWs) {
        if (Date.now() - startedAt > 20000) {
          return fail(new TodeskError("浏览器调试端口 20 秒内没就绪。换 Chrome/Edge 再试。", { status: 500 }))
        }
        return setTimeout(poll, 400)
      }

      // 2) 找 page target 并连上（连 browser target 拿不到 Runtime.evaluate）
      if (!cdp) {
        const pageWs = await findPageTarget(httpEndpointOf(browserWs))
        if (!pageWs) {
          if (Date.now() - startedAt > 25000) {
            return fail(new TodeskError("浏览器里没找到页面 target（调试端口起来了但页面没加载）。重试一次，或改用其它登录方式。", { status: 500 }))
          }
          return setTimeout(poll, 500)
        }
        try {
          cdp = await connectCdp(pageWs)
        } catch (error) {
          return fail(new TodeskError(`CDP 连接失败：${error?.message || error}`, { status: 500 }))
        }
        return setTimeout(poll, 800)
      }

      // 3) 轮询 localStorage
      try {
        const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true })
        const value = result?.result?.value
        if (typeof value === "string") {
          const snapshot = JSON.parse(value)
          const entries = Array.isArray(snapshot?.keys) ? snapshot.keys : []
          lastSeen = { keys: entries.map(([key]) => key), title: snapshot?.title || "", href: snapshot?.href || "" }

          const exactToken = entries.find(([key]) => key === tokenKey)?.[1] || ""
          const exactRefresh = entries.find(([key]) => key === refreshKey)?.[1] || ""
          const looseToken =
            entries.find(([key, val]) => /token/i.test(key) && String(val).length >= 20 && !/refresh/i.test(key))?.[1] || ""

          const token = exactToken || looseToken
          if (token) {
            cleanup()
            return resolve({ token, refreshToken: exactRefresh, keys: lastSeen.keys })
          }
        }
      } catch {
        // 页面跳转 / 上下文切换时 evaluate 会失败，继续等
      }

      if (Date.now() - startedAt > timeoutMs) {
        const seen = lastSeen.keys.length ? `窗口里 localStorage 现有键：${lastSeen.keys.join("、")}` : "窗口里 localStorage 还是空的"
        return fail(
          new TodeskError(
            `等了 ${Math.round(timeoutMs / 1000)} 秒没读到登录态（${seen}）。确认已在这个窗口登录成功（页面应显示个人中心），再点一次登录。`,
            { status: 504 },
          ),
        )
      }
      setTimeout(poll, pollMs)
    }

    poll()
  })
}
