// 从本机 ToDesk AI 客户端导入登录态。
//
// 为什么可行（取证见 docs/protocol.md §5）：
//   · 客户端是 Tauri + WebView2，加载 https://ai.todeskai.com/client-ai/chatbox；
//   · 网页端把登录态存进 localStorage，键名实测为 `ToDesk-Token-AI`（access）与
//     `Refresh-Token-AI`（refresh）——壳注入 {token, refresh_token} 后由网页端落盘；
//   · WebView2 的 localStorage 落在一个 LevelDB 里（同 Chromium 格式），
//     位置形如 `%LOCALAPPDATA%\<app>\EBWebView\Default\Local Storage\leveldb\*.log`。
//
// 只读、不写。优先读 LevelDB；找不到再扫客户端进程内存（marvis 同款 ReadProcessMemory）。
// 两个都失败 → 明确报错，绝不编造令牌。

import { readdirSync, readFileSync, existsSync, openSync, fstatSync, readSync, closeSync, statSync } from "node:fs"
import { join } from "node:path"
import { TodeskError } from "./errors.mjs"

function tryPaths(paths) {
  for (const path of paths) {
    if (path && existsSync(path)) return path
  }
  return ""
}

export const ACCESS_KEY = "ToDesk-Token-AI"
export const REFRESH_KEY = "Refresh-Token-AI"
export const ORIGIN = "ai.todeskai.com"

const PROCESS_NAMES = ["ToDeskAI_Desktop.exe", "ToDeskAI.exe", "zagent.exe"]

/** 找所有名字带 todesk 的本地数据目录（LevelDB 大概率在其中之一） */
export function candidateRoots({ localAppData = process.env.LOCALAPPDATA, appData = process.env.APPDATA } = {}) {
  const roots = []
  for (const base of [localAppData, appData]) {
    if (!base) continue
    let entries = []
    try {
      entries = readdirSync(base, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory() && /todesk/i.test(entry.name)) roots.push(join(base, entry.name))
    }
  }
  return roots
}

/** 目录下所有 LevelDB 的 *.log（深度 ≤6，路径里含 leveldb） */
export function findLeveldbLogs(root, maxDepth = 6) {
  const out = []
  const walk = (dir, depth) => {
    if (depth > maxDepth) return
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (entry.name.endsWith(".log") && /leveldb/i.test(dir)) out.push(full)
    }
  }
  walk(root, 0)
  return out
}

// ---------- LevelDB .log 解析 ----------
//
// 记录头：crc32c_masked(4 LE) + length(2 LE) + type(1)。
// type: 1=Full 2=First 3=Middle 4=Last；payload 是 WriteBatch：
//   seq(8 LE) + count(varint32) + entries
//   entry：keyLen(varint32) key valLen(varint32) value
// internal key = userKey + 8 字节 trailer（seq7 + type1），读出来丢掉。

const CRC_POLY = 0x82f63b78 // CRC32C (Castagnoli)

export function crc32c(bytes, init = 0xffffffff) {
  let crc = init >>> 0
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (CRC_POLY & -(crc & 1))
  }
  // CRC-32C 标准（RFC 3720）带最终 XOR："123456789" → 0xE3069283
  return (crc ^ 0xffffffff) >>> 0
}

export function crcMask(crc) {
  return ((crc >>> 15) | (crc << 17)) + 0xa282ead8 >>> 0
}

function varint32(buffer, offset) {
  let result = 0
  let shift = 0
  while (offset < buffer.length && shift <= 28) {
    const byte = buffer[offset]
    offset += 1
    result |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value: result >>> 0, offset }
    shift += 7
  }
  return { value: -1, offset }
}

/** 把一个 .log 文件解析成 {key, value} 列表（value 原样字节，交给上层解码） */
export function parseLeveldbLog(buffer) {
  const pairs = []
  let offset = 0
  const length = buffer.length

  // 跨记录拼接（First/Middle/Last）
  let continuation = null

  while (offset + 7 <= length) {
    const storedCrc = buffer.readUInt32LE(offset)
    const recordLength = buffer.readUInt16LE(offset + 4)
    const type = buffer[offset + 6]
    if (recordLength === 0 || offset + 7 + recordLength > length) break

    const payload = buffer.subarray(offset + 7, offset + 7 + recordLength)
    // 校验：掩码 crc32c(header + payload)。不一致就当文件尾处理（Chromium 写的日志都是对的）
    const header = buffer.subarray(offset + 4, offset + 7)
    const expected = crcMask(crc32c(Buffer.concat([header, payload])))
    if (expected !== storedCrc >>> 0) break

    offset += 7 + recordLength

    if (type === 2) {
      continuation = { parts: [payload] }
      continue
    }
    if (type === 3 && continuation) {
      continuation.parts.push(payload)
      continue
    }
    if (type === 4 && continuation) {
      continuation.parts.push(payload)
      const batch = Buffer.concat(continuation.parts)
      continuation = null
      collectBatch(batch, pairs)
      continue
    }
    if (type === 1) {
      collectBatch(payload, pairs)
    }
  }
  return pairs
}

function collectBatch(batch, pairs) {
  let offset = 8 // seq，跳过
  if (offset > batch.length) return
  const count = varint32(batch, offset)
  if (count.value < 0 || count.value > 100000) return
  offset = count.offset

  for (let index = 0; index < count.value; index++) {
    const keyLength = varint32(batch, offset)
    if (keyLength.value < 0 || keyLength.offset + keyLength.value > batch.length) return
    offset = keyLength.offset
    // ⚠ internal key 的长度**已包含** 8 字节 trailer，这里不能再 +8
    const keyBytes = batch.subarray(offset, offset + keyLength.value)
    offset += keyLength.value

    const valueLength = varint32(batch, offset)
    if (valueLength.value < 0 || valueLength.offset + valueLength.value > batch.length) return
    offset = valueLength.offset
    const valueBytes = batch.subarray(offset, offset + valueLength.value)
    offset += valueLength.value

    pairs.push({ key: keyBytes, value: valueBytes })
  }
}

/** 从 value 里解出可打印文本：先试 utf8，再试 utf16le（localStorage 值是 UTF-16） */
export function decodeValue(bytes) {
  if (!bytes || !bytes.length) return ""
  // Chromium 的 localStorage value 常带 varint 长度前缀，先试跳过 0–4 字节
  for (let skip = 0; skip <= 4; skip++) {
    if (skip >= bytes.length) break
    const utf16 = bytes.subarray(skip).toString("utf16le")
    if (isPlausibleText(utf16)) return utf16
  }
  const utf8 = bytes.toString("utf8")
  return isPlausibleText(utf8) ? utf8 : ""
}

function isPlausibleText(text) {
  if (!text || text.length < 8) return false
  let ascii = 0
  for (const char of text) {
    const code = char.charCodeAt(0)
    if (code === 0 || (code < 0x20 && code !== 0x09)) return false
    if (code >= 0x20 && code <= 0x7e) ascii += 1
  }
  // 令牌是纯 ASCII；容忍少量非 ASCII（如说明文字），但主体必须像 ASCII 文本
  return ascii / text.length > 0.9
}

/** 从解析出的键值对里抠 {token, refreshToken} */
export function tokensFromPairs(pairs) {
  let token = ""
  let refreshToken = ""

  for (const pair of pairs) {
    const keyText = pair.key.toString("latin1")
    if (!keyText.includes(ORIGIN)) continue
    if (keyText.includes(ACCESS_KEY)) {
      const decoded = decodeValue(pair.value)
      if (decoded && isTokenish(decoded)) token = decoded.trim()
    }
    if (keyText.includes(REFRESH_KEY)) {
      const decoded = decodeValue(pair.value)
      if (decoded && decoded.trim()) refreshToken = decoded.trim()
    }
  }
  return { token, refreshToken }
}

export function isTokenish(text) {
  // 至少 32 字符、无空白、无控制字符
  return /^[A-Za-z0-9_\-\.=+]{32,}$/.test(String(text).trim())
}

/**
 * 直接在 leveldb 二进制里找 "<key名>…eyJ<JWT>" 并抠出完整 JWT。
 *
 * ⚠ 这是主路径。实测（2026-12-06，客户端 v3.2.3）发现：
 *   - WriteBatch 的 key 里 `origin\0\x01<keyname>` 后面还有 8 字节 trailer 和
 *     1 字节编码标记，然后就紧跟着 JWT 正文；我的 WriteBatch 解析把 JWT 前 50 字节
 *     吞进了 key、value 只剩半截，导致「认证令牌无效」。
 *   - Chromium 的 CRC32C 与我实现的掩码不一致，真文件全 mismatch，直接 break 了。
 * 二进制直扫不依赖这些格式细节，对「找到登录态」这个目标最稳。
 */
const SIG_BYTES = { HS256: 32, HSb56: 32, HS384: 48, HS512: 64, RS256: 256, RS384: 256, RS512: 256, ES256: 64, ES384: 96, ES512: 132 }
// HSb56 = 实测客户端非标准 alg（签名 43 字符 / 32 字节，与 HS256 同宽）

/** 直扫抠出来的 JWT 尾巴会吃到下一条记录的字节（varint 0x32='2'、'_'、字母都在字符类里）：
 *  ① 下一字节是 '.' 时段数 >3 → 只取前三段；② 污染并进签名段时按算法期望签名长度往后剪。
 *  比期望短的签名（测试假签名/真截断）不动——剪短只会造出更废的令牌。 */
function cleanJwt(candidate) {
  const parts = String(candidate || "").split(".")
  if (parts.length < 3) return ""
  let header
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"))
  } catch {
    header = null
  }
  let sig = parts[2]
  const expect = SIG_BYTES[String(header?.alg || "")]
  if (expect) {
    // ⚠ 按**字符数**剪（第六轮 P2-1）：base64 解码长度在 4k+1 字符处就等于 3k 字节，
    //   HS384/ES384/ES512（期望字节被 3 整除）用解码长度剪会永远残留 1 个污染字符。
    const expectedChars = Math.ceil((expect * 4) / 3)
    if (sig.length > expectedChars) sig = sig.slice(0, expectedChars)
    if (!sig.length) return ""
  }
  const jwt = `${parts[0]}.${parts[1]}.${sig}`
  return jwt.length > 40 ? jwt : ""
}

export function extractJwtNearKey(buffer, keyName, { maxGap = 120 } = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return ""
  const latin1 = buffer.toString("latin1")
  let index = latin1.indexOf(keyName)
  // ⚠ 取**最后一个**匹配：同一 log 里令牌被轮换写过多次时，第一个是已被换掉的旧令牌，
  //   拿它去校验/续期必失败，尽管盘上就有新令牌。
  let last = ""
  while (index >= 0) {
    const start = latin1.indexOf("eyJ", index + keyName.length)
    if (start >= 0 && start - index <= maxGap) {
      // 键与 JWT 之间只该有 trailer/编码标记字节；若夹着**另一个**令牌键名，
      // 说明这是 access 键的删除记录（tombstone）邻接 refresh 的值——拾到会把 refresh 当 access。
      const gap = latin1.slice(index + keyName.length, start)
      // gap 只该是 trailer/编码标记字节：夹着别的键名、origin/URL（://、_https）
      // 或任何 ≥4 的可打印串 → 这是 tombstone 邻接别站/别键的值，拾走会把别站令牌当 ToDesk（第六轮 P2-2）
      if (/ToDesk-Token|Refresh-Token|:\/\/|_https/i.test(gap) || /[ -~]{4,}/.test(gap)) {
        index = latin1.indexOf(keyName, index + 1)
        continue
      }
      {
        let end = start
        while (end < latin1.length && /[A-Za-z0-9_\-\.]/.test(latin1[end])) end++
        const jwt = cleanJwt(latin1.slice(start, end))
        if (jwt) last = jwt
      }
    }
    index = latin1.indexOf(keyName, index + 1)
  }
  return last
}

/** 从 leveldb 二进制里直接抠两个令牌 */
export function tokensFromBinary(buffer) {
  return {
    token: extractJwtNearKey(buffer, ACCESS_KEY),
    refreshToken: extractJwtNearKey(buffer, REFRESH_KEY),
  }
}

/** 扫描候选目录，返回 {token, refreshToken, source} */
export function readFromClientDisk() {
  const roots = candidateRoots()
  const seen = []
  // ⚠ 新 log 优先：readdir 顺序旧 log 在前，首个命中会拿到已轮换的旧令牌
  const logs = []
  for (const root of roots) {
    for (const logPath of findLeveldbLogs(root)) {
      let at = 0
      try {
        at = statSync(logPath).mtimeMs
      } catch {
        // 读不到 mtime 就排最后
      }
      logs.push({ logPath, at })
    }
  }
  logs.sort((a, b) => b.at - a.at)
  const best = { token: "", refreshToken: "", source: "" }
  for (const { logPath } of logs) {
    if (best.token && best.refreshToken) break
    let buffer
    try {
      buffer = readFileSync(logPath)
    } catch {
      // 客户端正在运行时文件被独占：这是**预期情况**，用共享读再试
      try {
        const fd = openSync(logPath, "r")
        try {
          const stat = fstatSync(fd)
          buffer = Buffer.alloc(stat.size)
          readSync(fd, buffer, 0, buffer.length, 0)
        } finally {
          closeSync(fd)
        }
      } catch {
        // 真读不到就跳过
      }
    }
    if (!buffer || buffer.length < 32) continue

    // 主路径：二进制直扫 JWT（绕过 LevelDB/CRC 解析的所有坑）
    let found = tokensFromBinary(buffer)
    if (!found.token && !found.refreshToken) {
      // 兜底：用 WriteBatch 解析（某些版本编码不同）
      found = tokensFromPairs(parseLeveldbLog(buffer))
    }
    if (found.token && !best.token) {
      best.token = found.token
      best.source = logPath // source 跟 token 走：CLI 打印的来源才是真来源
      // ⚠ refresh 只认提供 token 的这份 log（第七轮 L7-2）：跨 log 配对会把旧账号 A 的
      //   refresh 配给新账号 B 的 access（B 的 refresh 可能已压进 .ldb 扫不到），
      //   身份闸只验 access uid 拦不住 → 续期串到 A 或 200007 打死 B。这份 log 没有就留空，宁缺毋串。
      best.refreshToken = found.refreshToken || ""
      seen.push(logPath)
      break
    }
    seen.push(logPath)
  }
  return { ...best, seenLogs: seen.length }
}

/**
 * 等客户端登录态：每 2 秒读一次 leveldb，直到拿到 token 或超时。
 * 微信扫码登录走这条：启动客户端 → 用户扫码 → 这里轮询到 JWT。
 */
export async function waitForClientToken({ timeoutMs = 300000, pollMs = 2000, signal } = {}) {
  const startedAt = Date.now()
  let last = null
  while (Date.now() - startedAt < timeoutMs) {
    if (signal?.aborted) throw new TodeskError("已取消", { status: 499 })
    last = readFromClientDisk()
    if (last.token) return last
    // 取消落在睡眠里也要立刻抛（第七轮 L7-6）：不等满一个 poll 周期再查 signal
    await new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer)
        reject(new TodeskError("已取消", { status: 499, code: "aborted" }))
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener?.("abort", onAbort)
        resolve()
      }, pollMs)
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer)
          return reject(new TodeskError("已取消", { status: 499, code: "aborted" }))
        }
        signal.addEventListener("abort", onAbort, { once: true })
      }
    })
  }
  throw new TodeskError(
    `等了 ${Math.round(timeoutMs / 1000)} 秒没读到客户端登录态。确认 ToDesk AI 客户端已登录（微信扫码 / 手机号都行），再点一次登录。`,
    { status: 504 },
  )
}

/** 找到 ToDesk AI 客户端可执行文件（微信扫码登录会启动它） */
export function findClientExecutable() {
  const names = ["ToDeskAI_Desktop.exe", "ToDeskAI.exe"]
  const candidates = []
  // ⚠ 不再写死某个人的 D:\todeskai：它可能装在任意盘符的自定义目录里。
  //   逐个盘符试 \todeskai\ToDesk AI\、Program Files、Program Files (x86)，全是 existsSync，很快。
  for (const drive of "CDEFGAB") {
    for (const name of names) {
      candidates.push(`${drive}:\\todeskai\\ToDesk AI\\${name}`)
      candidates.push(`${drive}:\\Program Files\\ToDesk AI\\${name}`)
      candidates.push(`${drive}:\\Program Files (x86)\\ToDesk AI\\${name}`)
    }
  }
  const localAppData = process.env.LOCALAPPDATA || ""
  if (localAppData) {
    for (const name of names) candidates.push(join(localAppData, "ToDeskAI", name))
  }
  return tryPaths(candidates)
}

export async function clientLoginAvailable() {
  try {
    const roots = candidateRoots()
    for (const root of roots) {
      if (findLeveldbLogs(root).length) return true
    }
  } catch {
    // 磁盘读不到不阻断，交给内存扫描判断
  }
  return (await findClientPids()).length > 0
}

// ---------- 内存扫描兜底（marvis 同款思路，Windows 专属） ----------
//
// ⚠ 全部走**异步** execFile：内存扫描可能跑几十秒到几分钟，用 execFileSync 会把
//   magpie 宿主的事件循环整个卡住（GUI/其它 provider 一起假死）。

import { execFile as execFileCallback } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFileCallback)

export async function findClientPids({ timeoutMs = 10_000 } = {}) {
  const pids = []
  for (const name of PROCESS_NAMES) {
    try {
      const { stdout } = await execFileAsync("tasklist", ["/FI", `IMAGENAME eq ${name}`, "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: timeoutMs,
      })
      // ⚠ 按行锚定前两字段（第七轮 L7-5）：全局正则会把 "Console","1" 的会话号当 PID，
      //   幻影 PID 1 进内存扫描白跑一次必败的 OpenProcess。
      for (const line of String(stdout || "").split(/\r?\n/)) {
        const match = /^"[^"]+","(\d+)"/.exec(line.trim())
        if (match) pids.push(Number(match[1]))
      }
    } catch {
      // 没装 / 没跑 / tasklist 超时
    }
  }
  return pids
}

/** 从内存文本里抠令牌（cookie 形态 / JSON 形态 / 键值形态都要认） */
export function extractTokensFromText(text) {
  if (!text) return { token: "", refreshToken: "" }
  let token = ""
  let refreshToken = ""

  // JSON：{"token":"…","refresh_token":"…"}
  const jsonToken = /"token"\s*:\s*"([^"]{20,})"/.exec(text)
  if (jsonToken) token = jsonToken[1]
  const jsonRefresh = /"refresh_token"\s*:\s*"([^"]{10,})"/.exec(text)
  if (jsonRefresh) refreshToken = jsonRefresh[1]

  // cookie / 键值形态：ToDesk-Token-AI=…;
  if (!token) {
    const cookieToken = new RegExp(`${ACCESS_KEY}\\s*[=:]\\s*"?([A-Za-z0-9_\\-\\.=+]{32,})`).exec(text)
    if (cookieToken) token = cookieToken[1]
  }
  if (!refreshToken) {
    const cookieRefresh = new RegExp(`${REFRESH_KEY}\\s*[=:]\\s*"?([A-Za-z0-9_\\-\\.=+]{20,})`).exec(text)
    if (cookieRefresh) refreshToken = cookieRefresh[1]
  }

  return { token: token.trim(), refreshToken: refreshToken.trim() }
}

/** 全 ASCII 的 C# 内存扫描器（PowerShell 5.1 按 ANSI 读脚本，不能带中文） */
const SCANNER_CS = `
using System;
using System.Text;
using System.Runtime.InteropServices;

public class TodeskMemScan
{
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(int access, bool inherit, int pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern int VirtualQueryEx(IntPtr h, IntPtr addr, ref MBI mbi, int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr h);

    [StructLayout(LayoutKind.Sequential)]
    public struct MBI
    {
        public IntPtr BaseAddress;
        public IntPtr AllocationBase;
        public uint AllocationProtect;
        public uint Pad1;
        public IntPtr RegionSize;
        public uint State;
        public uint Protect;
        public uint Type;
        public uint Pad2;
    }

    private static bool Readable(uint p)
    {
        switch (p)
        {
            case 0x02: case 0x04: case 0x06: case 0x08:
            case 0x20: case 0x40: case 0x80:
            case 0x42: case 0x44: case 0x60: case 0x62: case 0x64:
                return true;
            default:
                return false;
        }
    }

    public static string Scan(int pid, string needle)
    {
        IntPtr h = OpenProcess(0x0410, false, pid);
        if (h == IntPtr.Zero) return string.Empty;

        StringBuilder sb = new StringBuilder();
        long addr = 0;
        MBI mbi = new MBI();
        const long MAX_REGION = 64L * 1024 * 1024;

        while (VirtualQueryEx(h, new IntPtr(addr), ref mbi, Marshal.SizeOf(typeof(MBI))) != 0)
        {
            long size = (long)mbi.RegionSize;
            if (size <= 0) break; // RegionSize 0 时 addr+=size 会死循环（第七轮防御）
            if (mbi.State == 0x1000 && size > 0 && size < MAX_REGION && Readable(mbi.Protect))
            {
                byte[] buf = new byte[size];
                IntPtr read;
                if (ReadProcessMemory(h, new IntPtr(addr), buf, (int)size, out read))
                {
                    string s = Encoding.UTF8.GetString(buf, 0, (int)read);
                    if (s.IndexOf(needle, StringComparison.Ordinal) >= 0) sb.Append(s);
                }
            }
            addr += size;
            if (addr > 0x7FFFFFFFFFFFL) break;
        }
        CloseHandle(h);
        return sb.ToString();
    }
}
`

function ps1(pid) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -Path (Join-Path $PSScriptRoot 'Scan.cs')",
    `$text = [TodeskMemScan]::Scan(${pid}, '${ACCESS_KEY}')`,
    `if ([string]::IsNullOrEmpty($text)) { $text = [TodeskMemScan]::Scan(${pid}, '${REFRESH_KEY}') }`,
    `if ([string]::IsNullOrEmpty($text)) { $text = [TodeskMemScan]::Scan(${pid}, '"token"') }`,
    "$b = [System.Text.Encoding]::UTF8.GetBytes($text)",
    "[Console]::Out.Write([Convert]::ToBase64String($b))",
    "",
  ].join("\r\n")
}

import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"

/** 扫客户端进程内存，返回 {token, refreshToken, source} */
export async function scanClientMemory({ pids, signal, timeoutMs = 180_000 } = {}) {
  if (process.platform !== "win32") {
    throw new TodeskError("内存扫描只支持 Windows；改用「从本机客户端导入」的磁盘读取或其它登录方式。", { status: 500 })
  }
  const pidList = Array.isArray(pids) ? pids : await findClientPids()
  if (!pidList.length) return { token: "", refreshToken: "", source: "" }

  const dir = mkdtempSync(join(tmpdir(), "magpie-todeskai-scan-"))
  try {
    writeFileSync(join(dir, "Scan.cs"), SCANNER_CS, "utf8")
    let lastError = ""
    for (const pid of pidList) {
      if (signal?.aborted) throw new TodeskError("已取消", { status: 499 })
      writeFileSync(join(dir, "run.ps1"), ps1(pid), "utf8")
      let base64 = ""
      try {
        const { stdout } = await execFileAsync(
          "powershell",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(dir, "run.ps1")],
          {
            encoding: "utf8",
            windowsHide: true,
            timeout: timeoutMs,
            maxBuffer: 128 * 1024 * 1024,
            ...(signal ? { signal } : {}),
          },
        )
        base64 = String(stdout || "").trim()
      } catch (error) {
        lastError = String(error?.stderr ?? "").trim() || String(error?.message ?? error)
        continue
      }
      const text = base64 ? Buffer.from(base64, "base64").toString("utf8") : ""
      const found = extractTokensFromText(text)
      if (found.token || found.refreshToken) return { ...found, source: `pid:${pid}` }
    }
    throw new TodeskError(
      `读到了 ToDesk AI 进程，但内存里没有登录态。请在客户端里登录一次再试，或改用其它登录方式。` +
        (lastError ? `（最后一次错误：${lastError.slice(0, 200)}）` : ""),
      { status: 502 },
    )
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // 临时目录删不掉不影响主流程
    }
  }
}

/** 统一入口：磁盘优先，内存兜底 */
export async function importFromClient({ signal } = {}) {
  const fromDisk = readFromClientDisk()
  if (fromDisk.token || fromDisk.refreshToken) return fromDisk

  const fromMemory = await scanClientMemory({ signal })
  if (fromMemory.token || fromMemory.refreshToken) return fromMemory

  return { token: "", refreshToken: "", source: "", seenLogs: 0 }
}

export { statSync }
