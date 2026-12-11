#!/usr/bin/env node
// 交付前自检（skill §8-B2）：真 import 插件、断言契约形状、扫本机路径与疑似真令牌。
// 用法：node scripts/check.mjs       退出码 0 = 全过

import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const problems = []
const oks = []

function ok(condition, message) {
  if (condition) oks.push(message)
  else problems.push(message)
}

// ---------- manifest ----------
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
ok(pkg.type === "module", "package.json type=module")
ok(pkg.main === "./index.mjs" && pkg.exports === "./index.mjs", "main/exports 指向 index.mjs")
ok(typeof pkg.magpie?.name === "string" && pkg.magpie.name.trim(), "magpie.name 有值")
ok(/^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/.test(pkg.magpie?.icon || ""), "magpie.icon 是内联 SVG data URL")
ok(Number.isInteger(pkg.magpie?.maxConcurrency) && pkg.magpie.maxConcurrency >= 1, "maxConcurrency 是正整数")
ok(!JSON.stringify(pkg).includes("pointsPort"), "manifest 不再包含已删除的 pointsPort")

// ---------- 插件形状 ----------
const mod = await import(new URL("../index.mjs", import.meta.url).href)
const exported = Object.keys(mod).filter((key) => typeof mod[key] === "function")
ok(exported.length === 1, `入口只导出一个插件工厂（实际：${exported.join(",") || "无"}）`)
ok(Boolean(mod._internal), "_internal 暴露纯函数给测试")

const plugin = await (mod[exported[0]] || mod.TodeskPlugin)({}, pkg.magpie?.options ?? {})
ok(typeof plugin.config === "function", "config 钩子存在")
ok(typeof plugin.auth?.loader === "function", "auth.loader 存在")
ok(typeof plugin.auth?.usage === "function", "auth.usage 存在")
ok(typeof plugin.auth?.refresh === "function", "auth.refresh 存在")
ok(Array.isArray(plugin.auth?.options), "auth.options 是数组（插件选项开关）")
ok(plugin.auth?.provider === "todeskai", "auth.provider = todeskai（凭据按 id 存，不能改）")

const providerConfig = {}
await plugin.config(providerConfig)
const models = providerConfig.provider?.todeskai?.models ?? {}
ok(Object.keys(models).length >= 1, `config 未登录也给出静态模型（${Object.keys(models).length} 个）`)

const FIVE = ["text", "image", "audio", "video", "pdf"]
for (const [id, model] of Object.entries(models)) {
  ok(!("apiId" in model), `${id}: 不含已被 0.1.5560 忽略的 apiId`)
  ok(model.api?.id, `${id}: api.id 已声明`)
  ok(id.startsWith("tds-") && model.api.id === id.slice(4).replace(/--/g, "-"), `${id}: 暴露 id 带 tds- 前缀+双横线、api.id 是上游 id（避开 magpie 内置目录覆盖）`)
  ok(model.free === false, `${id}: free=false（消耗积分，不是免费额度）`)
  const inputKeys = FIVE.every((k) => typeof model.capabilities?.input?.[k] === "boolean")
  const outputKeys = FIVE.every((k) => typeof model.capabilities?.output?.[k] === "boolean")
  ok(inputKeys && outputKeys, `${id}: capabilities.input/output 五类布尔齐全`)
  ok(model.capabilities?.output?.text === true, `${id}: output.text=true（否则被踢出 chat 列表）`)
  ok(model.tool_call === false && model.capabilities?.toolcall === false, `${id}: 上游无工具调用，tool_call/toolcall 必须 false`)
  ok(!("variants" in model), `${id}: 不声明 variants（chat.send 严格 schema，没有思考强度开关）`)
  ok(Array.isArray(model.modalities?.input) && model.modalities.input.length > 0, `${id}: modalities.input 有值`)
  ok(typeof model.limit?.context === "number", `${id}: limit.context 是数字`)
}

// ---------- 源码卫生 ----------
const walk = (dir, out = []) => {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git") continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(mjs|js|json|md)$/.test(entry)) out.push(full)
  }
  return out
}
const files = walk(root)
const LOCAL_PATH = /[A-Za-z]:\\\\Users\\\\|[A-Za-z]:\\Users\\|D:\\\\DSH|D:\\DSH/
const TOKEN_LIKE = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/
const hygieneBefore = problems.length
let scanned = 0
for (const file of files) {
  const rel = file.replace(root, ".").replace(/\\/g, "/")
  // 严格只查会随包发布的源码；README/docs/tests 里出现示例路径与假令牌是正常的
  const strict = /^\.\/(index\.mjs|src\/)/.test(rel)
  const text = readFileSync(file, "utf8")
  scanned += 1
  if (strict && LOCAL_PATH.test(text)) problems.push(`本机绝对路径：${rel}`)
  if (strict && TOKEN_LIKE.test(text)) problems.push(`疑似真令牌：${rel}`)
}
ok(problems.length === hygieneBefore, `扫描 ${scanned} 个文件，源码无本机路径 / 真令牌`)

// 装配完整性：refresh 路①依赖 readFromClientDisk，漏 import 会被 try/catch 吞成静默失效
const indexText = readFileSync(join(root, "index.mjs"), "utf8")
ok(
  /import\s*\{[^}]*\breadFromClientDisk\b[^}]*\}\s*from\s*"\.\/src\/client\.mjs"/.test(indexText),
  "index.mjs 已 import readFromClientDisk（refresh 路①不会静默死掉）",
)
ok(
  !/response\.text\(\)\.catch\(\(\)\s*=>\s*""\)/.test(readFileSync(join(root, "src", "http.mjs"), "utf8")),
  "http.mjs 不再把 body 读失败吞成空字符串假成功",
)
// findBrowser 是 async：同步调用拿到 Promise（truthy）→ spawn(Promise) 必炸，登录路静默坏
const browserText = readFileSync(join(root, "src", "browser.mjs"), "utf8")
ok(/await findBrowser\(\)/.test(indexText), "index.mjs 浏览器登录路 await findBrowser()")
ok(!/browserPath\s*=\s*findBrowser\(\)/.test(browserText), "browser.mjs 默认参数不再同步调 findBrowser()")
ok(
  /await findBrowser\(\)/.test(readFileSync(join(root, "tools", "browser-probe.mjs"), "utf8")),
  "tools/browser-probe.mjs await findBrowser()",
)

// 第四轮：流内空正文守卫 / TodeskError 装配 / 目录不挂调用方取消 / daily 业务码守卫 /
// 部分失败 outcome / CDP closed 闸 / 字面 null 不误判非 JSON
ok(/import\s*\{[^}]*\bTodeskError\b[^}]*\}\s*from\s*"\.\/src\/errors\.mjs"/.test(indexText), "index.mjs 已 import TodeskError（流内守卫不会 ReferenceError）")
ok(/const turn = earlyTurn \|\| \(await turnPromise\)[\s\S]{0,220}if \(!turn\.text\)/.test(indexText), "流式空正文在流内再判一次（reasoning-only 不假成功）")
ok(/async function catalogFor\(token\)/.test(indexText) && /AbortSignal\.timeout\(15000\)/.test(indexText), "目录拉取用自己的超时，不挂调用方 abort")
ok(/dailyData\?\.success === false/.test(indexText), "checkin daily 有 success:false 守卫")
ok(/outcome: failures > 0 \? "failed"/.test(indexText), "checkin 部分失败报 failed 让宿主重试")
ok(/if \(closed \|\| socket\.readyState !== 1\)/.test(browserText), "connectCdp 关窗后 send 立刻拒（不白等 15s）")
ok(/let parseOk = true/.test(readFileSync(join(root, "src", "http.mjs"), "utf8")), "http.mjs 字面 null 是合法 JSON，不误判非 JSON")

// 第五轮：JWT 尾巴污染剪枝 / query+fragment 双段 / ack 窗口缓冲 / 磁盘闸顺序与身份收紧 /
// 目录超时不污染 / 工厂不清 stub / 200006 续期码 / daily 裸「重复」/ usage 三路钳 / 真扣费事件
const clientText = readFileSync(join(root, "src", "client.mjs"), "utf8")
const chatText = readFileSync(join(root, "src", "chat.mjs"), "utf8")
const credentialText = readFileSync(join(root, "src", "credential.mjs"), "utf8")
const errorsText = readFileSync(join(root, "src", "errors.mjs"), "utf8")
const httpText = readFileSync(join(root, "src", "http.mjs"), "utf8")
const usageText = readFileSync(join(root, "src", "usage.mjs"), "utf8")
const sessionText = readFileSync(join(root, "src", "session.mjs"), "utf8")
const automationText = readFileSync(join(root, "src", "automation.mjs"), "utf8")
const smokeText = readFileSync(join(root, "tools", "smoke.mjs"), "utf8")
ok(/function cleanJwt\(candidate\)/.test(clientText) && /SIG_BYTES/.test(clientText), "leveldb 直扫 JWT 尾巴污染按算法签名长度剪枝")
ok(/const fragment = hashAt >= 0 \? parsePairs/.test(credentialText), "credential query/fragment 双段解析（fragment 令牌不丢）")
ok(/const preAck = \[\]/.test(chatText) && /preAck\.splice\(0\)/.test(chatText), "chat.send→ack 窗口事件缓冲后按 runId 放行")
ok(/if \(shouldFollowDisk\(tokenExpiryMs\(disk\.token\), tokenExpiryMs\(current\)\)\) \{/.test(indexText) && /resolveLoginState\(\{ token: disk\.token, refreshToken: disk\.refreshToken, allowRefresh: false \}\)/.test(indexText), "磁盘新旧闸在 resolveLoginState 之前，且路①只验不轮换（不消耗盘上 refresh 轮换）")
ok(/expectedChars = Math\.ceil\(\(expect \* 4\) \/ 3\)/.test(clientText) && /HSb56: 32/.test(clientText), "cleanJwt 按字符数剪签名（整除算法 + 实测 HSb56）")
ok(/ToDesk-Token\|Refresh-Token\|:\/\/|_https/.test(clientText), "gap 守卫拒绝别站 origin/键邻接令牌")
ok(/const piece = fragment \? rawPiece\.split\(\/\[\?\#\]\/\)\[0\]/.test(credentialText), "fragment 值只剥开头 ?/#，令牌不丢")
ok(/error\?\.status === 429 \|\| isRateLimitMessage\(message\)/.test(automationText), "刷对话遇 429 先判限流（文案夹余额字样也停）")
ok(/refreshAttempted/.test(sessionText) && /allowRefresh: allowRefresh && !refreshAttempted/.test(sessionText), "resolveLoginState 同链只发一次 refresh POST")
ok(/withCreditHint\(text\)/.test(chatText) && /export function withCreditHint/.test(errorsText), "WS 路 429 复用积分命中词 helper")
ok(/sameAccount: Boolean\(meta\) && Boolean\(disk\) && meta === disk/.test(indexText), "磁盘身份闸：缺任一边 uid 拒跟随")
ok(/error\?\.code === "aborted" \|\|/.test(indexText) && /error\?\.status === 499/.test(indexText), "目录自身超时（499/aborted）不写失败缓存")
ok(/if \(injectedFetch\) configureHttp/.test(indexText), "工厂没注入 fetch 时不清掉已装配 stub")
ok(/code === 200006/.test(httpText), "业务码 200006 映射 401 交宿主续期")
ok(/if \(networkError instanceof TodeskError\) throw networkError/.test(httpText), "注入 fetch 抛的 TodeskError 原样透传不重包 502")
ok(!/今日已领\|already\|重复/.test(indexText), "daily 已领正则不含裸「重复」（节流文案不记已领）")
ok(/Math\.max\(0, Math\.min\(100, dailyUsedPercentRaw\)\)/.test(usageText), "每日 used 三路统一钳 [0,100]")
ok(/eventName === "balance\.change"/.test(chatText) && /credit_delta/.test(indexText), "网关真实扣费事件进用量（token 估算标口径）")
ok(/if \(!user \|\| typeof user !== "object"\)/.test(sessionText), "账号交换路 null-user 守卫")
ok(/isAuthFailure\(error\)/.test(automationText), "刷对话遇登录态失效立即停（不空转 39 轮）")
ok(/child\.on\("error"/.test(readFileSync(join(root, "tools", "browser-probe.mjs"), "utf8")), "browser-probe 接 spawn error（坏路径不 uncaughtException）")
ok(!/results\.push\(\["FAIL", `live/.test(smokeText), "smoke --live 单计数（失败不同时打印 ✗ 和 ✓）")

// 第七轮：hung 定时器清理 / 上传吞取消兜底 / input_text 对齐 / refresh 单飞 / 浏览器 Browser.close / poll 定时器
const apiText = readFileSync(join(root, "src", "api.mjs"), "utf8")
ok(/clearTimeout\(hungTimer\)/.test(httpText) && /let hungTimer = null/.test(httpText), "http request 赛跑定时器在 finally 清理（不留 30s 活定时器）")
ok(/Promise\.race\(\[work, hung\]\)/.test(automationText) && /hungTimer/.test(automationText), "上传路有吞取消赛跑兜底（timeoutMs+100 落 504）")
ok(/error\?\.name === "TimeoutError"\)/.test(automationText), "上传兜底 TimeoutError 映射 504")
ok(/input_text/.test(chatText), "textOf 认 input_text/output_text（与 messages.mjs TEXT_TYPES 对齐）")
ok(/refreshInflight/.test(apiText) && /refreshInflight\.delete\(key\)/.test(apiText), "refreshAccessToken 同 refreshToken 单飞（并发不双 POST）")
ok(/sendBrowserClose/.test(browserText) && /Browser\.close/.test(browserText), "浏览器收尾先 CDP Browser.close（child.kill 只杀 launcher）")
ok(/await closeBrowserGracefully\(\)/.test(browserText) && /if \(settled\) return/.test(browserText), "成功路 await 真浏览器退出后再删 profile")
ok(/if \(pollTimer\) clearTimeout\(pollTimer\)/.test(browserText), "poll 链 setTimeout 收尾时清理")

// 第七轮两路独立审查确认项：单飞不继承 signal / 同 log 配对 / 取消后孤儿连接 / 领取正向确认 /
// PID 行锚定 / 等待认取消 / 引号对称剥 / 测试断言不被吞 / usage 可续期不标死 / 404 移除监听 /
// 死键清缓存 / 选项合并 / 文本块过滤 / 扫描器零区守卫
const tasksText = readFileSync(join(root, "src", "tasks.mjs"), "utf8")
const round4Text = readFileSync(join(root, "tests", "round4.test.mjs"), "utf8")
const clientJwtTestText = readFileSync(join(root, "tests", "client-jwt.test.mjs"), "utf8")
ok(/task\.catch\(\(\) => \{\}\)/.test(apiText) && /signal\.addEventListener\("abort", onAbort/.test(apiText), "refresh 单飞不继承调用方 signal（一方取消不打断共享 POST）")
ok(/best\.refreshToken = found\.refreshToken \|\| ""/.test(clientText) && /宁缺毋串/.test(clientText), "磁盘 refresh 只认提供 token 的那份 log（不跨 log 串账号）")
ok(/if \(settled\) \{\s*try \{\s*cdp\?\.close\(\)/.test(browserText), "取消落在 connectCdp 在途时关掉刚建的连接（孤儿连接守卫）")
ok(/export function claimConfirmed/.test(tasksText) && /claimConfirmed\(result\)/.test(tasksText), "daily/signin 200 信封要正向确认才算 ok")
ok(/data\.key \|\| data\.url \|\| data\.fileId \|\| data\.id/.test(automationText), "上传空信封不算成功（要有文件信息）")
ok(clientText.includes(String.raw`/^"[^"]+","(\d+)"/.exec(line.trim())`), "tasklist PID 按行锚定前两字段（会话号不当 PID）")
ok(/clearTimeout\(timer\)\s*reject\(new TodeskError\("已取消"/.test(clientText), "waitForClientToken 睡眠认 abort（不等满 poll 周期）")
ok(/startsWith\("'"\) && trimmed\.endsWith\("'"\)/.test(credentialText), "单引号/反引号包裹对称剥")
ok(/assert\.match\(found\.token/.test(clientJwtTestText) && !/catch \{\s*\/\/ 客户端没装\/没登录就跳过\s*\}\s*\}\)/.test(clientJwtTestText), "真实客户端用例断言在 try 外（不被 catch 吞成假绿）")
ok(/isExpired\(normalized\.credential\) && hasRefresh/.test(indexText), "usage 本地过期但可续期不标粘性 expired")
ok(/outerSignal\?\.removeEventListener\?\.\("abort", onOuterAbort\)\s*return jsonError/.test(indexText), "未知模型 404 早退移除 abort 监听器")
ok(/sessionKeys\.delete\(cacheKeyOf\(sessionId, token\)\)/.test(chatText), "chat.send 失败清缓存会话键（死键不持续 502）")
ok(/inputHasKeys \? \{ \.\.\.rawOptions, \.\.\.extra\.input \} : rawOptions/.test(indexText), "部分键 extra.input 与 rawOptions 合并（不整份遮蔽）")
ok(/kind === "text" \|\| kind === "" \|\| kind === "input_text" \|\| kind === "output_text"/.test(chatText), "final 只收文本块（tool_result/image 的 .text 不混进正文）")
ok(/if \(size <= 0\) break;/.test(clientText), "内存扫描 RegionSize 0 不死循环")
ok(/clearTimeout\(graceTimer\)/.test(browserText), "Browser.close 赛跑定时器赢定后清理")
ok(/timeoutMs: 12000,\s*idleTimeoutMs: 300/.test(round4Text) && /没有新内容/.test(round4Text), "round4 idle 用例真走 idleWatch 分支（timeoutMs>5s tick）")

// 第八轮：usage 越界不钳死 / 文本块 text 字段对齐 / 200012 非 502 / CDP 握手超时 + signal
const messagesText = readFileSync(join(root, "src", "messages.mjs"), "utf8")
const round8Text = readFileSync(join(root, "tests", "round8.test.mjs"), "utf8")
ok(/remaining < 0 \|\| remaining > total/.test(usageText) && /数据异常/.test(usageText), "usage 越界剩余/用量不钳成 0/100，标数据异常")
ok(/export function isTextPart/.test(messagesText) && /isTextPart\(part\)/.test(chatText), "messages/chat 共用文本块判据（无 text 字段的块入口就拒）")
ok(/code === 200012/.test(httpText) && /not_due/.test(httpText), "refresh 未到期 200012 不折成 502 上游故障")
ok(/openTimer = setTimeout/.test(browserText) && /CDP 握手超时/.test(browserText), "connectCdp 半开握手有超时兜底")
ok(/export async function findPageTarget\([^)]*signal/.test(browserText) && /signal\?\.aborted/.test(browserText), "findPageTarget 认 signal，取消后不空等完整超时")
ok(/数据异常/.test(round8Text) && /CDP 握手超时/.test(round8Text), "round8 回归测试覆盖新修行为")

// 第九轮：已领失败文案 / 积分回显 / CDP 超时清 socket / CLI 退出码
const tasks9Text = readFileSync(join(root, "src", "tasks.mjs"), "utf8")
const round9Text = readFileSync(join(root, "tests", "round9.test.mjs"), "utf8")
const round9CdpText = readFileSync(join(root, "tests", "round9-cdp.test.mjs"), "utf8")
const autoPointsText = readFileSync(join(root, "tools", "auto-points.mjs"), "utf8")
ok(/isAlreadyClaimedMessage/.test(tasks9Text) && /失败\|错误\|异常\|繁忙/.test(tasks9Text), "签到/积分已领文案排除失败词，不把真失败记成已领")
ok(/isAlreadyClaimedMessage/.test(indexText) && /report\.claims\?\.granted/.test(indexText), "action/checkin 用 points_granted 兜底 earned 缓存")
ok(/rejectAll\(new Error\(`CDP 握手超时/.test(browserText) && /socket\.close\(\)/.test(browserText), "connectCdp 握手超时主动关半开 socket")
ok(/abortPending\(\)/.test(browserText) && /closePromise/.test(browserText), "Browser.close 竞态收掉在途 send 的 timer")
ok(/process\.exit\(failed \? 1 : 0\)/.test(autoPointsText), "auto-points --signin 真失败退出 1，不再恒定 0")
ok(/今日已领取失败/.test(round9Text) && /closedCalls/.test(round9CdpText), "round9 回归覆盖已领失败文案与 CDP 超时关 socket")

// ---------- 输出 ----------
for (const line of oks) console.log(`✓ ${line}`)
for (const line of problems) console.log(`✗ ${line}`)
console.log(`\n${oks.length} 通过 / ${problems.length} 失败`)
process.exit(problems.length ? 1 : 0)
