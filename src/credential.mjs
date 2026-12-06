// 访问令牌的归一化。ToDesk AI 的 token 来自客户端 webview 的 localStorage
// （用户在客户端里登录后注入），形如一段长 base64url/十六进制串；也可能带 Bearer 前缀，
// 或从网络面板整段复制的 {token, refresh_token} JSON。

const TOKEN_MIN_LENGTH = 16

function stripQuotes(text) {
  const trimmed = String(text ?? "").trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1)
  return trimmed
}

function expiryFromToken(token) {
  // ToDesk 侧 token 不是标准 JWT，但若带了 jwt 形状就顺手读 exp。
  const segments = String(token).split(".")
  if (segments.length !== 3) return null
  try {
    const payload = JSON.parse(Buffer.from(segments[1], "base64url").toString("utf8"))
    if (payload?.exp) {
      const epochMillis = Number(payload.exp) * 1000
      if (Number.isFinite(epochMillis)) return new Date(epochMillis).toISOString()
    }
  } catch {
    // 不是 JWT，忽略
  }
  return null
}

export function normalizeCredential(rawInput) {
  const pastedText = stripQuotes(rawInput)
  if (!pastedText) {
    return { ok: false, message: "还没填令牌：把 ToDesk AI 客户端的访问令牌粘进来（README「取令牌」有三条路）" }
  }

  // 1) JSON：{"token":"…","refresh_token":"…"} / {"access_token":…}
  if (pastedText.startsWith("{")) {
    try {
      const parsed = JSON.parse(pastedText)
      const token = parsed.token || parsed.access_token || parsed.accessToken
      const refreshToken = parsed.refresh_token || parsed.refreshToken || ""
      if (typeof token === "string" && token.trim()) {
        return accepted(token.trim(), refreshToken ? String(refreshToken) : "")
      }
    } catch {
      // 继续按纯文本处理
    }
  }

  // 2) query string：token=…&refresh_token=…
  if (/[?&]?token=/.test(pastedText) && pastedText.includes("=")) {
    const params = new URLSearchParams(pastedText.replace(/^[^?]*\?/, ""))
    const token = params.get("token") || params.get("access_token")
    const refreshToken = params.get("refresh_token") || ""
    if (token) return accepted(token.trim(), refreshToken)
  }

  // 3) `Authorization: Bearer xxx` 或裸 token
  const withoutHeader = pastedText
    .replace(/^authorization\s*[:=]\s*/i, "")
    .replace(/^bearer\s+/i, "")
    .trim()

  if (withoutHeader.length < TOKEN_MIN_LENGTH) {
    return { ok: false, message: "这段太短，不像访问令牌：粘整条 token（通常 32 字符以上）" }
  }
  if (/\s/.test(withoutHeader)) {
    return { ok: false, message: "令牌里不该有空格：只粘 token 本身，别把整段请求头或说明文字一起带进来" }
  }
  return accepted(withoutHeader, "")
}

function accepted(token, refreshToken) {
  return {
    ok: true,
    credential: {
      token,
      refreshToken: refreshToken || "",
      authorization: token,
      expiresAt: expiryFromToken(token),
    },
  }
}

export function isExpired(credential) {
  const expiresAt = credential?.expiresAt
  if (!expiresAt) return false
  const expiryTime = Date.parse(expiresAt)
  return Number.isFinite(expiryTime) ? expiryTime <= Date.now() : false
}

export function maskToken(token) {
  const text = String(token || "")
  if (text.length <= 10) return text ? `${text.slice(0, 2)}…` : ""
  return `${text.slice(0, 4)}…${text.slice(-4)}`
}

export function accountLabel(user) {
  if (!user || typeof user !== "object") return ""
  const candidates = [
    user.nickname,
    user.nickName,
    user.userName,
    user.username,
    user.name,
    user.phone,
    user.mobile,
    user.email,
    user.uid,
    user.id,
  ]
  for (const candidate of candidates) {
    const text = String(candidate ?? "").trim()
    if (text) return text
  }
  return ""
}
