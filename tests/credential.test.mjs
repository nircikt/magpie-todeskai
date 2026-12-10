import assert from "node:assert/strict"
import test from "node:test"

import { accountLabel, isExpired, maskToken, normalizeCredential } from "../src/credential.mjs"

test("裸 token 直接接受", () => {
  const result = normalizeCredential("abcdef0123456789abcdef")
  assert.equal(result.ok, true)
  assert.equal(result.credential.token, "abcdef0123456789abcdef")
  assert.equal(result.credential.authorization, "abcdef0123456789abcdef")
})

test("Bearer 前缀被剥掉", () => {
  const result = normalizeCredential("Bearer   abcdef0123456789abcdef")
  assert.equal(result.ok, true)
  assert.equal(result.credential.token, "abcdef0123456789abcdef")
})

test("整段请求头被剥掉", () => {
  const result = normalizeCredential("Authorization: Bearer abcdef0123456789abcdef")
  assert.equal(result.ok, true)
  assert.equal(result.credential.token, "abcdef0123456789abcdef")
})

test("JSON 形式带 refresh_token", () => {
  const result = normalizeCredential('{"token":"abcdef0123456789abcdef","refresh_token":"refresh-1234567890"}')
  assert.equal(result.ok, true)
  assert.equal(result.credential.token, "abcdef0123456789abcdef")
  assert.equal(result.credential.refreshToken, "refresh-1234567890")
})

test("query string 形式", () => {
  const result = normalizeCredential("token=abcdef0123456789abcdef&refresh_token=r1234567890123")
  assert.equal(result.ok, true)
  assert.equal(result.credential.token, "abcdef0123456789abcdef")
  assert.equal(result.credential.refreshToken, "r1234567890123")
})

test("太短与带空格都拒绝", () => {
  assert.equal(normalizeCredential("short").ok, false)
  assert.equal(normalizeCredential("abcdef0123456789 abcdef").ok, false)
  assert.equal(normalizeCredential("").ok, false)
})

test("只粘 refresh_token 拒绝：它不是访问令牌，拿去打上游必 401", () => {
  const result = normalizeCredential("refresh_token=r1234567890123")
  assert.equal(result.ok, false)
  assert.match(result.message, /refresh_token/)
})

test("JWT 形状能读出过期时间", () => {
  const payload = Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url")
  const token = `aaa.${payload}.bbb`
  const result = normalizeCredential(token)
  assert.equal(result.ok, true)
  assert.match(result.credential.expiresAt, /^2100-01-01/)
  assert.equal(isExpired(result.credential), false)
})

test("账号标签逐字段兜底", () => {
  assert.equal(accountLabel({ nickname: "小粒" }), "小粒")
  assert.equal(accountLabel({ phone: "13800138000" }), "13800138000")
  assert.equal(accountLabel({}), "")
  assert.equal(accountLabel(null), "")
})

test("token 打码只留首尾", () => {
  assert.equal(maskToken("abcdefghijklmnop"), "abcd…mnop")
  assert.equal(maskToken("abc"), "ab…")
  assert.equal(maskToken(""), "")
})
