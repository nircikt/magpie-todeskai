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

import { AI_API, PROVIDER, PROVIDER_NAME, siteSnapshot } from "./src/context.mjs"
import { fetchAvailableModels, fetchUser } from "./src/api.mjs"
import { accountLabel, isExpired, maskToken, normalizeCredential } from "./src/credential.mjs"
import { runOpenClawChat, sessionKeyFor } from "./src/chat.mjs"
import { CODES, errorResponse, jsonError, notImplemented, signInRequired } from "./src/errors.mjs"
import { fallbackModels, fromAvailableModels, modelListOf } from "./src/models.mjs"
import { readUsage } from "./src/usage.mjs"

const PROVIDER_SDK = "@ai-sdk/openai-compatible"

function optionsOf(options) {
  const raw = options && typeof options === "object" ? options : {}
  const numeric = (value, fallback) => {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
  }
  return {
    chatMode: raw.chatMode === "off" ? "off" : "openclaw",
    requestTimeoutMs: numeric(raw.requestTimeoutMs, 180000),
    idleTimeoutMs: numeric(raw.idleTimeoutMs, 90000),
  }
}

function credentialOf(auth) {
  const raw =
    typeof auth === "string"
      ? auth
      : auth?.key || auth?.access || auth?.token || auth?.refresh || ""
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

async function catalogFor(token, signal) {
  try {
    const payload = await fetchAvailableModels({ token, signal })
    const live = fromAvailableModels(payload)
    if (Object.keys(live).length) return live
  } catch {
    // 目录接口挂了不影响对话
  }
  return fallbackModels()
}

function usageOfText(promptText, completionText) {
  const estimate = (text) => Math.max(1, Math.ceil(String(text || "").length / 2))
  const promptTokens = estimate(promptText)
  const completionTokens = estimate(completionText)
  return { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens }
}

export const TodeskPlugin = async (_context = {}, pluginOptions) => {
  const settings = optionsOf(pluginOptions)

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
      icon: "https://www.todeskai.com/favicon.svg",
      maxConcurrency: 2,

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
            try {
              const user = await fetchUser({ token: normalized.credential.token })
              const label = accountLabel(user) || maskToken(normalized.credential.token)
              return {
                type: "success",
                key: normalized.credential.token,
                accountId: label,
                metadata: {
                  kind: "todesk-ai-token",
                  label,
                  ...(normalized.credential.refreshToken ? { refreshToken: normalized.credential.refreshToken } : {}),
                  ...(normalized.credential.expiresAt ? { expires: normalized.credential.expiresAt } : {}),
                },
              }
            } catch (verifyError) {
              return {
                type: "failed",
                error: `这条令牌没通过 ToDesk AI 校验：${String(verifyError?.message || verifyError)}`,
              }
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

            if (settings.chatMode === "off") {
              return jsonError(
                503,
                "chatMode=off：插件只提供模型列表与用量，对话转发被选项关掉了。把 chatMode 改回 openclaw 再试。",
                CODES.notImplemented,
              )
            }

            const wantsStream = body.stream !== false
            const modelId = String(body.model ?? "")

            const abortController = new AbortController()
            const outerSignal = init?.signal ?? (reqInput instanceof Request ? reqInput.signal : undefined)
            if (outerSignal) {
              if (outerSignal.aborted) abortController.abort()
              else outerSignal.addEventListener("abort", () => abortController.abort(), { once: true })
            }

            const runTurn = (hooks) =>
              runOpenClawChat({
                token,
                messages: body.messages || [],
                model: modelId,
                signal: abortController.signal,
                timeoutMs: settings.requestTimeoutMs,
                idleTimeoutMs: settings.idleTimeoutMs,
                ...hooks,
              })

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
                  choices: [{ index: 0, message: { role: "assistant", content: turn.text }, finish_reason: "stop" }],
                  usage: usageOfText(JSON.stringify(body.messages || []), turn.text),
                })
              } catch (errorObject) {
                return errorResponse(errorObject)
              }
            }

            const messageId = `chatcmpl-${crypto.randomUUID()}`
            const created = Math.floor(Date.now() / 1000)
            const encoder = new TextEncoder()
            let closed = false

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

                try {
                  frame({ role: "assistant", content: "" })
                  const turn = await runTurn({
                    onDelta: (delta) => frame({ content: delta }),
                    onReasoning: (delta) => frame({ reasoning_content: delta }),
                  })
                  frame({}, "stop")
                  write(
                    `data: ${JSON.stringify({
                      id: messageId,
                      object: "chat.completion.chunk",
                      created,
                      model: modelId || PROVIDER,
                      choices: [],
                      usage: usageOfText(JSON.stringify(body.messages || []), turn.text),
                    })}\n\n`,
                  )
                  write("data: [DONE]\n\n")
                } catch (errorObject) {
                  const payload = await errorResponse(errorObject)
                    .json()
                    .catch(() => ({ error: { message: String(errorObject?.message || errorObject) } }))
                  write(`data: ${JSON.stringify(payload)}\n\n`)
                  write("data: [DONE]\n\n")
                } finally {
                  closed = true
                  try {
                    controller.close()
                  } catch {
                    // ignore
                  }
                }
              },
              cancel() {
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

      async usage(getAuth) {
        const credentialState = credentialOf(await getAuth())
        if (!credentialState.ok) {
          return { error: "ToDesk AI 令牌不可用，请重新粘贴", signIn: "expired" }
        }
        try {
          const user = await fetchUser({ token: credentialState.credential.token })
          return await readUsage({ token: credentialState.credential.token, user })
        } catch (errorObject) {
          return { error: String(errorObject?.message || errorObject), signIn: "expired" }
        }
      },
    },

    provider: {
      id: PROVIDER,

      async models(_provider, { auth } = {}) {
        const credentialState = credentialOf(auth)
        if (!credentialState.ok) return fallbackModels()
        if (isExpired(credentialState.credential)) return fallbackModels()
        return catalogFor(credentialState.credential.token)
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
  readUsage,
  runOpenClawChat,
  sessionKeyFor,
  optionsOf,
  catalogFor,
}
