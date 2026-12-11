// 隔离浏览器 + CDP：打开 uc.todeskai.com 登录页（有微信扫码 / 手机号 / 密码全部入口），
// 用户在里面登录，插件轮询 localStorage 的 `ToDesk-Token` / `Refresh-Token`，拿到即收工。
//
// marvis 同款思路：一次性 user-data-dir，不碰日常浏览器；有头窗口，不传自动化标记，
// `navigator.webdriver` 会保持正常值；窗口关掉后临时 profile 删除。

import { spawn, execFile } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { TodeskError } from "./errors.mjs"

const execFileAsync = promisify(execFile)

export const UC_LOGIN_PAGE = "https://uc.todeskai.com/login"

/**
 * 启动参数。⚠ 两条必须项（magpie 环境实测）：
 *   1. `--proxy-server=direct://` + bypass=*：magpie 进程带全局 HTTP_PROXY，
 *      Chrome 继承后拿代理去连登录页/调试端口，直接退出（退出码 0）。
 *   2. `--remote-allow-origins=*`：新版 Chrome 的 CDP 跨域限制，不加连不上 page target。
 * 参考 magpie-mCloud 插件的 src/cdp-login.mjs（同环境已跑通）。
 */
export function launchArguments({ profile, url = UC_LOGIN_PAGE, proxyServer = "" } = {}) {
  const args = [
    `--user-data-dir=${profile}`,
    "--remote-debugging-port=0",
    "--remote-allow-origins=*",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-popup-blocking",
    "--disable-blink-features=AutomationControlled",
    "--lang=zh-CN",
    "--new-window",
  ]
  if (proxyServer) {
    args.push(`--proxy-server=${proxyServer}`)
    args.push("--proxy-bypass-list=127.0.0.1;localhost")
  } else {
    args.push("--proxy-server=direct://")
    args.push("--proxy-bypass-list=*")
  }
  args.push("--disable-features=Translate")
  args.push(url)
  return args
}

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

// ⚠ 异步 + 缓存：注册表查询以前用 execFileSync（7 个浏览器 × 3 个 hive × 8s 超时），
//   最坏能把 magpie 事件循环冻住近三分钟（GUI 一起假死）。常见路径命中就根本不查注册表。
let browserCache = null

export async function findBrowser(env = process.env) {
  if (browserCache !== null) return browserCache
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
  const common = tryPaths(candidates)
  if (common) {
    browserCache = common
    return common
  }
  for (const name of CANDIDATE_EXES) {
    const fromRegistry = await registryPath(name)
    if (fromRegistry) {
      browserCache = fromRegistry
      return fromRegistry
    }
  }
  // 空结果不缓存：用户后装浏览器不该需要重载插件才找得到（第六轮 P3-4）
  return ""
}

async function registryPath(exeName) {
  const hiveRoots = [
    `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
    `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
    `HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
  ]
  for (const hive of hiveRoots) {
    try {
      const { stdout } = await execFileAsync("reg", ["query", hive, "/ve"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 4000,
      })
      const match = /REG_SZ\s+(\S.*)/.exec(stdout)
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
export async function findPageTarget(httpEndpoint, { timeoutMs = 15000, urlPrefix = "http", signal } = {}) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (signal?.aborted) return ""
    try {
      // 单次 fetch 自带超时：端点 accept 但不回应时，裸 fetch 会挂到 undici headersTimeout（~300s），
      // 外圈 deadline 检查走不到，登录 callback 假死（第三轮只修了 CDP 段，漏了这段 HTTP）。
      const remaining = Math.max(200, timeoutMs - (Date.now() - startedAt))
      const signalOptions = signal ? { signal } : {}
      const response = await fetch(`${httpEndpoint}/json/list`, { ...signalOptions, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(Math.min(2000, remaining))]) : AbortSignal.timeout(Math.min(2000, remaining)) })
      const list = await response.json()
      const pages = (Array.isArray(list) ? list : []).filter(
        (entry) => entry?.type === "page" && String(entry.url || "").startsWith(urlPrefix) && entry.webSocketDebuggerUrl,
      )
      const preferred = pages.find((entry) => String(entry.url).includes("uc.todeskai.com")) || pages[0]
      if (preferred) return preferred.webSocketDebuggerUrl
    } catch {
      // 端口还没起好，继续等
    }
    if (signal?.aborted) return ""
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  return ""
}

let cdpSeq = 0

/** 最简 CDP 客户端：连上后发 method/params，按 id 对回应 */
export async function connectCdp(wsUrl, { timeoutMs = 15000 } = {}) {
  const socket = new WebSocket(wsUrl)
  const pending = new Map()
  let closed = false
  let opened = false
  let rejectOpen = null
  // close/error 监听必须在 await open **之前**挂：open+close 同 tick 到达时
  // 后挂的监听会错过 close，send 白等满 15s（第四轮探针实测）。
  let openTimer = null
  const rejectAll = (error) => {
    closed = true
    clearTimeout(openTimer)
    if (!opened) rejectOpen?.(error)
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    pending.clear()
  }
  const openPromise = new Promise((resolve, reject) => {
    rejectOpen = reject
    socket.addEventListener("open", () => {
      if (closed) return // 超时后晚到的 open 不能再把半开连接复活（第九轮 P1）
      opened = true
      clearTimeout(openTimer)
      resolve()
    }, { once: true })
  })
  openTimer = setTimeout(() => {
    // ⚠ 握手超时不能只 reject promise：半开 socket 继续占着 fd，晚到的 open 还会把
    // readyState 翻成 1，调用方却已经收到失败 → 连接泄漏且状态自相矛盾（第九轮 P1）。
    rejectAll(new Error(`CDP 握手超时（${timeoutMs}ms）`))
    try {
      socket.close()
    } catch {
      // ignore
    }
  }, timeoutMs)
  socket.addEventListener("close", () => rejectAll(new Error("CDP 连接已关闭")))
  socket.addEventListener("error", () => rejectAll(new Error("CDP 连接出错")))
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
      clearTimeout(entry.timer)
      if (frame.error) entry.reject(new Error(frame.error.message || "CDP 调用失败"))
      else entry.resolve(frame.result || {})
    }
  })
  await openPromise

  return {
    get closed() {
      return closed
    },
    async send(method, params = {}) {
      // 关窗后再 send：undici 会静默丢帧，白等满 15s；直接拒，让 poll 立刻知道窗口没了
      if (closed || socket.readyState !== 1) {
        throw new Error("CDP 连接已关闭（浏览器窗口可能已关掉）")
      }
      const id = ++cdpSeq
      socket.send(JSON.stringify({ id, method, params }))
      return new Promise((resolve, reject) => {
        // 每调用自带超时：页面崩溃/跳转时 evaluate 可能永不回应
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP ${method} 超时（15s）`))
        }, 15000)
        pending.set(id, { resolve, reject, timer })
      })
    },
    close() {
      try {
        socket.close()
      } catch {
        // ignore
      }
    },
    // 关闭竞态用：graceTimer 先赢时主动清掉在途 send 的 15s timer/pending，
    // 否则短命 CLI 会被残留定时器吊住、pending 永远不 settle（第九轮 P2）。
    abortPending() {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(new Error("CDP 连接已关闭"))
      }
      pending.clear()
    },
  }
}

/**
 * 打开隔离浏览器 → 等用户登录 → 轮询 localStorage 直到拿到令牌。
 * @returns {Promise<{token: string, refreshToken: string, keys: string[]}>}
 */
export async function openLoginAndReadToken({
  url = UC_LOGIN_PAGE,
  // ⚠ uc.todeskai.com 存的是 `ToDesk-Token`，而 ToDesk AI 客户端存的是 `ToDesk-Token-AI`。
  //   两套键名都要认，否则会「拿到了 token 却丢了 refresh_token」，过期只能重新登录。
  tokenKey = "ToDesk-Token",
  tokenKeys = ["ToDesk-Token", "ToDesk-Token-AI"],
  refreshKey = "Refresh-Token",
  refreshKeys = ["Refresh-Token", "Refresh-Token-AI"],
  pollMs = 2000,
  timeoutMs = 300000,
  signal,
  browserPath = "",
} = {}) {
  // findBrowser 是 async：默认参数里直接调会拿到 Promise（truthy），spawn 必炸。
  if (!browserPath) browserPath = await findBrowser()
  if (!browserPath) {
    throw new TodeskError(
      "没找到 Chrome / Edge。装一个 Chromium 内核浏览器，或改用「手机号 + 密码」／「粘贴访问令牌」。",
      { status: 500 },
    )
  }

  const profileDir = mkdtempSync(join(tmpdir(), "magpie-todeskai-browser-"))
  // ⚠ 必须强制直连：magpie 进程带全局 HTTP_PROXY/HTTPS_PROXY，Chrome 继承后会拿代理
  //   去连 127.0.0.1 的调试端口/登录页，启动即退（实测退出码 0）。mCloud 插件同款做法。
  const launchArgs = launchArguments({ profile: profileDir, url })

  // 清掉继承来的代理变量（Chrome 也会读 env），双保险
  const childEnv = { ...process.env }
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    delete childEnv[name]
  }
  let child
  try {
    child = spawn(browserPath, launchArgs, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: childEnv })
  } catch (error) {
    // spawn 同步抛（路径不是字符串/ENOENT 某些形状）时走不到 cleanup，profile 目录会泄漏
    try {
      rmSync(profileDir, { recursive: true, force: true })
    } catch {}
    throw new TodeskError(`浏览器启动失败：${error?.message || error}`, { status: 500 })
  }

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
    let activePortTimer = null
    let pollTimer = null
    let onAbortSignal = null
    const stderrChunks = []
    let lastSeen = { keys: [], title: "", href: "", exitCode: "" }

    // 先礼后兵：CDP Browser.close 让**真实浏览器进程**整体退出。child.kill 只杀 spawn 到的
    // launcher（Windows 上它常已先退），真实浏览器还活着时 rmSync 必 EBUSY → profile 泄漏 +
    // 孤儿浏览器进程（2026-12-06 实测留下 4 个 magpie-todeskai-browser-* 目录，第七轮 L-4）。
    const sendBrowserClose = () => {
      try {
        if (cdp && !cdp.closed) {
          cdp.send("Browser.close").catch(() => {})
          return true
        }
      } catch {}
      return false
    }
    const closeBrowserGracefully = async () => {
      if (!cdp || cdp.closed) return
      // 赛跑定时器赢定后要清：不清的话短命进程白活 ≤2.5s（与第七轮 L-1 同类）
      let graceTimer = null
      const closePromise = cdp.send("Browser.close").catch(() => {})
      try {
        await Promise.race([
          closePromise,
          new Promise((resolve) => {
            graceTimer = setTimeout(resolve, 2500)
          }),
        ])
      } catch {}
      clearTimeout(graceTimer)
      // graceTimer 先赢时 closePromise 还挂着 15s timer/pending，主动收掉（第九轮 P2）
      cdp.abortPending()
    }

    const cleanup = (keepAlive = false) => {
      settled = true
      // spawn 失败只发 error 不发 exit：靠 exit 清 interval 会永久泄漏（长驻宿主里每 200ms 读一次文件）
      if (activePortTimer) clearInterval(activePortTimer)
      // poll 链的 setTimeout 也要清：不清的话收尾后还会白醒一次（最长 pollMs），短命进程多活 2s
      if (pollTimer) clearTimeout(pollTimer)
      if (onAbortSignal) signal?.removeEventListener?.("abort", onAbortSignal)
      // 失败路尽力发 Browser.close（成功路已在 cleanup 前 await 过）；发不出去才直接关 socket
      if (!sendBrowserClose()) {
        try {
          cdp?.close()
        } catch {}
      }
      try {
        child.kill()
      } catch {}
      // 先同步试删：浏览器已退时立刻干净；还握着文件才落延迟重试
      try {
        rmSync(profileDir, { recursive: true, force: true })
      } catch {
        const timer = setTimeout(() => {
          try {
            rmSync(profileDir, { recursive: true, force: true })
          } catch {}
        }, 1500)
        // 失败路保持引用：短命进程（CLI / node --test）1500ms 前就退出会泄漏 profile
        if (!keepAlive) timer.unref()
      }
    }
    const fail = (error) => {
      if (settled) return
      cleanup(true)
      reject(error instanceof TodeskError ? error : new TodeskError(String(error?.message || error), { status: 502 }))
    }

    if (signal) {
      if (signal.aborted) return fail(new TodeskError("已取消", { status: 499 }))
      onAbortSignal = () => fail(new TodeskError("已取消", { status: 499 }))
      signal.addEventListener("abort", onAbortSignal, { once: true })
    }

    child.on("error", (error) => fail(new TodeskError(`浏览器启动失败：${error?.message || error}`, { status: 500 })))
    // 主路径：profile 里的 DevToolsActivePort；兜底：stdout/stderr 里的 "DevTools listening on"
    const capture = (chunk) => {
      stderrChunks.push(String(chunk))
      if (!browserWs) browserWs = parseDevToolsUrl(stderrChunks.join(""))
    }
    child.stdout?.on("data", capture)
    child.stderr?.on("data", capture)
    activePortTimer = setInterval(() => {
      if (browserWs || settled) return
      const fromFile = readDevToolsActivePort(profileDir)
      if (fromFile) browserWs = fromFile
    }, 200)
    activePortTimer.unref?.()
    const stopActivePortWatch = () => clearInterval(activePortTimer)
    child.on("exit", stopActivePortWatch)
    // ⚠ Chrome 在 Windows 上常有一个 launcher 父进程先退出（code 0），真正的浏览器
    //   还在跑。不能一看到 exit 就判失败——否则用户明明登录了，轮询早被停掉了。
    //   这里只记下来；真正的判据是「能不能读到 DevTools 端口 / localStorage」，超时才算失败。
    let childExited = false
    child.on("exit", (code) => {
      childExited = true
      if (!settled && !browserWs) {
        // 再读一次文件（可能刚好在 exit 前后写完）
        const fromFile = readDevToolsActivePort(profileDir)
        if (fromFile) browserWs = fromFile
      }
      if (!settled) {
        lastSeen.exitCode = code ?? "?"
      }
    })

    const startedAt = Date.now()

    const poll = async () => {
      if (settled) return

      // 1) 等 DevTools 端口（父进程已退出就再读一次文件，不因 exit 判失败）
      if (!browserWs) {
        const fromFile = readDevToolsActivePort(profileDir)
        if (fromFile) browserWs = fromFile
      }
      if (!browserWs) {
        // 父进程退出且 25 秒内都没有端口文件 → 真的没起来（代理/权限/浏览器本身）
        if (Date.now() - startedAt > (childExited ? 25000 : 20000)) {
          const hint = lastSeen.exitCode !== "" ? `（浏览器进程退出码 ${lastSeen.exitCode}）` : ""
          return fail(
            new TodeskError(
              `浏览器调试端口没就绪${hint}。多半是全局代理干扰或浏览器被策略拦了。` +
                `可在 magpie 插件选项里关掉代理，或直接用「手机号 + 密码」登录。`,
              { status: 500 },
            ),
          )
        }
        pollTimer = setTimeout(poll, 400); return
      }

      // 2) 找 page target 并连上（连 browser target 拿不到 Runtime.evaluate）
      if (!cdp) {
        const pageWs = await findPageTarget(httpEndpointOf(browserWs), { signal })
        // 取消可能落在 findPageTarget 在途时：cleanup 先跑（那时 cdp 还是 null），
        // 这里不复查就会给 cdp 赋一个再也没人关的连接（第七轮 L7-3 孤儿连接实证）
        if (settled) return
        if (!pageWs) {
          if (Date.now() - startedAt > 25000) {
            return fail(new TodeskError("浏览器里没找到页面 target（调试端口起来了但页面没加载）。重试一次，或改用其它登录方式。", { status: 500 }))
          }
          pollTimer = setTimeout(poll, 500); return
        }
        try {
          cdp = await connectCdp(pageWs)
        } catch (error) {
          return fail(new TodeskError(`CDP 连接失败：${error?.message || error}`, { status: 500 }))
        }
        if (settled) {
          try {
            cdp?.close()
          } catch {}
          return
        }
        pollTimer = setTimeout(poll, 800); return
      }

      // 3) 轮询 localStorage
      try {
        const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true })
        if (settled) return
        const value = result?.result?.value
        if (typeof value === "string") {
          const snapshot = JSON.parse(value)
          const entries = Array.isArray(snapshot?.keys) ? snapshot.keys : []
          lastSeen = { keys: entries.map(([key]) => key), title: snapshot?.title || "", href: snapshot?.href || "" }

          const exactToken = entries.find(([key]) => tokenKeys.includes(key))?.[1] || entries.find(([key]) => key === tokenKey)?.[1] || ""
          const exactRefresh =
            entries.find(([key]) => refreshKeys.includes(key))?.[1] || entries.find(([key]) => key === refreshKey)?.[1] || ""
          const looseToken =
            entries.find(([key, val]) => /token/i.test(key) && String(val).length >= 20 && !/refresh/i.test(key))?.[1] || ""
          const looseRefresh =
            entries.find(([key, val]) => /refresh/i.test(key) && String(val).length >= 20)?.[1] || ""

          const token = exactToken || looseToken
          if (token) {
            // 成功路必须等真实浏览器退出再删 profile：fire-and-forget 的话 rmSync 撞 EBUSY，
            // 1.5s 重试定时器又是 unref 的，短命进程先退出 → 目录照样泄漏（第七轮 L-4）
            await closeBrowserGracefully()
            if (settled) return
            cleanup()
            // ⚠ 这里是在 new Promise 的执行器里，用 return 值会被丢掉；必须 resolve
            return resolve({ token, refreshToken: exactRefresh || looseRefresh, keys: lastSeen.keys })
          }
        }
      } catch (error) {
        // 窗口被用户关掉：立刻报「窗口已关闭」，别每轮白等 15s 拖到 300s 超时。
        // CLOSING 但 close 事件未到时 closed 仍 false，send 闸的「连接已关闭」错误也算关窗。
        if (cdp?.closed || /连接已关闭/.test(String(error?.message || ""))) {
          return fail(new TodeskError("浏览器窗口已关闭，没读到登录态。再点一次登录会重新弹窗。", { status: 499 }))
        }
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
      pollTimer = setTimeout(poll, pollMs)
    }

    poll()
  })
}
