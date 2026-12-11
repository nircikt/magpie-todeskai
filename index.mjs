// magpie-todeskai —— ToDesk AI（todeskai.com）反代插件。
//
// 这个文件只做装配，实现都在 src/：
//   ① config           声明 provider 与静态模型表
//   ② auth.methods     粘贴访问令牌 → 校验（/aiApi/user/get）
//   ③ auth.loader      /models（在线目录）+ /chat/completions（OpenClaw 网关转发）
//   ④ auth.usage       积分 / 额度窗口
//   ⑤ provider.models  在线模型目录，取不到就回落官网内置表
//
// ⚠ 入口只导出两个符号：TodeskPlugin 与 _internal。多一个函数 magpie 会当成第二个插件。

import { readFileSync } from "node:fs"
import { AI_API, PROVIDER, PROVIDER_NAME, siteSnapshot } from "./src/context.mjs"
import { exchangeAiApiToken, fetchAvailableModels, fetchUser, refreshAccessToken, ucPasswordLogin } from "./src/api.mjs"
import { findBrowser, openLoginAndReadToken } from "./src/browser.mjs"
import { clientLoginAvailable, findClientExecutable, importFromClient, readFromClientDisk, waitForClientToken } from "./src/client.mjs"
import { accountLabel, isExpired, maskToken, normalizeCredential } from "./src/credential.mjs"
import { runOpenClawChat, sessionKeyFor, textOfChatEvent } from "./src/chat.mjs"
import { CODES, errorResponse, isAuthFailure, isAuthMessage, jsonError, notImplemented, signInRequired, TodeskError } from "./src/errors.mjs"
import { configureHttp } from "./src/http.mjs"
import { exposedId, fallbackModels, fromAvailableModels, modelListOf, upstreamIdOf } from "./src/models.mjs"
import { accountLoginToAiApi, parsePastedLogin, resolveLoginState } from "./src/session.mjs"
import { findNonTextPart } from "./src/messages.mjs"
import { flagOf, optionsOf } from "./src/options.mjs"
import { readUsage } from "./src/usage.mjs"
import { autoRunAll } from "./src/automation.mjs"
import { claimDaily, claimSignIn, isAlreadyClaimedMessage } from "./src/tasks.mjs"

const PROVIDER_SDK = "@ai-sdk/openai-compatible"

// 图标优先用 package.json 里的内联 SVG（离线也能显示），读不到才退回官网 favicon
const PROVIDER_ICON = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
    const icon = pkg?.magpie?.icon
    if (typeof icon === "string" && icon.startsWith("data:image/")) return icon
  } catch {
    // 读不到就用远程图标
  }
  return "https://www.todeskai.com/favicon.svg"
})()

/** JWT 的 exp（秒）→ 毫秒时间戳；读不到就 0（magpie 视为不限期） */
function tokenExpiryMs(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"))
    const exp = Number(payload?.exp)
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
  } catch {
    return 0
  }
}

/** 磁盘令牌是否比内存更新：exp 更晚才算；两边都读不出 exp（不透明令牌）时无法比新旧，
 *  交给身份闸 + resolveLoginState 校验后跟随（第四轮写成严格 > 会让不透明令牌永远不跟随）。 */
function shouldFollowDisk(diskExp, currentExp) {
  if (diskExp === 0 && currentExp === 0) return true
  return diskExp > currentExp
}

/** 跟随磁盘的两道闸拆成纯函数（零副作用，可在 resolve/轮换之前先判新旧）。
 *  身份闸收紧：两边 uid 都已知且相等才跟随；缺任一边就拒（防跨账号静默换凭据）。 */
function diskFollowDecision({ metaUid, diskUid, diskExp, currentExp }) {
  const meta = metaUid != null && metaUid !== "" ? String(metaUid) : ""
  const disk = diskUid != null && diskUid !== "" ? String(diskUid) : ""
  return {
    newer: shouldFollowDisk(diskExp, currentExp),
    sameAccount: Boolean(meta) && Boolean(disk) && meta === disk,
  }
}

/** 只有这些才算「令牌真的不能用了」；网络/5xx/模型级 403 不该把账号标成已退出（实现在 errors.mjs，WS 路共用） */

function credentialOf(auth) {
  // ⚠ 不要认 auth.refresh：refresh_token 不是 access token，拿去打上游必然 401，
  //   然后账号会被标成「已退出登录」（magpie 会把 401 当成登录失效）。
  const raw =
    typeof auth === "string"
      ? auth
      : auth?.key || auth?.access || auth?.token || ""
  if (!raw) {
    return {
      ok: false,
      response: signInRequired("还没有登录 ToDesk AI：添加账号，粘贴客户端里的访问令牌（README「取令牌」）"),
    }
  }
  const normalized = normalizeCredential(raw)
  if (!normalized.ok) return { ok: false, response: signInRequired(normalized.message) }
  if (isExpired(normalized.credential)) {
    return {
      ok: false,
      response: jsonError(
        401,
        `令牌已在 ${normalized.credential.expiresAt} 过期：重新登录客户端，粘一条新令牌（不用重启 magpie）`,
        CODES.sessionExpired,
        "authentication_error",
      ),
    }
  }
  return { ok: true, credential: normalized.credential }
}

// 目录缓存：成功 10 分钟 / 失败 30 秒 + inflight 去重（以前每次 /models 都直打上游）。
// 按账号键控：多账号的 selectable 目录可能不同，inflight 共享会把 A 的目录串给 B。
const CATALOG_TTL_MS = 10 * 60_000
const CATALOG_FAIL_TTL_MS = 30_000
const catalogCache = new Map()
const catalogInflight = new Map()

async function catalogFor(token) {
  const now = Date.now()
  const cached = catalogCache.get(token)
  if (cached && now - cached.at < (cached.failed ? CATALOG_FAIL_TTL_MS : CATALOG_TTL_MS)) {
    return cached.catalog
  }
  const running = catalogInflight.get(token)
  if (running) return running
  const task = (async () => {
    try {
      // ⚠ 不挂调用方的 abort signal：caller 取消会把「取消」误记成「目录接口挂了」，
      //   污染 30s 失败缓存，期间 live 独有模型全被误 404。目录拉取用自己的超时。
      const payload = await fetchAvailableModels({ token, signal: AbortSignal.timeout(15000) })
      const live = fromAvailableModels(payload)
      if (Object.keys(live).length) {
        catalogCache.set(token, { at: Date.now(), catalog: live, failed: false })
        pruneCatalogCache()
        return live
      }
    } catch (error) {
      // 取消/超时不写失败缓存（接口可能是好的）；真错误才缓存 30s。
      // ⚠ http 层把外部 signal abort 转成 TodeskError(499/aborted)，名字不再是 AbortError：
      //   只认 name 会让 15s 超时污染失败缓存，期间 live 独有模型全误 404。
      if (
        error?.name === "AbortError" ||
        error?.name === "TimeoutError" ||
        error?.code === "aborted" ||
        error?.status === 499 ||
        error?.status === 504
      ) {
        return fallbackModels()
      }
    }
    const fallback = fallbackModels()
    catalogCache.set(token, { at: Date.now(), catalog: fallback, failed: true })
    pruneCatalogCache()
    return fallback
  })()
  catalogInflight.set(token, task)
  try {
    return await task
  } finally {
    catalogInflight.delete(token)
  }
}

// 令牌每次 refresh 都轮换：Map 不设上限会在长驻宿主里无界增长（每条含整份目录）
function pruneCatalogCache() {
  const now = Date.now()
  for (const [key, entry] of catalogCache) {
    if (now - entry.at > CATALOG_TTL_MS) catalogCache.delete(key)
  }
  if (catalogCache.size > 64) {
    const oldest = [...catalogCache.entries()].sort((a, b) => a[1].at - b[1].at)
    for (const [key] of oldest.slice(0, catalogCache.size - 64)) catalogCache.delete(key)
  }
}

// 测试隔离口：清目录缓存/inflight（否则上一个用例的失败缓存会污染下一个用例）
function resetCatalogCache() {
  catalogCache.clear()
  catalogInflight.clear()
}

function usageOfText(promptText, completionText, creditDelta = 0) {
  const estimate = (text) => Math.max(1, Math.ceil(String(text || "").length / 2))
  const promptTokens = estimate(promptText)
  const completionTokens = estimate(completionText)
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    // 上游不给 token 数：这三个是 len/2 估算，标明口径，别被当真实计量记账
    tokens_estimated: true,
    // 网关 balance.change 推的真实积分增量（0 = 本轮没收到扣费事件）
    ...(creditDelta ? { credit_delta: creditDelta } : {}),
  }
}

// 登录收口：任何一条登录路拿到的 {token, refreshToken} 都必须先过 /aiApi/user/get 校验
// （过期自动 refresh），通过才返回 success，并把登录态（昵称 / uid / 来源）写进 metadata。
function successFromResolved(resolved, via = "") {
  const label = accountLabel(resolved.user) || maskToken(resolved.token)
  return {
    type: "success",
    key: resolved.token,
    // ⚠ 必须给 magpie 一个 refresh 字段，它才会在 401 时调 auth.refresh 续期；
    //   缺了它账号一过期就只能重新登录（marvis 插件的实测结论）。
    ...(resolved.refreshToken ? { refresh: resolved.refreshToken } : {}),
    accountId: label,
    ...(resolved.user?.uid != null ? { uid: String(resolved.user.uid) } : {}),
    // JWT 的真实 exp 要给宿主：refreshLead 靠它提前排程续期，缺了只能等 401（第六轮 P1-2）
    ...(tokenExpiryMs(resolved.token) ? { expires: tokenExpiryMs(resolved.token) } : {}),
    metadata: {
      kind: "todesk-ai-token",
      label,
      state: "verified",
      // uid 必须进 metadata：磁盘跟随的身份闸读 meta.uid，只放顶层会让路①对所有新登录账号恒拒
      ...(resolved.user?.uid != null ? { uid: String(resolved.user.uid) } : {}),
      ...(resolved.refreshToken ? { refreshToken: resolved.refreshToken } : {}),
      ...(resolved.note ? { note: resolved.note } : {}),
      ...(via ? { loginVia: via } : {}),
    },
  }
}

async function completeLogin(found, note = "") {
  const resolved = await resolveLoginState({ token: found.token, refreshToken: found.refreshToken })
  if (!resolved.ok) {
    return { type: "failed", error: resolved.error }
  }
  return successFromResolved(resolved, note)
}

export const TodeskPlugin = async (context = {}, pluginOptions) => {
  const rawOptions = pluginOptions && typeof pluginOptions === "object" ? pluginOptions : {}
  const magpieBridge = context?.magpie
  // 宿主注入的 fetch 优先（Bun 宿主启动时固化了代理/CA 环境，插件自己用全局 fetch 会绕开）。
  // ⚠ 没注入时不要 configureHttp({fetch:undefined})：那会把测试/前一次装配的 stub 清成 null，
  //   离线用例偷偷真出网（第五轮实测 round3/round4 多处 globalFetchHits=1）。
  const injectedFetch = context?.fetch ?? pluginOptions?.fetch
  if (injectedFetch) configureHttp({ fetch: injectedFetch })

  return {
    async config(providerConfig) {
      providerConfig.provider ??= {}
      providerConfig.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: PROVIDER_SDK,
        api: AI_API,
        models: fallbackModels(),
      }
    },

    auth: {
      provider: PROVIDER,
      icon: PROVIDER_ICON,
      maxConcurrency: 2,
      // 到期前 6 小时就交给宿主续期（auth.refresh 会先跟客户端磁盘、再走 refresh_token）
      refreshLead: 6 * 60 * 60 * 1000,

      // magpie 自动把这些渲染成「插件选项」里的开关（同 magpie-msmoli 的「自动喜欢」）。
      // 选项值由 magpie 传进插件函数第二个参数（pluginOptions[key]）。
      options: [
        {
          key: "auto_daily_signin",
          label: "自动签到领积分",
          description:
            "每日自动签到 + 领取每日积分（当日有效约 200 分）；由 magpie 按时调度，与 magpie 内置签到开关二选一即可。",
          default: true,
        },
        {
          key: "auto_tasks",
          label: "自动任务领积分",
          description:
            "自动完成可自动化的新手任务（上传图片/PDF、累计对话、直接可领任务），完成后在用量卡显示本次加分。",
          default: false,
        },
      ],

      methods: [
        {
          type: "api",
          label: "粘贴访问令牌",
          placeholder: "客户端 localStorage 里的 token，或 Bearer …",
          prompts: [
            {
              type: "password",
              key: "token",
              message: "ToDesk AI 访问令牌",
              placeholder: "eyJ… 或 32 位以上的 token",
              validate: (value) => (normalizeCredential(value).ok ? undefined : "认不出这是令牌：粘 token 本身，别带说明文字"),
            },
          ],
          async authorize(inputs) {
            const pasted = String(inputs?.token || "")
            const normalized = normalizeCredential(pasted)
            if (!normalized.ok) return { type: "failed", error: normalized.message }
            return completeLogin(
              { token: normalized.credential.token, refreshToken: normalized.credential.refreshToken },
              "粘贴访问令牌",
            )
          },
        },
        {
          type: "oauth",
          label: "从本机 ToDesk AI 客户端导入",
          async authorize() {
            let available = false
            try {
              available = await clientLoginAvailable()
            } catch {
              available = false
            }
            return {
              url: "",
              opened: true,
              method: "auto",
              instructions: available
                ? "检测到本机有 ToDesk AI 客户端的登录痕迹，正在读登录态…（先读 WebView2 的 localStorage，读不到会扫客户端进程内存）"
                : "本机没找到 ToDesk AI 客户端。请先安装并登录客户端，或改用「粘贴访问令牌」／「浏览器登录」。",
              async callback() {
                try {
                  const found = await importFromClient()
                  if (!found.token && !found.refreshToken) {
                    throw new Error(
                      "没读到登录态：请先打开 ToDesk AI 客户端并登录一次（客户端开着就行，不用做别的），再回来点登录。",
                    )
                  }
                  return await completeLogin(found, "从本机客户端导入")
                } catch (error) {
                  return { type: "failed", error: String(error?.message || error) }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "浏览器登录（微信扫码 / 手机号）",
          async authorize() {
            let browserPath = ""
            try {
              browserPath = await findBrowser()
            } catch {
              browserPath = ""
            }
            if (!browserPath) {
              return {
                url: "",
                opened: true,
                method: "auto",
                instructions: "本机没找到 Chrome / Edge。改用「手机号 + 密码登录」，或「粘贴访问令牌」。",
                async callback() {
                  return { type: "failed", error: "本机没有 Chromium 内核浏览器，找不到可用的浏览器来登录" }
                },
              }
            }
            return {
              url: "",
              opened: true,
              method: "auto",
              // 不给用户抄代码：点「完成」后插件自己弹一个**独立**浏览器窗口（一次性 profile，
              // 不碰日常浏览器、不留登录痕迹），在里面微信扫码或手机号登录，登录态自动读走。
              instructions:
                "点下面的「完成」后，插件会弹出一个独立的浏览器窗口（不影响你平时用的浏览器，关掉就删）。\n" +
                "在弹出来的窗口里用微信扫码或用手机号登录 uc.todeskai.com，登录成功后插件自动读取登录态，不用复制任何东西。",
              async callback() {
                try {
                  const found = await openLoginAndReadToken({ browserPath })
                  if (!found.token) {
                    return { type: "failed", error: "没读到登录态：请在弹出的窗口里确认已经登录成功" }
                  }
                  const resolved = await accountLoginToAiApi({
                    accountToken: found.token,
                    refreshToken: found.refreshToken,
                  })
                  if (!resolved.ok) return { type: "failed", error: resolved.error }
                  return successFromResolved(resolved, "浏览器扫码登录")
                } catch (error) {
                  return { type: "failed", error: String(error?.message || error) }
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "手机号 + 密码登录",
          prompts: [
            {
              type: "text",
              key: "account",
              message: "手机号",
              placeholder: "11 位手机号",
              validate: (value) =>
                /^1[3-9]\d{9}$/.test(String(value || "").trim()) ? undefined : "填 11 位手机号",
            },
            {
              type: "password",
              key: "password",
              message: "密码",
              placeholder: "ToDesk 账号密码",
            },
          ],
          async authorize(inputs) {
            const account = String(inputs?.account || "").trim()
            const password = String(inputs?.password || "")
            if (!account || !password) return { type: "failed", error: "手机号和密码都要填" }
            try {
              const credential = await ucPasswordLogin({ account, password })
              if (!credential.token) return { type: "failed", error: "登录成功但响应里没有 token" }
              const resolved = await accountLoginToAiApi({
                accountToken: credential.token,
                refreshToken: credential.refreshToken,
              })
              if (!resolved.ok) return { type: "failed", error: resolved.error }
              return successFromResolved(resolved, "手机号+密码")
            } catch (error) {
              const business = String(error?.business || "")
              const hint =
                business === "400010" || business === "400011"
                  ? "账号或密码不对（400010/400011）。也可以先打开 uc.todeskai.com 确认能正常登录。"
                  : ""
              return { type: "failed", error: `${String(error?.message || error)}${hint ? ` ${hint}` : ""}` }
            }
          },
        },
        {
          type: "oauth",
          label: "微信扫码 / 客户端登录（读取 AI 令牌）",
          async authorize() {
            const exe = findClientExecutable()
            const running = await clientLoginAvailable()
            return {
              url: "",
              opened: true,
              method: "auto",
              instructions: running
                ? "已检测到本机 ToDesk AI 客户端的登录态，正在读取 AI 令牌…"
                : exe
                  ? `会打开 ToDesk AI 客户端，请在里面用微信扫码（或手机号）登录。登录成功后插件自动读取 AI 令牌，不用回到浏览器。` +
                    (exe ? `\n客户端：${exe}` : "")
                  : "本机没找到 ToDesk AI 客户端。请先安装并登录客户端，或改用「粘贴访问令牌」。",
              async callback() {
                try {
                  if (exe) {
                    try {
                      const { spawn } = await import("node:child_process")
                      spawn(exe, [], { detached: true, stdio: "ignore", windowsHide: true }).unref()
                    } catch {
                      // 启动失败也继续等——用户可能已经手动开着
                    }
                  }
                  const found = await waitForClientToken({ timeoutMs: 300000 })
                  if (!found.token) {
                    return { type: "failed", error: "没读到 AI 令牌：请在 ToDesk AI 客户端里完成登录。" }
                  }
                  const resolved = await resolveLoginState({ token: found.token, refreshToken: found.refreshToken })
                  if (!resolved.ok) return { type: "failed", error: resolved.error }
                  return successFromResolved(resolved, "微信扫码 / 客户端登录")
                } catch (error) {
                  return { type: "failed", error: String(error?.message || error) }
                }
              },
            }
          },
        },
      ],

      async loader(getAuth) {
        return {
          baseURL: `${AI_API}/v1`,
          apiKey: "",
          async fetch(reqInput, init) {
            const url =
              typeof reqInput === "string"
                ? reqInput
                : reqInput instanceof URL
                  ? reqInput.toString()
                  : reqInput?.url ?? ""
            const pathname = (() => {
              try {
                return new URL(url, AI_API).pathname
              } catch {
                return ""
              }
            })()

            const credentialState = credentialOf(await getAuth())
            if (!credentialState.ok) return credentialState.response
            const { token } = credentialState.credential

            if (/\/models$/.test(pathname)) {
              const catalog = await catalogFor(token)
              return Response.json({ object: "list", data: modelListOf(catalog) })
            }

            if (!/\/chat\/completions$/.test(pathname)) return notImplemented(pathname || url)

            let bodyText = init?.body
            if (bodyText == null && reqInput instanceof Request) bodyText = await reqInput.text()
            if (bodyText instanceof Uint8Array) bodyText = new TextDecoder().decode(bodyText)
            if (typeof bodyText !== "string" || !bodyText.trim()) {
              return jsonError(400, "请求体为空或不是 JSON 字符串", CODES.invalidRequest, "invalid_request_error")
            }
            let body
            try {
              body = JSON.parse(bodyText)
            } catch {
              return jsonError(400, "请求体不是合法 JSON", CODES.invalidRequest, "invalid_request_error")
            }

            // 选项每次请求现读一遍：用户在「插件选项」里改完不用重载插件就生效（settings 是创建时的快照）

            const liveSettings = optionsOf(rawOptions)

            if (liveSettings.chatMode === "off") {
              return jsonError(
                503,
                "chatMode=off：插件只提供模型列表与用量，对话转发被选项关掉了。把 chatMode 改回 openclaw 再试。",
                CODES.notImplemented,
              )
            }

            // OpenAI 兼容语义：省略 stream 默认**非流式**（以前默认流式，非流式客户端拿到 SSE 解析失败）
            const wantsStream = body.stream === true
            const modelId = String(body.model ?? "")
            if (!modelId) {
              return jsonError(
                400,
                "缺少 model 字段：OpenAI 兼容请求必须指定模型（可选 id 见 /v1/models）",
                CODES.invalidRequest,
                "invalid_request_error",
              )
            }

            // ⚠ 图片/文件输入直接说清楚：上游 chat.send 的 message 只收一个字符串，
            //   硬转发只会「贴图成功、模型看不见」——比报错更难查。
            const nonText = findNonTextPart(body.messages)
            if (nonText) {
              return jsonError(
                400,
                `这个通道只收文本：消息里有 ${nonText} 块。ToDesk AI 的网关接口只接受纯文本，` +
                  `请把图片里的内容用文字描述，或去掉附件再发。`,
                CODES.invalidRequest,
                "invalid_request_error",
              )
            }

            const abortController = new AbortController()
            const outerSignal = init?.signal ?? (reqInput instanceof Request ? reqInput.signal : undefined)
            const onOuterAbort = () => abortController.abort()
            if (outerSignal) {
              if (outerSignal.aborted) abortController.abort()
              else outerSignal.addEventListener("abort", onOuterAbort, { once: true })
            }

            // ⚠ 实测：上游 chat.send 对未知模型 id **不拒收**，照跑默认模型并扣默认模型的积分。
            //   客户端拼错模型名会静默烧错模型的钱，所以发送前先对照目录拒掉（裸旧 id 先归一再比）。
            const catalog = await catalogFor(token)
            const catalogKey = catalog[modelId] ? modelId : exposedId(upstreamIdOf(modelId))
            if (!catalog[catalogKey]) {
              // 404 早退不进 runTurn 的 finally：监听器要在这里移除，否则长命 outerSignal
              // 上每发一次未知模型请求就累积一个闭包（第七轮 C7-2，第六轮 P3-6 同款漏点）
              outerSignal?.removeEventListener?.("abort", onOuterAbort)
              return jsonError(
                404,
                `模型 ${modelId} 不在 ToDesk AI 目录里：上游对未知 id 不报错、会照跑默认模型并扣它的积分，` +
                  `所以这里直接拒掉。可选 id 见 /v1/models。`,
                "model_not_found",
                "invalid_request_error",
              )
            }

            // 会话复用：OpenAI 兼容请求里的 user / conversation_id 作为稳定会话键，
            // 同一会话复用 ToDesk 网关的 sessionKey，减少重复建会话和历史重复扣费。
            const sessionHint = String(
              body.user || body.conversation_id || body.conversationId || body.session_id || "",
            ).trim()
            const runTurn = async (hooks) => {
              try {
                return await runOpenClawChat({
                  token,
                  messages: body.messages || [],
                  model: modelId,
                  signal: abortController.signal,
                  timeoutMs: liveSettings.requestTimeoutMs,
                  idleTimeoutMs: liveSettings.idleTimeoutMs,
                  sessionId: sessionHint,
                  maxHistory: liveSettings.maxHistory,
                  ...hooks,
                })
              } finally {
                // 外层 signal 可能比请求长命：不移除监听器会跨请求累积闭包（第六轮 P3-6）
                outerSignal?.removeEventListener?.("abort", onOuterAbort)
              }
            }

            if (!wantsStream) {
              try {
                const turn = await runTurn({})
                if (!turn.text) {
                  return jsonError(502, "上游这一轮没有输出文字（可能只跑了工具）。换成流式再看过程，或改一下指令。", CODES.upstream)
                }
                return Response.json({
                  id: `chatcmpl-${crypto.randomUUID()}`,
                  object: "chat.completion",
                  created: Math.floor(Date.now() / 1000),
                  model: modelId || PROVIDER,
                  choices: [{ index: 0, message: { role: "assistant", content: turn.text }, finish_reason: turn.truncated ? "length" : "stop" }],
                  usage: usageOfText(JSON.stringify(body.messages || []), turn.text, turn.creditDelta),
                })
              } catch (errorObject) {
                return errorResponse(errorObject)
              }
            }

            const messageId = `chatcmpl-${crypto.randomUUID()}`
            const created = Math.floor(Date.now() / 1000)
            const encoder = new TextEncoder()
            let closed = false
            let stopHeartbeat = () => {}

            // 两阶段流：先等上游「第一个真 delta」或「错误」，首字节之前失败直接返回真实状态码。
            // 以前先吐 role 帧再 await runTurn，任何上游失败（鉴权/余额/超时）都被吞成 200 SSE：
            // provider test 假 ✓、网关记 200、signIn:expired 不冒泡、账号不标失效、无 failover。
            const buffered = []
            let liveWrite = null
            let firstResolve = null
            const firstChunk = new Promise((resolve) => {
              firstResolve = resolve
            })
            const push = (delta) => {
              if (liveWrite) liveWrite(delta)
              else buffered.push(delta)
              firstResolve()
            }
            const turnPromise = runTurn({
              onDelta: (delta) => push({ content: delta }),
              onReasoning: (delta) => push({ reasoning_content: delta }),
            })
            let earlyTurn = null
            turnPromise.then(
              (turn) => {
                earlyTurn = turn
                firstResolve()
              },
              () => firstResolve(),
            )
            try {
              await Promise.race([firstChunk, turnPromise])
            } catch (errorObject) {
              return errorResponse(errorObject)
            }
            if (earlyTurn && !earlyTurn.text) {
              return jsonError(502, "上游这一轮没有输出文字（可能只跑了工具）。换成流式再看过程，或改一下指令。", CODES.upstream)
            }

            const stream = new ReadableStream({
              async start(controller) {
                const write = (text) => {
                  if (closed) return
                  try {
                    controller.enqueue(encoder.encode(text))
                  } catch {
                    closed = true
                  }
                }
                // 上游首字可能 6-7 秒（模型先思考），中途也可能长时间静默。
                // 不发心跳的话，agent / 中间代理会以为连接死了自己断开。
                const heartbeat = setInterval(() => write(": keep-alive\n\n"), 10000)
                stopHeartbeat = () => clearInterval(heartbeat)
                const frame = (delta, finishReason = null) =>
                  write(
                    `data: ${JSON.stringify({
                      id: messageId,
                      object: "chat.completion.chunk",
                      created,
                      model: modelId || PROVIDER,
                      choices: [{ index: 0, delta, finish_reason: finishReason }],
                    })}\n\n`,
                  )
                liveWrite = (delta) => frame(delta)

                try {
                  frame({ role: "assistant", content: "" })
                  for (const delta of buffered) frame(delta)
                  buffered.length = 0
                  const turn = earlyTurn || (await turnPromise)
                  // 空正文守卫必须在流内再判一次：reasoning-only 轮次会先推 thinking delta
                  // 赢下 race，earlyTurn 那时还是 null，外面的守卫被绕过 → 200+stop 假成功。
                  if (!turn.text) {
                    throw new TodeskError(
                      "上游这一轮没有输出文字（可能只跑了工具）。换成流式再看过程，或改一下指令。",
                      { status: 502, code: CODES.upstream },
                    )
                  }
                  // 中途断线拿到的半截回答标 length，不伪装成 stop 的完整回答
                  frame({}, turn.truncated ? "length" : "stop")
                  write(
                    `data: ${JSON.stringify({
                      id: messageId,
                      object: "chat.completion.chunk",
                      created,
                      model: modelId || PROVIDER,
                      choices: [],
                      usage: usageOfText(JSON.stringify(body.messages || []), turn.text, turn.creditDelta),
                    })}\n\n`,
                  )
                  write("data: [DONE]\n\n")
                } catch (errorObject) {
                  // 首字节之后的中途失败：HTTP 已 200 改不了状态，只能 SSE 错误帧 + [DONE]
                  const payload = await errorResponse(errorObject)
                    .json()
                    .catch(() => ({ error: { message: String(errorObject?.message || errorObject) } }))
                  write(`data: ${JSON.stringify(payload)}\n\n`)
                  write("data: [DONE]\n\n")
                } finally {
                  stopHeartbeat()
                  closed = true
                  try {
                    controller.close()
                  } catch {
                    // ignore
                  }
                }
              },
              cancel() {
                stopHeartbeat()
                closed = true
                abortController.abort()
              },
            })

            return new Response(stream, {
              status: 200,
              headers: {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache",
                connection: "keep-alive",
              },
            })
          },
        }
      },

      // ⚠ magpie 的续期钩子：令牌过期/被拒时自动换新，避免「已退出登录」。
      //   两条路：① 客户端磁盘里的令牌更新（客户端自己会续）→ 直接用；
      //          ② 用 refresh_token 调 /aiApi/user/refresh_token/update。
      //   返回对象是**合并**语义，只给新字段会覆盖 metadata（marvis 踩过）。
      async refresh(auth) {
        const meta = auth?.metadata ?? {}
        const current = String(auth?.access || auth?.key || "")
        const refreshToken = String(auth?.refresh || meta.refreshToken || "")

        // ① 客户端磁盘优先：客户端一直开着的话，它那边的令牌才是最新的
        try {
          const disk = readFromClientDisk()
          if (disk.token && disk.token !== current) {
            // ⚠ 新旧闸必须在 resolveLoginState **之前**：resolve 会消耗 refresh 轮换（不可逆），
            //   先校验再比 exp 会把刚轮换出来的好凭据丢弃，路②再拿已作废的旧 refresh 必 200007 → 账号判死。
            if (shouldFollowDisk(tokenExpiryMs(disk.token), tokenExpiryMs(current))) {
              // ⚠ 只验不轮换（allowRefresh:false）：盘令牌过期就放弃路①（客户端会自己续），
              //   绝不消耗盘上 refresh——轮换不可逆，消耗后丢弃会把客户端自己的续期打死（第六轮 P1-1）。
              const resolved = await resolveLoginState({ token: disk.token, refreshToken: disk.refreshToken, allowRefresh: false })
              // 身份闸收紧：两边 uid 都已知且相等才跟随；缺任一边就无法排除「客户端登了别的账号」，
              // 宁可不跟随（路②仍能续期），也不把 A 的凭据静默换成 B。
              // 存量账号 uid 只在顶层：meta.uid 缺失时回退 auth.uid（第六轮 P1-2）。
              const diskUid = resolved.user?.uid != null ? String(resolved.user.uid) : ""
              const sameAccount = diskFollowDecision({ metaUid: meta.uid ?? auth?.uid, diskUid, diskExp: 0, currentExp: 0 }).sameAccount
              if (resolved.ok && sameAccount) {
                const label = accountLabel(resolved.user) || meta.label
                return {
                  access: resolved.token,
                  key: resolved.token,
                  ...(resolved.refreshToken ? { refresh: resolved.refreshToken } : {}),
                  expires: tokenExpiryMs(resolved.token),
                  accountId: label,
                  metadata: {
                    ...meta,
                    label,
                    state: "verified",
                    ...(diskUid ? { uid: diskUid } : {}),
                    ...(resolved.refreshToken ? { refreshToken: resolved.refreshToken } : {}),
                    note: "（客户端令牌已更新，自动跟随）",
                  },
                }
              }
            }
          }
        } catch {
          // 读不到客户端就落到 refresh_token
        }

        // ② refresh_token 换新
        if (!refreshToken) return {}
        try {
          const swapped = await refreshAccessToken({ accessToken: current, refreshToken })
          const newToken = swapped?.access_token || swapped?.token || swapped?.accessToken || ""
          const newRefresh = swapped?.refresh_token || swapped?.refreshToken || refreshToken
          if (!newToken) return {}
          // ⚠ 换新成功就立刻把新凭据交回去：ToDesk 会轮换 refresh_token，
          //   若先 fetchUser 且它网络失败就 throw，新 refresh 不落库 → 账号永久死掉。
          //   昵称只是显示字段，读不到就沿用旧的。
          let label = meta.label
          try {
            const user = await fetchUser({ token: newToken })
            label = accountLabel(user) || label
          } catch {
            // 显示名降级，不影响凭据落库
          }
          return {
            access: newToken,
            key: newToken,
            refresh: newRefresh,
            expires: tokenExpiryMs(newToken),
            accountId: label,
            metadata: { ...meta, label, state: "verified", refreshToken: newRefresh },
          }
        } catch (error) {
          // 200012 = 还没过期，不算失败
          if (String(error?.business || "") === "200012") return {}
          if (isAuthFailure(error)) {
            throw Object.assign(new Error("ToDesk AI 登录态已失效，请重新登录"), { signIn: "expired" })
          }
          throw error
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        const credentialState = credentialOf(auth)
        if (!credentialState.ok) {
          // 本地 exp 已过但 refresh 还活着 ≠ 终局死亡：expired 标记是粘性的（magpie #6078），
          // 一律标 expired 会把可续期账号永久记「已退出」。对齐 200006 的处理：只报错等续期（第七轮 C7-1）
          const raw = typeof auth === "string" ? auth : auth?.key || auth?.access || auth?.token || ""
          const normalized = raw ? normalizeCredential(raw) : null
          const hasRefresh = Boolean(auth?.refresh || auth?.metadata?.refreshToken || normalized?.credential?.refreshToken)
          if (normalized?.ok && isExpired(normalized.credential) && hasRefresh) {
            return { error: "令牌已过期，等待续期钩子换新", note: "access 过期但 refresh 可用：续期后自动恢复" }
          }
          return { error: "ToDesk AI 令牌不可用，请重新粘贴", signIn: "expired" }
        }
        try {
          const user = await fetchUser({ token: credentialState.credential.token })
          const result = await readUsage({ token: credentialState.credential.token, user })
          // magpie 会把这些按钮显示在用量卡上（Usage 页 / 托盘 / TUI / magpie quota action）。
          // ⚠ 不要靠 magpie.cardActions 判断：老版本的值可能不是 boolean，会让按钮永远不出现。
          //   不支持的 magpie 会直接忽略这个字段，无条件返回是安全的。
          result.actions = [
            {
              id: "auto-tasks",
              label: "自动任务领积分",
              confirm: "会上传图片/PDF、跑至多 6 轮对话并领取可领任务，约 1-3 分钟，期间会消耗少量积分。继续吗？",
            },
          ]
          return result
        } catch (errorObject) {
          // ⚠ 只有「令牌真被拒」才算退出登录；网络抖动 / 5xx / 代理故障标 expired
          //   会让 magpie 把好账号永久记成「已退出登录」（实测踩过：
          //   一次瞬时失败后 UI 一直显示已退出，但令牌其实一直是好的）。
          const authFailed = isAuthFailure(errorObject)
          // 200006 = 「access 过期、应续期」，不是终局死亡：标 expired 会让宿主放弃续期救回
          // （第六轮 P2-1）。终局判定留给 200007/200009/真 401。
          const renewable = String(errorObject?.business || "") === "200006"
          return {
            error: String(errorObject?.message || errorObject),
            ...(authFailed && !renewable ? { signIn: "expired" } : {}),
            ...(renewable ? { note: "令牌过期（200006），等待续期钩子换新" } : {}),
          }
        }
      },

      // ⚠ magpie 官方签到 hook：加上它，设置 → 用量 → 插件 tab 会自动出现
      //   「ToDesk AI · 每日自动签到」开关 + 「立即签到」按钮（就是内置签到那种 UI）。
      //   magpie 每个北京时间日自动调一次；返回 claimed/done/failed 等 outcome。
      async checkin(getAuth, provider, extra = {}) {
        const credentialState = credentialOf(await getAuth())
        if (!credentialState.ok) {
          return { outcome: "failed", message: "令牌不可用，请重新登录" }
        }
        const token = credentialState.credential.token
        // magpie 把插件选项放在第三个参数的 input 里（同 magpie-msmoli 的做法）
        // magpie 把插件选项放进 extra.input；空对象时回退到创建插件时的 options。
        // ⚠ 空对象是 truthy，不能直接用 ||，要判一下有没有 key。
        const inputHasKeys = extra?.input && typeof extra.input === "object" && Object.keys(extra.input).length > 0
        // 部分键的 extra.input 与 rawOptions 合并而不是整份遮蔽（第七轮 B2）：
        // 全有全无会让只带 auto_tasks 的 input 把用户显式关掉的 auto_daily_signin 绕过
        const optionInput = inputHasKeys ? { ...rawOptions, ...extra.input } : rawOptions
        const optionOf = (key, fallback) => {
          const raw = optionInput?.[key]
          return raw === undefined || raw === null ? fallback : raw
        }
        const wantsSignin = flagOf(optionOf("auto_daily_signin", true), true)
        const wantsTasks = flagOf(optionOf("auto_tasks", false), false)

        const notes = []
        let claimedCredit = 0
        // ⚠ 全军覆没时必须报 failed：以前失败也报 done，magpie 把这一天记成「已完成」，
        //   网络抖动那一下就把当天的签到永久跳过了。attempts/failures 用来判这个。
        let attempts = 0
        let failures = 0
        try {
          if (wantsSignin) {
            // 先签到（7 日签到）；今天已签会返回 400「今日已领取」
            attempts += 1
            try {
              const signin = await claimSignIn({ token })
              const data = signin?.result || signin?.data || signin || {}
              const alreadyThere = isAlreadyClaimedMessage(
                signin?.error || data?.error || data?.msg || signin?.msg || "",
              )
              if (signin?.ok === false) {
                // 失败原因要如实说出来：以前一律写「今日已签到」，令牌过期也显示已签到
                if (alreadyThere) {
                  notes.push("今日已签到")
                } else {
                  failures += 1
                  notes.push(`签到失败：${String(signin.error || "未知原因").slice(0, 60)}`)
                }
              } else if (alreadyThere) {
                notes.push("今日已签到")
              } else if (data?.success === false) {
                // 非「已领」原因的 success:false 是真失败：以前一律报「今日已签到」，
                //  magpie 把这一天记成已完成，失败被永久跳过
                failures += 1
                notes.push(`签到失败：${String(data?.error || data?.msg || "上游报 success=false").slice(0, 60)}`)
              } else {
                // ⚠ 只有真的报了数字才加；以前默认 +100，签到给 20/50 的时候也会报成 100
                const points = Number(data?.points ?? data?.data?.points ?? data?.credit ?? data?.reward ?? NaN)
                if (Number.isFinite(points) && points > 0) {
                  claimedCredit += points
                  notes.push(`签到 +${points}`)
                } else {
                  notes.push("签到完成")
                }
              }
            } catch (error) {
              failures += 1
              notes.push(`签到失败：${String(error?.message || error).slice(0, 60)}`)
            }
            // 再领每日积分（当日有效）
            attempts += 1
            try {
              const daily = await claimDaily({ token })
              const dailyData = daily?.result || daily?.data || daily || {}
              // ⚠ 别认裸「重复」：节流文案「系统繁忙，请勿重复提交」会被记成「已领过」，当天永久跳过
              const alreadyDaily = isAlreadyClaimedMessage(
                daily?.error || dailyData?.error || dailyData?.msg || "",
              )
              if (daily?.ok === false) {
                if (alreadyDaily) {
                  notes.push("每日积分已领过")
                } else {
                  failures += 1
                  notes.push(`每日积分领取失败：${String(daily.error || "").slice(0, 50)}`)
                }
              } else if (alreadyDaily) {
                notes.push("每日积分已领过")
              } else if (dailyData?.success === false) {
                // 与 signin 同款守卫：200 信封 success:false 是真失败，不能记「已领」把当天永久跳过
                failures += 1
                notes.push(`每日积分领取失败：${String(dailyData?.error || dailyData?.msg || "上游报 success=false").slice(0, 50)}`)
              } else {
                const gained = Number(daily?.result?.points ?? daily?.result?.credit ?? daily?.result?.points_granted ?? NaN)
                if (Number.isFinite(gained) && gained > 0) claimedCredit += gained
                notes.push("每日积分已领")
              }
            } catch (error) {
              failures += 1
              notes.push(`每日积分领取失败：${String(error?.message || error).slice(0, 50)}`)
            }
          }

          if (wantsTasks) {
            // 自动任务：复用已验证的自动化（上传图片/PDF、对话累积、可领任务），
            // 签到已由上面处理，这里跳过避免重复。
            attempts += 1
            try {
              const report = await autoRunAll({ token, skipSignIn: true, maxConversationTurns: 6 })
              // 服务端 earned 列表有缓存（实测 leave granted=10 / earned 0→0）；单靠账本差会报 +0，
              // 用任务接口明确回执的 points_granted 兜底，避免用户已领到积分却被告知没领到（第九轮 B-2）。
              const gained = Math.max(
                0,
                Number(report.after || 0) - Number(report.before || 0),
                Number(report.claims?.granted || 0),
              )
              claimedCredit += gained
              notes.push(`自动任务 +${gained}（${report.before}→${report.after}）`)
            } catch (error) {
              failures += 1
              notes.push(`自动任务失败：${String(error?.message || error).slice(0, 80)}`)
            }
          }

          if (!notes.length) return { outcome: "inactive", message: "两个自动选项都关闭" }
          // 鉴权类失败明示「等续期」：否则宿主当天拿同一条死令牌反复重试（第六轮 P2-1）
          const authHint = notes.some((note) => /失败/.test(note) && isAuthMessage(note))
            ? "；令牌失效/过期：续期钩子换新后重试"
            : ""
          return {
            // 部分失败也报 failed：magpie 当天会重试，已领项命中「今日已领」幂等分支无副作用；
            // 以前 claimedCredit>0 就报 claimed，签到真失败也被记成已完成 → 断签不重试。
            outcome: failures > 0 ? "failed" : claimedCredit > 0 ? "claimed" : "done",
            credit: claimedCredit > 0 ? claimedCredit : undefined,
            message: notes.join("；") + authHint,
          }
        } catch (error) {
          return { outcome: "failed", message: String(error?.message || error) }
        }
      },

      // magpie 用量卡上的「自动任务领积分」按钮：点击后跑完整自动化并把加分回显。
      async action(getAuth, provider, { id, signal } = {}) {
        if (id !== "auto-tasks") return { message: `未知操作：${id || "(空)"}` }
        const credentialState = credentialOf(await getAuth())
        if (!credentialState.ok) {
          return { message: "令牌不可用，请重新登录 ToDesk AI" }
        }
        try {
          // 签到交给 magpie 的「每日自动签到」开关负责，这里只做任务，避免两处重复领签到
          const report = await autoRunAll({
            token: credentialState.credential.token,
            signal,
            skipSignIn: true,
            maxConversationTurns: 6,
          })
          // 服务端 earned 列表有缓存（实测 granted=10 / earned 0→0）；单靠账本差会报「没有新增积分」，
          // 用任务接口明确回执的 points_granted 兜底（与 checkin 同款修法，第九轮 B-2）。
          const gained = Math.max(
            0,
            Number(report.after || 0) - Number(report.before || 0),
            Number(report.claims?.granted || 0),
          )
          const remainingText = report.remainingTasks?.length
            ? `；还剩 ${report.remainingTasks.length} 项需真人/设备`
            : ""
          // 上限别写死：任务总分会变（曾经写死 2600，后来账号变成 3400）
          const totalText = Number(report.total) > 0 ? `/${report.total}` : ""
          return {
            message:
              gained > 0
                ? `本次 +${gained} 积分（${report.before}→${report.after}${totalText}）${remainingText}`
                : `没有新增积分（当前 ${report.after}${totalText}）${remainingText}`,
          }
        } catch (error) {
          return { message: `自动任务失败：${String(error?.message || error)}` }
        }
      },
    },

    provider: {
      id: PROVIDER,

      async models(_provider, { auth } = {}) {
        const credentialState = credentialOf(auth)
        if (!credentialState.ok) return fallbackModels()
        if (isExpired(credentialState.credential)) return fallbackModels()
        // 在线目录挂了不能把整个 provider 拖死：回落静态表
        try {
          return await catalogFor(credentialState.credential.token)
        } catch {
          return fallbackModels()
        }
      },
    },
  }
}

// 给测试和诊断留的口子（入口只能有一个插件函数）。
export const _internal = {
  PROVIDER,
  PROVIDER_NAME,
  siteSnapshot,
  normalizeCredential,
  fallbackModels,
  fromAvailableModels,
  modelListOf,
  exposedId,
  upstreamIdOf,
  readUsage,
  runOpenClawChat,
  textOfChatEvent,
  sessionKeyFor,
  optionsOf,
  flagOf,
  catalogFor,
  resetCatalogCache,
  shouldFollowDisk,
  diskFollowDecision,
  tokenExpiryMs,
  completeLogin,
  successFromResolved,
  parsePastedLogin,
  resolveLoginState,
  accountLoginToAiApi,
  importFromClient,
  clientLoginAvailable,
  ucPasswordLogin,
  exchangeAiApiToken,
  findBrowser,
  openLoginAndReadToken,
}
