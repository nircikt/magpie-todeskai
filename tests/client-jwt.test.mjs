import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { extractJwtNearKey, tokensFromBinary } from "../src/client.mjs"

test("从真实格式的二进制里抠 JWT（keyname + 3字节头 + eyJ…；alg=HSb56 为实测客户端非标准签名算法）", () => {
  // 合成令牌：形状对齐真实客户端（HSb56、43 字符签名 / 32 字节），不入库真实令牌
  const jwt =
    "eyJhbGciOiJIU2I1NiJ9.eyJ1c2VyaWQiOjEwMDF9.sssssssssssssssssssssssssssssssssssssssssss"
  // 模拟 Chromium leveldb 里 keyname 后跟 3 字节头，再直接跟 JWT
  const buffer = Buffer.concat([
    Buffer.from("prefix noise https://ai.todeskai.com\0\x01ToDesk-Token-AI", "latin1"),
    Buffer.from([0xd9, 0x02, 0x01]),
    Buffer.from(jwt, "latin1"),
    Buffer.from("\0trailing", "latin1"),
  ])
  assert.equal(extractJwtNearKey(buffer, "ToDesk-Token-AI"), jwt)
})

test("JWT 分段不完整就跳过", () => {
  const buffer = Buffer.from("ToDesk-Token-AI\x00\x01eyJabc.eyJdef", "latin1")
  assert.equal(extractJwtNearKey(buffer, "ToDesk-Token-AI"), "")
})

test("tokensFromBinary 同时抠 access 和 refresh", () => {
  const a = "eyJhbGciOiJIU2I1NiJ9.eyJ1c2VyaWQiOjEwMDF9.sssssssssssssssssssssssssssssssssssssssssss"
  const r = "eyJhbGciOiJIU2I1NiJ9.eyJ1c2VyaWQiOjEwMDF9.sssssssssssssssssssssssssssssssssssssssssss"
  const buffer = Buffer.from(
    `ToDesk-Token-AI\x00\x01${a} Refreshtokenmarker Refresh-Token-AI\x00\x01${r}`,
    "latin1",
  )
  const found = tokensFromBinary(buffer)
  assert.equal(found.token, a)
  assert.equal(found.refreshToken, r)
})

test("真实客户端 leveldb（若存在）能读出合法 JWT", () => {
  const path =
    join(process.env.LOCALAPPDATA || "", "com.todesk.ai", "EBWebView", "Default", "Local Storage", "leveldb", "000003.log")
  let buffer
  try {
    buffer = readFileSync(path)
  } catch {
    return // 客户端没装/没登录就跳过
  }
  const found = tokensFromBinary(buffer)
  if (!found.token) return // 未登录时跳过
  // ⚠ 断言必须在 try 外（第七轮 L7-8）：以前 assert 全在 try 里被 catch 空吞，
  //   废令牌/缺 userid 也绿，这个用例零保障。只吞读文件错误，断言失败要冒泡。
  assert.match(found.token, /^eyJ[A-Za-z0-9_\-\.]+\.eyJ[A-Za-z0-9_\-\.]+\.[A-Za-z0-9_\-\.]+$/)
  const payload = JSON.parse(Buffer.from(found.token.split(".")[1], "base64url").toString("utf8"))
  assert.ok(payload.userid || payload.id)
})
