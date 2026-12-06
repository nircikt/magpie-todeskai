import assert from "node:assert/strict"
import test from "node:test"

import {
  ACCESS_KEY,
  REFRESH_KEY,
  ORIGIN,
  crc32c,
  crcMask,
  decodeValue,
  extractTokensFromText,
  isTokenish,
  parseLeveldbLog,
  tokensFromPairs,
} from "../src/client.mjs"

// 令牌一律程序生成，避免与任何真实凭据形似。
const makeToken = (prefix, size) => prefix + "x".repeat(size)
const TOKEN = makeToken("tok_", 40)
const REFRESH = makeToken("ref_", 30)

// ---------- 构造一个真实的 LevelDB .log ----------

function varint(value) {
  const bytes = []
  while (value >= 0x80) {
    bytes.push((value & 0x7f) | 0x80)
    value >>>= 7
  }
  bytes.push(value)
  return Buffer.from(bytes)
}

function recordOf(type, payload) {
  const lenType = Buffer.from([payload.length & 0xff, payload.length >> 8, type])
  const record = Buffer.alloc(7 + payload.length)
  record.writeUInt32LE(crcMask(crc32c(Buffer.concat([lenType, payload]))), 0)
  record.writeUInt16LE(payload.length, 4)
  record[6] = type
  payload.copy(record, 7)
  return record
}

function batchRecord(entries) {
  const parts = [Buffer.alloc(8), varint(entries.length)]
  for (const { key, value } of entries) {
    parts.push(varint(key.length), key, varint(value.length), value)
  }
  return recordOf(1, Buffer.concat(parts))
}

function utf16le(text) {
  return Buffer.from(text, "utf16le")
}

function storageKey(keyName) {
  // Chromium localStorage 的 internal key：`_<origin>\x00\x01<key>` + 8 字节 trailer
  return Buffer.concat([
    Buffer.from(`_${ORIGIN}\x00\x01${keyName}`, "latin1"),
    Buffer.alloc(8),
  ])
}

test("crc32c 与固定向量一致", () => {
  // 已知向量：crc32c("123456789") = 0xE3069283（未掩码）
  assert.equal(crc32c(Buffer.from("123456789", "ascii")), 0xe3069283)
})

test("解析完整记录并抠出 UTF-16 令牌", () => {
  const log = Buffer.concat([
    batchRecord([
      { key: storageKey("META"), value: utf16le("1") },
      { key: storageKey(ACCESS_KEY), value: utf16le(TOKEN) },
      { key: storageKey(REFRESH_KEY), value: utf16le(REFRESH) },
      { key: storageKey("other"), value: utf16le("无关数据") },
    ]),
  ])

  const pairs = parseLeveldbLog(log)
  assert.equal(pairs.length, 4)

  const found = tokensFromPairs(pairs)
  assert.equal(found.token, TOKEN)
  assert.equal(found.refreshToken, REFRESH)
})

test("解析器对跨记录（First/Middle/Last）也能拼回来", () => {
  const payloadParts = [
    Buffer.alloc(8),
    varint(1),
    varint(storageKey(ACCESS_KEY).length),
    storageKey(ACCESS_KEY),
    varint(utf16le(TOKEN).length),
    utf16le(TOKEN),
  ]
  const full = Buffer.concat(payloadParts)
  const half = Math.floor(full.length / 2)
  const log = Buffer.concat([recordOf(2, full.subarray(0, half)), recordOf(4, full.subarray(half))])

  const pairs = parseLeveldbLog(log)
  assert.equal(pairs.length, 1)
  assert.equal(tokensFromPairs(pairs).token, TOKEN)
})

test("解析器遇到坏校验和就停下，不吐垃圾", () => {
  const good = batchRecord([{ key: storageKey(ACCESS_KEY), value: utf16le(TOKEN) }])
  const corrupted = Buffer.from(good)
  corrupted[0] ^= 0xff // 弄坏 crc
  const pairs = parseLeveldbLog(corrupted)
  assert.equal(pairs.length, 0)
})

test("解码：UTF-16 优先，带 varint 前缀也能跳过", () => {
  assert.equal(decodeValue(utf16le(TOKEN)), TOKEN)
  const prefixed = Buffer.concat([Buffer.from([TOKEN.length]), utf16le(TOKEN)])
  assert.equal(decodeValue(prefixed), TOKEN)
})

test("内存文本：JSON / 键值 / cookie 三种形态", () => {
  const json = `{"token":"${TOKEN}","refresh_token":"${REFRESH}"}`
  assert.deepEqual(extractTokensFromText(json), { token: TOKEN, refreshToken: REFRESH })

  const cookie = `${ACCESS_KEY}=${TOKEN};${REFRESH_KEY}=${REFRESH};`
  assert.deepEqual(extractTokensFromText(cookie), { token: TOKEN, refreshToken: REFRESH })

  assert.deepEqual(extractTokensFromText("noise without tokens"), { token: "", refreshToken: "" })
  assert.deepEqual(extractTokensFromText(""), { token: "", refreshToken: "" })
})

test("令牌形态判定", () => {
  assert.equal(isTokenish(TOKEN), true)
  assert.equal(isTokenish("短"), false)
  assert.equal(isTokenish("has spaces in it"), false)
  assert.equal(isTokenish(""), false)
})
