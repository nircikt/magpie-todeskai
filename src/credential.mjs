// 访问令牌的归一化。ToDesk AI 的 token 来自客户端 webview 的 localStorage
// （用户在客户端里登录后注入），形如一段长 base64url/十六进制串；也可能带 Bearer 前缀，
// 或从网络面板整段复制的 {token, refresh_token} JSON。

const TOKEN_MIN_LENGTH = 16

function stripQuotes(text) {
  const trimmed = String(text ?? "").trim()
  // 单引号/反引号对称剥（第七轮 L7-7）：只剥双引号时 'eyJ…' 会带引号照收，校验 401 报错难懂
  if (trimmed.length >= 2 && (trimmed.startsWith('"') && trimmed.endsWith('"') || trimmed.startsWith("'") && trimmed.endsWith("'") || trimmed.startsWith("`") && trimmed.endsWith("`"))) {
    return trimmed.slice(1, -1)
  }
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
      // 解析成功却没有 token 字段：整段 JSON 不是令牌，别落到裸文本路照收
      return { ok: false, message: "这段 JSON 里没有 token / access_token 字段：粘带令牌的那一段" }
    } catch {
      // 继续按纯文本处理
    }
  }

  // 2) query string / URL fragment：token=…&refresh_token=… / cb#access_token=…
  // ⚠ 不用 URLSearchParams：它把 base64 里的 "+" 解成空格，令牌当场废掉（401 → 账号标退出）。
  // ⚠ OAuth 重定向常把令牌放 #fragment；键名大小写也要认（Token= / Access_Token=）。
  if (/[?&#]?(token|access_token)=/i.test(pastedText) && pastedText.includes("=")) {
    // query 与 fragment 可能并存（?state=abc#access_token=JWT）：按第一个 # 拆两段分别解析，
    // fragment 优先（OAuth 令牌在 fragment）；只切掉 # 会把含令牌的 fragment 整段丢掉。
    const hashAt = pastedText.indexOf("#")
    const parsePairs = (text, { fragment = false } = {}) => {
      const pairs = new Map()
      // fragment 段只剥开头显式 "?"：再剥 "#后内容" 会把 #access_token=JWT?state=s /
      // #access_token=JWT#extra 的令牌整段剥掉（第六轮 P3-1）
      const cleaned = fragment ? text.replace(/^\?/, "") : text.replace(/^[^?#]*[?#]/, "")
      for (const rawPiece of cleaned.split("&")) {
        const piece = fragment ? rawPiece.split(/[?#]/)[0] : rawPiece
        const eq = piece.indexOf("=")
        if (eq <= 0) continue
        try {
          pairs.set(decodeURIComponent(piece.slice(0, eq)).toLowerCase(), decodeURIComponent(piece.slice(eq + 1)))
        } catch {
          pairs.set(piece.slice(0, eq).toLowerCase(), piece.slice(eq + 1))
        }
      }
      return pairs
    }
    const query = parsePairs(hashAt >= 0 ? pastedText.slice(0, hashAt) : pastedText)
    const fragment = hashAt >= 0 ? parsePairs(pastedText.slice(hashAt + 1), { fragment: true }) : new Map()
    const token = fragment.get("token") || fragment.get("access_token") || query.get("token") || query.get("access_token") || ""
    const refreshToken = fragment.get("refresh_token") || query.get("refresh_token") || ""
    if (token) {
      if (/\s/.test(token)) {
        return { ok: false, message: "令牌里不该有空格：只粘 token 本身，别把整段请求头或说明文字一起带进来" }
      }
      if (token.trim().length < TOKEN_MIN_LENGTH) {
        return { ok: false, message: "这段太短，不像访问令牌：粘整条 token（通常 32 字符以上）" }
      }
      return accepted(token.trim(), refreshToken)
    }
    // 只粘了 refresh_token：它不是 access token，拿去打上游必然 401 并把账号标成已退出
    if (refreshToken) {
      return { ok: false, message: "这段只有 refresh_token：它不能当访问令牌用，请粘 token / access_token 那一条" }
    }
  }

  // 3) `Authorization: Bearer xxx` 或裸 token
  const withoutHeader = pastedText
    .replace(/^authorization\s*[:=]\s*/i, "")
    .replace(/^bearer\s+/i, "")
    .trim()

  if (withoutHeader.length < TOKEN_MIN_LENGTH) {
    return { ok: false, message: "这段太短，不像访问令牌：粘整条 token（通常 32 字符以上）" }
  }
  // 整条 URL / 带键值的串不是裸令牌（以前 https://…#token=… 会被整条照收，登录校验才失败）
  if (/[:\/#?=]/.test(withoutHeader)) {
    return { ok: false, message: "这看起来是整条 URL 或请求头，不是令牌本身：只粘 token / access_token 的值" }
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
