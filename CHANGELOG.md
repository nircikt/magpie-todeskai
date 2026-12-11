# Changelog

## 0.19.0 — 2026-12-11

第九轮全面自检（两路独立只读审查 + lead 逐行复核 + 本地替身探针，零付费调用）：修 4 处确认 bug（签到/领积分「已领取失败」误判为已领、 earned 缓存导致加分回显 +0、CDP 握手超时半开 socket 泄漏、CLI --signin 真失败仍 exit 0），另修 1 处 P2（Browser.close 竞态残留 timer）；补 6 个回归测试与 6 条契约断言。门禁 216 测试 / 157 契约断言全绿。

- **已领失败误判为已领**：`claimConfirmed` 与 `index.checkin` 的「今日已领/already claimed」正则无否定词约束，`{"code":200,"success":false,"msg":"今日已领取失败：服务器繁忙"}` 被判幂等成功 → magpie 记当天已完成、真失败永不再试。抽 `isAlreadyClaimedMessage` 统一判据，排除失败/错误/异常/繁忙/busy 等词。
- **加分回显 +0**：`action()`/`checkin()` 只按 `report.after - report.before` 算积分，服务端 earned 列表缓存未刷新时明明 `points_granted=10` 却显示「没有新增积分」。改用 `max(账本差, claims.granted)` 兜底。
- **CDP 握手超时 socket 泄漏**：0.18.0 新增的 openTimer 只 reject promise，不关 socket、不置 closed；半开连接晚到 open 还会翻 `readyState=1`。超时回调改为 `rejectAll + socket.close()`，晚到 open 直接忽略。
- **Browser.close 竞态残留 timer**：graceTimer 赢时 `cdp.send("Browser.close")` 内部 15s timer/pending 没取消；给 CDP 对象加 `abortPending()`，race 后主动收掉。
- **CLI --signin 恒 exit 0**：`tools/auto-points.mjs` 把任何失败都打印成「今天已签或 …」且无条件 exit 0，自动化把失败当成功。改用共用已领判据区分真失败，真失败 exit 1。

### 门禁（0.19.0）

- 测试：216 通过 / 0 失败（新增 6 个 round9 用例）。
- 契约断言：157 通过 / 0 失败（新增 6 条）。
- 冒烟：无真实上游调用；fake/stub 探针覆盖全部修复点。

## 0.18.0 — 2026-12-11

第八轮全面自检（两路独立只读审查 + lead 逐行复核 + 本地替身探针，零付费调用）：修 6 处确认 bug（usage 越界钳死、文本块对齐、200012 误判、CDP 半开握手死等、findPageTarget 无视取消、browser-probe profile 泄漏），补 6 个回归测试与 6 条契约断言。门禁 210 测试 / 151 契约断言全绿。

- **usage 越界钳死**：`remaining>total` / `used<0` / `used>100` 被钳成 0/100，把异常窗口伪装成新账号或已用尽（影响 magpie 账号路由）。改为省略 `used`、保留 `limit/amount` 并在 display 标「数据异常」。两处旧测试对错误行为的断言同步修正。
- **文本块判据不一致**：`messages.mjs` 放行但 `chat.mjs textOf` 丢掉的“有 type 无 text”块会让整轮正文丢失；抽 `isTextPart` 共用判据，入口即拒。
- **200012（refresh 未到期）误判 502**：上游业务码被当上游故障触发重试/告警；改 409 `not_due`，保留 `business` 给 `index.refresh()` 吞掉。
- **CDP 半开握手无超时**：`connectCdp` 只监听 open/error/close，TCP 半开时等到用户 300s 总超时；加 15s（可配）握手超时。
- **findPageTarget 无视 signal**：取消后仍按 400ms 节奏空等到完整 15s；接 signal 并在每次循环/异常后检查。
- **browser-probe 只杀 launcher**：Chrome 158 真浏览器成孤儿、profile EBUSY；成功路先 `Browser.close`（≤2.5s）并清 graceTimer。

### 门禁（0.18.0）

- 测试：210 通过 / 0 失败（新增 6 个 round8 用例）。
- 契约断言：151 通过 / 0 失败（新增 6 条）。
- 冒烟：无真实上游调用；fake/stub 探针覆盖全部修复点。

## 0.17.0 — 2026-12-11

第七轮全面自检（两路独立只读审查子代理 `audit7-core` / `audit7-login` + lead 逐行复核 + 本地替身探针，零付费调用）：修 17 处确认 bug（lead 6 + login 路 8 + core 路 3），收敛 5 处怀疑项（死键缓存、选项遮蔽、非文本块混入正文、Browser.close 赛跑定时器、内存扫描零区死循环），补 3 处测试假绿/卫生。门禁 204 测试 / 145 契约断言 / 11 冒烟全绿。

### lead 逐行复核（L-1…L-6）

- **L-1 http.request 赛跑定时器泄漏**：吞取消兜底的 `hung` 定时器（timeoutMs+100）请求完成后不清，短命进程白活最长 30s。实测请求 13ms 完成、进程滞留 389ms → finally 清 `hungTimer`，滞留 0ms。
- **L-2 uploadFile 无吞取消兜底**：注入 fetch 不认 signal 时上传永久挂死（签到/用量/自动任务全卡）。实测 timeoutMs=300 仍挂 >2s → 加 `Promise.race([work, hung])` 兜底，412ms 落 504，双定时器清理。
- **L-3 textOf 丢 input_text/output_text 块**：入口 `findNonTextPart` 放行这两种文本块，压平时 `textOf` 只认 `type==="text"` → 整轮内容被丢、空 messages 假 400。实测 turns=0 → 对齐 `messages.mjs TEXT_TYPES`，turns=1 文本保留。
- **L-4 浏览器收尾只杀 launcher**：`child.kill()` 杀的是 spawn 到的启动器（Windows 上常已先退），真实浏览器进程成孤儿、profile 被占 EBUSY 删不掉（2026-12-06 遗留 4 个 `magpie-todeskai-browser-*` 目录的根因）。成功路先 await CDP `Browser.close`（≤2.5s）再删档；失败路尽力发 + 保留重试。
- **L-5 refreshAccessToken 并发双 POST**：refresh_token 轮换不可逆，两个并发请求各发一次 POST → 第二次必 200007、第一次的新凭据可能从未落库。实测并发 2 次 POST → 同 refreshToken 单飞共享在途 Promise，1 次 POST 两边同结果；落定即删，后续真重试仍发新 POST。
- **L-6 poll 链 setTimeout 收尾不清**：浏览器登录轮询的定时器在 cleanup 后还会白醒一次（最长 pollMs）。`pollTimer` 随 cleanup 清理。

### login/凭据路独立审查（L7-1…L7-8）

- **L7-1（P2）单飞共享首调用方 signal**：L-5 新加的单飞若继承第一个调用方的 signal，一方取消会 abort 共享 POST，没取消的另一方拿 499 而服务端可能已轮换 → 旧 refresh 重试必死。共享 POST 只挂自己的超时，各调用方的取消只 race 本地等待。探针：取消方 499、未取消方仍拿新凭据、posts=1。
- **L7-2（P2）跨 log token/refresh 错配串账号**：最新 log 只有 B 的 access（B 的 refresh 已压进 `.ldb` 扫不到），旧 log 有 A 的 refresh → 配成 B_access+A_refresh；身份闸只验 access uid 拦不住。refresh 只认提供 token 的那份 log，宁缺毋串。探针：tokenIsB=true、refreshIsForeignA=false。
- **L7-3（P3）取消后 connectCdp 孤儿连接**：取消落在 findPageTarget 在途时 cleanup 先跑（cdp 还是 null），poll 恢复后给 cdp 赋一个再也没人关的 WebSocket。每个 await 后复查 settled。探针：取消后孤儿连接 1 → 0。
- **L7-4（P2）daily/signin/upload 空信封假成功**：`{code:0,data:null}` 被记 ok:true → magpie 当天记已完成不再重试。新增 `claimConfirmed`（正向积分/success 标志/幂等已领文案才算确认），上传要有 key/url/fileId/id 才算成功。
- **L7-5（P3）tasklist 会话号当 PID**：全局正则把 `"Console","1"` 的会话号也当 PID，幻影 PID 进内存扫描白跑必败的 OpenProcess。按行锚定前两字段。探针：旧 546 个「PID」含 274 幻影 → 新 273 个真 PID。
- **L7-6（P3）waitForClientToken 取消等满 poll 周期**：sleep 不认 abort，取消延迟最长 pollMs。睡眠与 abort 监听 race。探针：取消延迟 1501ms → 100ms。
- **L7-7（P3）单引号包裹令牌照收**：stripQuotes 只剥双引号，`'eyJ…'` 带引号入库 → 校验 401 报错难懂。单引号/反引号对称剥。
- **L7-8（P3）client-jwt 真实客户端用例假绿**：断言全在 try 内被 catch 空吞，废令牌也绿。断言移出 try，只吞读文件错误。

### core 路独立审查（C7-1…C7-3）

- **C7-1（P2）usage 把可续期账号标粘性 expired**：本地 exp 已过但 refresh 还活着时，usage 一律 `signIn:"expired"`（magpie #6078 粘性标记）→ 好账号被永久记「已退出」。对齐 200006 处理：只报错 + note 等续期钩子，不标 expired。
- **C7-2（P3）未知模型 404 早退泄漏 abort 监听器**：监听器只在 runTurn 的 finally 移除，404 早退绕过 → 长命 signal 上每发一次未知模型请求累积一个闭包（第六轮 P3-6 同款漏点）。404 return 前移除。回归：3 次 404 后 added===removed。
- **C7-3（P3）round4 idle 用例假绿**：timeoutMs=5000 与 idleWatch 首次 tick 同刻，totalTimer 先触发，用例锁的是 total 路；变异删掉 idleWatch 仍全绿。改 timeoutMs=12000 并新增「无输出 idle 504 文案」用例锁 idleWatch 分支本身。

### 怀疑项收敛（机制已证、真实触发未证，一并加固）

- **B1 死键缓存不 invalidate**：chat.send 失败清掉缓存会话键，下一轮重新 create（探针：网关换代后不再持续 502）。
- **B2 部分键 extra.input 整份遮蔽 rawOptions**：改合并 `{...rawOptions, ...extra.input}`，用户显式关掉的开关不被绕过。
- **B4 非文本块 .text 混进正文**：final 只收 text/""/input_text/output_text 块，tool_result/image 的 .text 不再当模型回答。
- **Browser.close 赛跑定时器赢定不清**：graceTimer 清理（与 L-1 同类）。
- **内存扫描 RegionSize 0 死循环**：`size <= 0` 即 break。

### 测试卫生

- round6 身份闸用例空转：diskB 校验原先回 401，闸根本没被走到；stub 改回合法 uid 1002，并断言 diskB 校验确实发生。
- 3 个 checkin 旧用例的 daily 空信封 stub 改为真实形状（带积分/已领文案）——旧 stub 编码的正是 L7-4 的假成功。

### 门禁（0.17.0）

- 测试：204 通过 / 0 失败（第七轮新增 16 个：hung 定时器、上传兜底、input_text、refresh 单飞×2、单飞 signal 隔离、claimConfirmed、上传空信封、引号对称剥、usage 可续期、404 监听器、选项合并、非文本块、死键缓存、idle 无输出 504）。
- 契约断言：145 通过 / 0 失败（第七轮新增 25 条）。
- 冒烟：11/11 通过。
- 残留已知问题见根目录 `KNOWN_ISSUES.md` #171（balance.change 晚于 final 即丢、checkin/action 并发防重入、scanClientMemory maxBuffer/临时目录、.ldb 不扫）。

## 0.16.0 — 2026-12-11

第六轮全面自检（两路独立只读审查子代理 `audit6-auth` / `audit6-stream` + lead 逐行复核 + 本地替身探针，零付费调用）：修 12 处确认 bug（含 cleanJwt 整除算法残留、磁盘跟随双 POST 打死续期、WS 429 缺积分命中词、tombstone 拾别站令牌、fragment 剥令牌等 P2 与 P3 级），收敛 3 处怀疑项（pickId 展示名兜底、注入 fetch 吞取消死等、目录项缺 id）；新增 10 个回归测试。门禁 188 测试 / 120 契约断言 / 11 冒烟全绿。

### P2（确认 bug）

- **cleanJwt 整除算法残留（P2-1）**：HS384/ES384/ES512 的期望签名字节数被 3 整除，4k+1 字符处解码长度已等于 3k 字节，旧的「解码长度比较」永远残留 1 个污染字符 → 直扫令牌签名段多出尾巴。改按**字符数**剪：`Math.ceil(expect*4/3)`，且只在超宽时剪（不伤假签名/真截断）；`SIG_BYTES` 补实测客户端非标准 alg `HSb56: 32`（否则真令牌永远不剪枝）。
- **磁盘跟随双 refresh POST（P2-3）**：`resolveLoginState` 过期分支第一次轮换成功后，最终 `verifyToken` 仍带 `allowRefresh:true`，链路会再发第二次 refresh POST——服务端已轮换时第二次必 200007，而第一次轮换出的新凭据从未落库 → 续期链断。加 `refreshAttempted` 标志，同链第二次验只验不轮换（`allowRefresh:false`）。
- **WS 路 429 缺积分命中词（P2-4）**：HTTP 路 429 会补「余额不足/额度不足」提示网关走 failCredit 秒透；WS 路三处抛错只传原文，命中词缺失会让宿主按 failRate 指数重试把限流打成雪崩。抽共享 `withCreditHint`，WS 的 event 错误 / ack.runError / res 错误三处统一补。

### P3（确认 bug）

- **tombstone 拾别站令牌（P3-1）**：leveldb 直扫在 `ToDesk-Token-AI` 键与 JWT 之间的 gap 里，若夹着另一个键名 / origin（`://`、`_https`）/ 任何 ≥4 的可打印串，那是 tombstone 邻接别站/别键的值，旧逻辑照拾会把别站令牌当 ToDesk。gap 守卫拒绝这类间隙。
- **credential fragment 剥令牌（P3-2 改判）**：fragment 段 `text.replace(/^[^?#]*[?#]/, "")` 把 `#access_token=JWT?state=s` 整段剥掉丢令牌。fragment 模式只剥开头显式 `?`，piece 只切第一个 `[?#]`，token 值完整保留。
- **isCreditShortage 英文宽写法不认（P3-2）**：`Insufficient account balance` / `insufficient user quota` 等中间夹修饰词的写法漏判。改 `insufficient\s+(?:\w+\s+){0,2}(credit|balance|quota|funds)`。
- **刷对话 429 文案夹余额字样判成余额不足（P3）**：429 的语义是限流，即使文案里同时带「余额不足」也先按限流停（停止原因「上游限流」而非「余额不足」）。
- **browser 成功路径删档前不关 CDP 浏览器（P3-3）**：浏览器探针成功清理时直接 `rmSync` 临时 profile，未先 CDP `Browser.close`，可能留孤儿进程；修后先 close 再删，重试定时器 `unref` 防泄漏。
- **findBrowser 缓存空结果（P3-4）**：注册表探不到浏览器时缓存 `""`，用户后装浏览器必须重载插件才找得到。空结果不再缓存。
- **outerSignal 监听器跨请求累积（P3-6）**：网关对话入口给 `init.signal` 加的 abort 转发用 `{once:true}` 但无句柄，请求结束不移除，长跑下闭包累积。改为具名监听器并在 `runTurn` 的 `finally` 移除。
- **测试内嵌真实客户端令牌 + 写死本机路径（P3-8）**：`client-jwt.test.mjs` 内嵌了真实客户端 JWT 与某台机器的 leveldb 路径。换成形状对齐（HSb56、43 字符签名）的合成令牌，路径改 `LOCALAPPDATA` 拼装。

### 怀疑项收敛（机制已证、真实触发未证，一并加固）

- **pickId 展示名兜底**：目录项缺全部 id 字段时旧逻辑拿 `name`（展示名）当上游 id 发出——上游对未知 id 不拒收、会照跑默认模型并扣它的积分。改为宁可不收（回落静态表），不再用展示名兜底。
- **注入 fetch 吞取消死等**：宿主注入的 fetch 若不认 signal，超时后 Promise 永远挂住。加超时赛跑兜底（`Promise.race` + 吞取消的 DOMException → 504），fetch 输赛跑后的 rejection 不会成 unhandledRejection。

### 门禁（0.16.0）

- 测试：188 通过 / 0 失败（第六轮新增 10 个：残留 final 抢答、残留 delta 流式污染、HS384/ES384/ES512 字符剪枝、HSb56 不误剪、gap 守卫、fragment 令牌、英文余额写法、WS 429 命中词、双 POST 归零、吞取消 504、目录缺 id 不收）。
- 契约断言：120 通过 / 0 失败（第六轮新增 7 条：字符剪枝、gap 守卫、fragment 切分、429 先判、双 POST、WS 命中词、路①只验不轮换）。
- 冒烟：11/11 通过。
- 残留已知问题见根目录 `KNOWN_ISSUES.md` #167–#169（preAck 残留属设计取舍、上游未知行为）。

## 0.15.0 — 2026-12-11

第五轮全面自检（两路独立审查子代理 + 逐行复核 + 本地替身探针，零付费调用）：修 23 处确认 bug（含 2 处第四轮回归、1 处 P1 打死账号）、4 处测试假绿/卫生；新增 15 个回归测试（163 测试 / 114 契约断言 / 11 冒烟全绿）。

### P1（打死账号）

- **refresh 路①闸序颠倒**：`resolveLoginState` 先消耗 refresh 轮换（不可逆），随后才比 `disk.token` 的 exp；盘上 access 已过期时闸必失败 → 刚轮换出的好凭据被丢弃，路②再拿已作废的旧 refresh 必 200007 → 账号判 `expired`。新旧闸提到 resolve 之前（纯读 JWT，零副作用），不更新整段跳过。
- **磁盘身份闸收紧**：原闸 `!meta.uid || !diskUid || 相等` 在任一边缺 uid 时全开 → 客户端登了别的账号会把 A 的凭据静默换成 B。改为两边 uid 都已知且相等才跟随；缺任一边宁可不跟随（路②仍能续期）。老账号记录缺 uid 时失去磁盘跟随，属有意取舍。

### P2（假成功 / 串数据 / 误标账号 / 缓存污染）

- **第四轮回归：isAuthMessage 收紧删掉裸 `unauthorized` / `invalid or expired`** → 真 WS 401 被归 502 不续期。恢复并加模型/订阅上下文排除。
- **模型级/订阅级拒绝归 502**：新增 `isModelLevelMessage`，映射 403 + `model_not_allowed`（不再打死账号也不冒充上游故障）。
- **第四轮回归：`shouldFollowDisk` 严格 `>`** 让不透明令牌（双 exp=0）永远不跟随磁盘；双 0 交给身份闸 + 校验后跟随。
- **credential 粘贴**：① `?token=JWT#frag` 把 fragment 吞进令牌值；② `?state=abc#access_token=JWT` 整段 fragment 被切掉丢令牌。改按第一个 `#` 拆 query/fragment 双段分别解析，fragment 优先。
- **leveldb 直扫 JWT 尾巴污染**：贪婪字符类把下一记录的 varint（0x32='2'）/`_https…`/`.` 吃进签名段或段数 >3 → 令牌废。`cleanJwt` 取前三段 + 按算法期望签名字节数只往后剪（比期望短的假签名/真截断不动）。
- **chat.send→ack 窗口串轮**：runId 登记前别轮 `final` 能把本轮 resolve 成别轮答案。窗口内事件先缓冲，ack 后按 runId 归属放行。
- **目录拉取自身 15s 超时污染失败缓存**：http 层把外部 abort 转成 `TodeskError(499/aborted)`，catch 只认 `AbortError/TimeoutError` → 超时被记 30s 失败缓存，期间 live 独有模型全误 404。catch 追加 499/504/aborted 排除。
- **工厂 `configureHttp({fetch:undefined})` 清掉已装配 stub** → 离线用例偷打真实上游（实测 globalFetchHits=1）。没注入时不再 configure。
- **账号交换路 200+null 用户记 verified**（第三/四轮只补了 verifyToken 两条路）：补同款守卫，假账号不再入库。
- **业务码 200006（access 过期应续期）归 502** → 宿主永不触发 refresh。并入 authCode → 401 SESSION_EXPIRED。
- **daily「已领」正则含裸「重复」**：节流文案「系统繁忙，请勿重复提交」被记已领 → 当天永久跳过。改精确「已领/already claimed…」族。

### P3（小缺陷 / 泄漏 / 口径）

- 刷对话遇登录态失效立即停（原来空转 39 轮必 401 握手）。
- browser-probe 接 `child.on("error")`（坏路径 ENOENT 原为 uncaughtException）+ 失败路清 profile。
- browser cleanup 先同步试删 profile；失败路延迟重试保持引用（短命进程不再泄漏 profile）。
- CDP CLOSING 但 close 事件未到时，send 闸的「连接已关闭」也按关窗快速失败。
- smoke `--live` 双计数（失败同时打印 ✗ 和 ✓）改单计数。
- signin 嵌套 `data.data.points` 认得（原来只读顶层丢 credit）。
- 每日 used 三路统一钳 [0,100]（usedPercentage 直通曾报 150、负 used 曾报 -5）。
- 网关 `balance.change` 真实扣费增量进 `usage.credit_delta`；len/2 token 估算标 `tokens_estimated:true` 口径。
- http 注入 fetch 抛的 `TodeskError` 原样透传（不再重包 502 丢状态）。
- `isCreditShortage` 裸 `insufficient` 收紧为 `insufficient credit/balance/quota/funds`（权限错不再当欠费）。

### 测试假绿 / 卫生

- round3 前四用例 + round4 多处真出网：工厂重置 stub 击穿离线承诺 → 两文件装模块级离线目录 stub + `beforeEach` 清缓存重装。
- round4「取消/超时不污染缓存」用例只测了平凡成立的调用方取消；真正坏的超时路由新增用例覆盖。
- hooks「已签到」断言放行 claimed → 收紧为 done 且 credit undefined。
- auth-state 磁盘跟随用例适配身份闸（metadata 带同账号 uid；另加跨账号不跟随断言）。
- client-jwt 假签名 fixture 改 43 字符（真 HS256 签名长度），与剪枝规则自洽。

### 门禁（0.15.0）

```powershell
& $node --test              # 163 通过 / 0 失败
& $node scripts\check.mjs   # 114 通过 / 0 失败
& $node tools\smoke.mjs     # 11/11 通过
```

## 0.14.0 — 2026-12-11

第四轮全面自检（两路独立审查子代理 + 逐行复核 + 本地替身探针，零付费调用）：修 28 处确认 bug（含 2 处第三轮回归）、2 处测试假绿；新增 20 个回归测试（148 测试 / 98 契约断言 / 11 冒烟全绿）。

### P1（假成功 / 静默坏）

- **reasoning-only 轮次流式假成功**：上游 final 只带 thinking 块时，thinking delta 先赢下首字节 race，流外空正文守卫被绕过 → 200 + `stop` + [DONE]。空正文判定移进流内（`turn.text` 为空走 SSE 错误帧 502）。顺带修 `index.mjs` 漏 import `TodeskError` 导致守卫抛 ReferenceError 被吞成错误帧文案。
- **第三轮回归：findBrowser 改 async 后三处同步调用**（index / browser 默认参数 / browser-probe）→ `spawn(Promise)` 必炸，浏览器登录路静默坏；全部改 await + 静态断言 + 回归测试。

### P2（假成功 / 串数据 / 误标账号 / 泄漏）

- agent 流先于 chat 流到达时重复推字：反向前缀守卫（`emitted.startsWith(full)` 直接跳过）。
- 429 无视上游 `Retry-After`：捕获秒数/HTTP-date 并透传到响应头。
- 200 + 非 JSON body（代理/门户 HTML）静默 null 假成功：抛 502（GET 可重试）；字面 `"null"` 是合法 JSON，不误判（交给 session 的 null-user 守卫）。
- checkin signin 200 信封 `success:false` + msg「今日已领取」误判失败：already 判定纳入 msg。
- checkin daily 缺 `success:false` 守卫：失败被记「每日积分已领」当天永久跳过；补齐。
- checkin 部分失败（签到真失败 + 每日成功）报 claimed 断签不重试：`failures>0` 一律 failed（已领项重试命中幂等分支）。
- composePrompt 末条 assistant 被标「用户：」：按真实角色标。
- 目录缓存单槽跨账号串目录：按 token 键控 Map。
- 目录拉取挂调用方 abort：caller 取消污染 30s 失败缓存 → live 独有模型误 404；改独立 15s 超时，取消/超时不写失败缓存；Map 加 64 容量 + 过期淘汰（refresh 轮换不再无界增长）。
- verifyToken 401→refresh 重试路漏 null-user 守卫：补齐（与主路同款）。
- refresh 路①跟随客户端磁盘令牌无身份/新旧闸：uid 不同不跟、exp 更旧不跟、label/accountId 同步更新。
- autoRunAll 报告无 `total`：用量卡/CLI 的「x/total」文案永久消失；补 `report.total`。
- findPageTarget 裸 fetch 无超时：端点 accept 不回应时挂到 undici headersTimeout；单次 fetch 2s 上限。
- connectCdp：close 监听后挂错过同 tick close、rejectAll 不清 timer、关窗后 send 白等 15s；监听前置 + closed 闸 + clearTimeout + poll 遇 closed 立刻报「窗口已关闭」。
- 登录 cleanup：spawn 只发 error 不发 exit 时 interval 永久泄漏、abort 监听不摘、spawn 同步抛时 profile 目录泄漏；全补。
- 粘贴令牌：OAuth `#fragment` / 大写键名不认、整条 URL 照收、query 值无最小长度；全补。
- leveldb 直扫：access 键 tombstone 邻接 refresh JWT 时把 refresh 当 access；键与 JWT 之间夹另一键名则跳过。
- 读 leveldb 共享读 fd 无 try/finally；`source` 不跟 token 走；补。
- `isAuthMessage` 把模型级/订阅级文案（"Unauthorized to use this model"、"subscription invalid or expired"）判 401 打死好账号：收紧正则 + 模型/订阅上下文排除。
- 403 的 `error.type` 是 authentication_error 会让宿主误标账号：改 invalid_request_error。
- maxHistory 空白串/`false`/`[]` 被 Number 强转成 0 → 模型静默失忆：非数字形状回落 6。
- 每日额度 used 超 granted 不截断：clamp 100。
- chat/agent 事件不做 runId 相关性：同会话并发轮次串字；ack runId 登记后过滤别轮事件。
- 出过字后 idle/total 超时 504 丢半截（与 close 路不一致）：有字就 succeed(truncated=true)。
- smoke 第二次建插件把离线 fetch stub 清成 null：建完重装 stub。

### 测试假绿修正

- round3「CDP 关闭 reject」实际靠 15s 超时通过：断言收紧为 /关闭/ 且耗时 <1s。
- round4 替身事件与 ack 同微任务队列导致 runId 未登记：事件改宏任务；目录缓存加测试隔离 reset 口。

### 门禁（0.14.0）

```powershell
& $node --test              # 148 通过 / 0 失败
& $node scripts\check.mjs   # 98 通过 / 0 失败
& $node tools\smoke.mjs     # 11/11 通过
```

## 0.13.0 — 2026-12-11

第三轮全面自检（两路独立只读审查 + 逐行复核 + 网关活体探针）：修 23 处确认 bug，新增 23 个回归测试（128 测试 / 88 契约断言 / 11 冒烟全绿）。

### P1（静默失效 / 假成功 / 打死账号 / 烧错钱）

- **未知模型 id 静默烧默认模型的钱**（活体探针实测：`tds-nope--x` 上游照跑、out=29 tokens）：发送前对照目录，未知 id 直接 404 model_not_found；裸旧 id 归一后仍兼容。

### P1（静默失效 / 假成功 / 打死账号）

- **refresh 路①永久静默死掉**：`index.mjs` 漏 import `readFromClientDisk`，ReferenceError 被 try/catch 吞掉，「跟随客户端新令牌」从不生效。补 import + 磁盘路回归测试 + check 静态断言。
- **流式把上游错误吞成 200 SSE**：先吐 role 帧再 await，鉴权/余额/超时全变假成功（provider test 假 ✓、无 failover）。改两阶段流：首字节前失败直接返回真实状态码；首字节后中途失败才走 SSE 错误帧。
- **body 读失败吞成空字符串**：200+卡死 body 被当成功，登录校验拿 null user 也报 verified。读失败现在抛错；取消 499 / 本地超时 504 / 仅 GET 连接层错误 retryable。
- **WS 真鉴权失败从不产 401**：res 错误只分 402/502，令牌被拒时宿主不续期不标账号。新增 `isAuthMessage` 共用判定 → 401 SESSION_EXPIRED；限流文本 → 429（带 retry-after）。
- **HTTP 403 折成 401、4xx 折成 502**：模型级/权限级 403 打死整账号；404/400 触发网关重试风暴。4xx 原样透传（402/403/404/400/422），5xx 才归 502。
- **每日额度窗口凭空 used:0**：只知总量不知剩余时 `percentUsed` 把 null 当满额 → 用尽账号被当新账号排路由队首。daily 窗口照积分窗口加守卫：省略 used。
- **refresh 换新后先 fetchUser 再落库**：fetchUser 网络失败就 throw，轮换后的新 refresh_token 丢失 → 账号永久死。换新成功立即返回合并凭据，昵称读不到只降级显示。
- **findBrowser 同步 execFileSync 冻宿主**：7 浏览器 ×3 hive ×8s 最坏近三分钟（0.11 声称已改异步但浏览器路漏改）。改异步 execFile + 常见路径命中短路注册表 + 结果缓存。
- **CDP send 无超时、close 不 reject**：用户中途关登录窗口 → await 永不返回 → 登录 callback 假死。close/error reject 全部 pending + 每调用 15s 超时。
- **磁盘读令牌取最旧**：同 log 多次轮换写 / 多 log 并存时拿到已换掉的旧令牌。extractJwtNearKey 取最后匹配；log 按 mtime 降序、token/refresh 各取最新命中。

### P2（形状 / 语义 / 成本）

- **省略 stream 默认流式**（OpenAI 语义是非流式）：改 `body.stream === true`；缺 model 字段给 400（OpenAI 必填）。
- **流式空正文记成功**：与非流式同口径 502。
- **中途断线半截回答伪装 stop**：标 `truncated`，finish_reason=length（流式与非流式一致）。
- **agent→chat 同段推两遍 / 思考子串去重吞字**：改累计前缀去重（正文与 reasoning 共用一套），final 全文只补尾巴。
- **会话缓存不隔离账号**：缓存键加 token 指纹 + 200 条上限；多账号共用 conversation_id 不再串会话。
- **maxHistory 空串→0 静默丢历史**：空串/null/undefined 回落 6，只有显式 0 才不带历史。
- **粘贴形状**：无 token 字段的 JSON 不再当裸令牌照收；query 里的 `+` 不再被 URLSearchParams 解成空格；只粘 refresh_token 明确拒绝。
- **上传无超时 / 不归一业务码**：60s 超时 + 取消 499 + 200 业务错误码归一失败；checkin/action 路对话刷取上限 6 轮（CLI 仍 40），按钮文案同步。
- **429 错误体补余额命中词**：网关走 failCredit 秒透，不再指数 again 重试放大限流。
- **目录无缓存**：成功 10 分钟 / 失败 30 秒 + inflight 去重；兜底目录打 `Symbol.for("magpie.fellBack")` 标记。
- **checkin 把 success:false 报「今日已签到」**：非已领原因计 failures；每日积分补认 points_granted。
- **签到/任务 CLI 打印真令牌前 20 字符**：改 maskToken；auto-points 硬编码 /2600 改读 report.total。
- **check.mjs 卫生断言恒真 / 冒烟「离线」实打上游**：卫生 ok 以无 problems 为条件；离线段注入 fetch stub，--live 才恢复真 fetch。
- **WS send 抛错挂到超时**：先登记 pending 再 send，send 抛错立即 reject。

### 客户端注意

- 省略 `stream` 现在返回 JSON（OpenAI 语义）；要 SSE 显式 `stream:true`。magpie 网关自身总是带 stream:true，不受影响。
- 缺 `model` 字段现在 400；**未知模型 id 现在 404**（上游对未知 id 不报错、照跑默认模型扣错钱）；模型 id 对照表见 README（0.12.0 的双横线编码不变）。
- 半截回答的 finish_reason 为 `length`，客户端可据此提示重试。

## 0.12.0 — 2026-12-10

路径 A：暴露模型 id 改为 `tds-` 前缀 + 双横线编码，脱开 magpie 内置 models.dev 目录的家族/后缀匹配，让 `/v1/models` 不再回假上下文档位 / 假价格 / 假思考档位（105 个测试、86 条契约断言、11 项冒烟全绿；0 上游付费调用）。

### 背景（实测根因）

- 0.11.0 已把插件声明改诚实（`context:0 / cost:0 / toolcall:false / image:false`），但网关 `GET /v1/models` 仍回假 `reasoning_levels`、`context_length` 1000000/1048576/202752/262144、假 pricing（如 deepseek-v4.1-flash `0.00000015`）。
- 2026-12-10 取证：这些值按模型各不相同，与 `~/.cache/magpie/models.json` / `labs.json` 的 models.dev 条目一致；插件缓存 `plugin-providers.json` 里仍是诚实值；`providers-state.json` 里能看到合并结果（`merge` / `maker` / `context` / `list` 价格）。结论：宿主在目录出口按 id 套内置目录，改插件声明无效。
- **只加 `tds-` 前缀无效**（实测仍回同一组假值）：宿主按家族/后缀匹配，前缀不参与键。把单横线打断成双横线（`tds-deepseek--v4.1--flash`）后实测脱开：7 个模型全部省略 `context_length` / `pricing`，`reasoning_levels:[]`、`reasoning:true`、`modalities.input:["text"]`。

### 改动

- `src/models.mjs`：新增 `EXPOSED_PREFIX="tds-"`、`exposedId()`（单横线→双横线）、`upstreamIdOf()`（剥前缀+双横线→单横线，无损可逆）；`fallbackModels()` / `fromAvailableModels()` 的暴露 id 一律编码后的 id，`api.id` 保留上游真实 id。
- `src/chat.mjs`：`runOpenClawChat` 发上游前用 `upstreamIdOf()` 还原（`chat.send.model` 与 `sessionKeyFor` 都用上游 id）；旧客户端直发上游 id 原样兼容。
- `index.mjs`：`_internal` 增加 `exposedId` / `upstreamIdOf` 供诊断。
- 客户端模型名变为 `todeskai/tds-<双横线编码>`（如 `todeskai/tds-qwen3.8--flash`）；README 模型表同步给出「客户端 id ↔ 上游 id」对照。
- 残留（宿主侧，插件改不动）：网关 `tool_call` 仍是适配器默认 `true`（`toolcall: m.tool_call ?? true`）；插件不转发 tools，上游 `chat.send` 也拒收 tools。

### 测试

- `tests/models.test.mjs`：编码 / `api.id` 映射 / 双向还原幂等 / 在线目录同规矩，新增 1 个用例并同步改写既有断言到编码 id。
- `tests/chat.test.mjs`：新增「编码 id 发上游前还原」用例（`chat.send.model` 与 sessionKey 都是上游 id）。
- `scripts/check.mjs`：新增编码 + `api.id` 契约断言（79 → 86）。
- `tools/smoke.mjs`：`/models` 列表断言全带 `tds-`；live 探针改用 `tds-qwen3.8--flash`。

## 0.11.0 — 2026-12-10

第二轮「全面自检」逐行排查 + 离线对抗测试后的修复（103 个测试、79 条契约断言、11 项冒烟全绿；受影响路径都有新增回归测试，全程 0 上游付费调用）。

### 修 bug（按严重度）

- **P0 读响应体没超时，网关卡在发 body 会把请求挂死**：`src/http.mjs` 以前 `clearTimeout` 在 `fetch()` 返回时就执行，`response.text()` 之后就没守卫了。现在超时覆盖到 body 读完，`finally` 里才收定时器
- **P0 `final` 帧 `message.content` 是块数组时解析出空文本**：上游 0.4.x 起下发 `[{type:"thinking"},{type:"text"}]`，旧代码只认字符串 → 用户看到「回复是空的」。新增 `textOfChatEvent()` 统一处理字符串 / 块数组 / `message.text`，thinking 单独进 `reasoning_content`（并且只发一次）
- **P0 余额不足时刷对话任务还在死循环**：`ensureConversations` 遇到 402 / 余额不足仍在建会话，白刷 30 次。现在立刻停并给出「余额不足，已停止刷对话」
- **P1 只有刷新令牌的账号被当成已登录**：`credentialOf` 以前会把 `auth.refresh` 当 access token 用 → 上游 401 → 账号被标成掉登录。现在 refresh-only 直接返回「需要登录」，不发明请求
- **P1 剩余额度未知时 `used: 0`**：`/aiApi/user/balance/summary` 只报了 total 没报 remaining 时，旧代码算出 0% 已用。现在 `remaining === null` → 不给 used，显示「共 N 积分」
- **P1 视觉/附件能力是假的**：模型条目声明 `input.image/pdf = true`、`attachment = true`，但 `chat.send` 的 message 只收一个字符串，图片块会被压平丢掉 → 「贴图成功、模型看不见」。现在全模型 `attachment: false` + 输入输出只有 `text`，并且带图片/文件块时直接 400 说清楚（`src/messages.mjs` 的 `findNonTextPart`）
- **P1 插件选项在工厂里存了快照**：改完插件选项要重载插件才生效。现在每请求现读 `optionsOf(rawOptions)`
- **P1 字符串形式的开关被静默忽略**：`"false"` / `"0"` / `"off"` / `"关闭"` 以前一律当「没设」→ 关掉自动签到照样自动签到。新增 `flagOf()` 归一（布尔 / 数字 / 中英文开关词）
- **P1 签到失败被谎报成「今日已签到」**：上游业务错误也走那句提示。现在真实报错原文透出（`签到失败：…`）
- **P1 签到全失败时 outcome 仍是 `done`**：magpie 把这一天记成「已完成」，网络抖动一次当天签到永久跳过。现在全失败返回 `failed`，留待重试
- **P1 签到积分凭空 `+100`**：上游没报积分数时旧代码自己加 100。现在只有上游给数字才显示
- **P1 每日积分领取失败被谎报成「已领过」**：同上，现在如实报错
- **P1 新手任务总数写死 `/2600`**：改成用上游返回的 `report.total`
- **P1 `provider.models` 上游一挂整个 provider 报错**：现在 try/catch 回落实测的 7 个内置模型
- **P2 浏览器登录丢 `refresh_token`**：只按 `ToDesk-Token` / `Refresh-Token` 精确匹配，而 AI 侧键名是 `-AI` 后缀；现在两套键名 + 宽松匹配都认
- **P2 浏览器登录读不到令牌**：`return {...}` 写在 Promise 执行器里，返回值为丢弃 → 一直轮询到超时。改成 `resolve(...)`
- **P2 登录入口让用户抄控制台代码**：「浏览器登录（控制台复制）」要求按 F12 粘 `localStorage` 那行。现在这条换成真的浏览器登录：弹独立窗口（一次性 profile）→ 微信扫码/手机号登录 → 自动读令牌 → 换 AI 令牌 → 校验，用户不用复制任何东西，插件 UI 里也不再出现代码
- **P2 内存扫描 / tasklist 卡住宿主**：`execFileSync` 扫描最长 180 秒会把 magpie 事件循环整个冻住（GUI 一起假死）。现在全部改异步 `execFile`，并且支持 `signal` 取消
- **P2 客户端路径写死某人的 `D:\todeskai`**：改成按盘符枚举 `\todeskai\ToDesk AI\` + `Program Files` + `Program Files (x86)` + `%LOCALAPPDATA%`（实测本机仍能命中 `D:\todeskai\ToDesk AI\ToDeskAI_Desktop.exe`）
- **P2 `errorResponse` 丢掉 retryable / 429 没有 `retry-after`**：429 现在带 `retry-after: 60`，`error.type` 按状态码映射（401/402/429/400/501），调用方不用瞎猜要不要重试
- **P2 `uploadFile` 绕过宿主 fetch**：改用 `httpFetch()`，走宿主注入的 fetch（代理/证书/超时策略一致）
- **P2 `isCreditShortage` 有两份实现**：`src/http.mjs` 单点定义，`chat.mjs` 复用它，正则不会再各改各的
- **P3 过期注释说「网关保留上下文」**：写在 `sessionKeyFor` 上，实际网关不保留。已改正
- **P3 user-agent 里写死客户端版本**：改成读 `package.json` 的 `PLUGIN_VERSION`
- **P3 12 个没人用的站点 API 包装**：`src/api.mjs` 精简到真正在用的导出，剩下的路径记在 `docs/protocol.md` 的接口表里

### 新增测试（离线，0 上游调用）

- 块数组 `final` 帧提取（thinking + text）整轮回归：`text === "好了"`、`deltas === ["好了"]`、`reasoning === ["先想想"]`
- 只有 thinking 的一轮：文本为空、reasoning 仍然透出
- ack 阶段就 `runStarted: false` + 余额不足 → 402 `insufficient_quota`
- `flagOf` 各种字符串/数字/中英文写法
- 选项改成 `"false"` / `"0"` 时 `auth.checkin` 零网络调用
- 上游没报积分时绝不显示 `+100`；签到业务错误 → 消息含「签到失败」
- 改完插件选项立刻生效（工厂之后再改 → loader 立刻 503）
- 只有 total 没有 remaining → 不给 `used` / `amount`
- refresh-only 账号 → 401 且零请求
- 带 `image_url` / `file` 块 → 400 且消息里点名块类型
- 签到 + 每日积分全失败 → `outcome: "failed"`
## 0.10.0 — 2026-12-10

按 `dsh-plugin-dev` 契约整轮自检后的修复（每条都有实测数据）。

### 修 bug

- **P0 用量恒报 `used: 0`，余额 0 的账号被当新账号全量路由**：`windowsOf()` 以前写死 `used: 0`。实测：账号余额掉到 `remaining: 0` 后，`chat.send` 回「余额不足」，但用量卡仍显示「0% 已用」，magpie 继续把请求路由过去。现在按明细 `(total-remaining)/total` 算——同一账号实测 `used: 97.53%`（剩 84 / 共 3400）
- **P0 静态模型表全是上游已不认的死 id**：兜底表还是官网 `/guide` 抓的 `glm-5v-turbo-32` / `qwen-3.5-plus` / `kimi-k2.5` / `doubao-2.0-pro` / `minimax-m2.7` / `doubao-2.0-lite` / `step-3.5-flash`，而 `/aiApi/models/available` 实际只有 `deepseek-v4.1-flash` / `glm-5.3-flash` / `qwen3.8-flash` / `step-5-preview` / `glm-5v-turbo` / `kimi-k2.7-code` / `kimi-k3.1-pro`。在线目录一失败，用户选的全是 404 模型
- **`capabilities.output` 只给了 `text`**：契约要求 input/output 各五类布尔，缺项会被当成「厂商未表态」回退 models.dev 投票。现在两个方向五类齐全
- **所有模型都标成同一套全能能力**：现在按模型真身声明，`glm-5v-turbo` 才是多模态，纯文本模型不再冒充能收图
- **`apiId` 是 0.1.5560 的死字段**：已移除，只留 `api.id`
- **`free` 缺失**：补 `free: false`（积分扣费，不是免费额度；标错的账号会被当成零成本排在路由最前）
- **`200009`（Client token is invalid or expired）没归成 401**：以前落到 502「上游故障」，账号不刷新令牌、只反复重试
- **「余额不足」当 502 处理**：现在归 402 + `insufficient_quota`，不再被上层当上游故障重试
- **用量卡拼出「ToDesk AI · ToDesk AI」**、**0/0 的空额度窗口**：已去掉
- **`plan` 无可信来源时不再编套餐名**

### 提速

- **会话复用以前是空转**：`sessions.create` 传进去的 key 会被网关忽略，网关回 `agent:<uid>:<uuid>`，插件从不存它 → 每轮都是新会话、多一次 RPC、网关侧堆孤儿会话。实测跳过 `sessions.create` 直投返回的 key：首字 **2124ms → 900ms**，整轮 2405ms → 914ms。现在按 `sessionId` 缓存 30 分钟（`SESSION_TTL_MS`）
- ⚠ 同时纠正一个错误假设：网关**不保留对话历史**（复用会话时模型仍回「This is a fresh session」），history 依然要客户端自己发

### 健壮性

- **HTTP 改用宿主注入的 `options.fetch`**（`configureHttp`），不再用裸 `globalThis.fetch`：Bun 宿主启动时固化代理与 CA 环境，插件绕开它会在需要代理 / 自签 CA 的机器上全体 502
- **SSE 每 10 秒发 `: keep-alive`**：实测首字可能 6.7 秒（模型先思考），长静默会被中间层判死
- **`auth.refreshLead = 6h`**：到期前主动交给宿主续期，而不是等 401 再救

### 补（同日二次自检发现）

- **所有模型都谎报 `capabilities.toolcall: true`**：上游 `chat.send` **拒收 tools**——实测
  `INVALID_REQUEST: at root: unexpected property 'tools'`。宿主以为模型支持工具，把 tools 发过来，插件默默丢掉，
  agent 以为自己有工具白烧 token。已改 `tool_call:false` + `capabilities.toolcall:false`，并在 check/单测里钉死
- **删掉 `variants`（low/medium/high 思考强度）**：上游没有这个开关。⚠ 网关 `/v1/models` 仍会按 `@ai-sdk/openai-compatible` 适配器默认值回 `tool_call:true`/`reasoning_levels`/`context_length:1000000`，那是宿主兜底，插件改不动（见 docs/AUDIT.md §八）
- **图标改内联 SVG**：`package.json` 的 `magpie.icon` 直接当 `auth.icon`，离线不裂图，读不到才退回官网 favicon
- `composePrompt` 的注释还在说「网关侧会话本身保留上下文」——实测是反的（复用 sessionKey 时模型回 «This is a fresh session»），已改
- 新增 `docs/AUDIT.md`：按 `dsh-plugin-dev` 逐条对表 + 全部实测数据（延迟/积分/协议）
### 卫生

- 删除 `server/points.mjs`（11 KB，已下线的积分面板后端）与 `docs/panel.png`、`tests/server.test.mjs`
- `package.json`：`files` 去掉 `server/`，`optionsExample` 去掉已删除的 `pointsPort`，补 `maxHistory` 说明
- 新增 `scripts/check.mjs`（`npm run check`）：真 import 插件断言契约形状、扫本机路径与真令牌
- 测试 89/89、契约自检 79/0、冒烟 11/11

## 0.9.2 — 2026-12-07

最后一块「已退出登录」的根因：**`signIn: "kept"` 是单向棘轮**（magpie issue #6078）。

- magpie 的 `notePluginLapse` 把 `"kept"` 当无条件空操作：账号一旦被标过 `lapsed`（哪怕一次瞬时 401），后续 200 的干净 usage 读取也**永远清不掉**，UI 一直显示「已退出登录」，而令牌其实一直是好的
- 实测证据：`logins.json` 里 todeskai 的 `"lapsed":"API key …jaG0's ToDesk AI sign-in has expired — sign in again"` 卡着不动，同时 `/user/get` 200、余额 2952、`magpie quota refresh` 正常
- 修法：`readUsage` **不再返回 `signIn`**（无 error 时 magpie 走 `u.Error == ""` 分支，会把 lapsed 清掉）
- 测试 75/75、冒烟 11/11

## 0.9.1 — 2026-12-07

修「插件显示已退出登录」（令牌其实是好的）：

- **根因**：`auth.usage` 把**任何**错误（网络抖动 / 5xx / 代理故障）都标成 `signIn: "expired"`，magpie 就把账号永久记成「已退出登录」。实测复现：磁盘令牌 `/user/get` 200、余额 2952 正常，但 UI 一直显示已退出
- **修法 1**：只有真 401/403、`SESSION_EXPIRED`、`200007`/`200009`、或错误文案明确说令牌无效时，才标 `signIn: "expired"`；其它错误只带 error
- **修法 2**：加 `auth.refresh` 钩子（magpie 在 401 时自动调）：
  - 先读客户端磁盘的最新令牌（客户端自己会续期，那边才是最新的）
  - 再退回 `refresh_token` 换新
  - `200012`（还没过期）返回 `{}` 不改动；真失效才抛 `signIn: "expired"`
- **修法 3**：登录成功时补 `refresh` 字段——magpie 只有拿到它才会自动续期
- 修 `refreshAccessToken` 少带当前 access token 的 bug（实测回「未提供认证令牌」401）
- 新增 4 个测试（网络故障不标过期、401 才标、refresh 空操作、登录带 refresh），共 75 个全绿

## 0.9.0 — 2026-12-07

省积分优化（回应「这两条限制能修嘛」）：

- **历史截断**：`composePrompt` 现在只带最近 `maxHistory`（默认 6）轮历史，不再把全部历史塞进提示词——ToDesk 按输入+输出扣积分（实测长对话能扣 9/10/25/51 分，简单 OK 才 1 分），长会话不再越聊越贵
- **会话复用**：OpenAI 请求的 `user` / `conversation_id` / `session_id` 作为稳定会话键，同一会话复用 ToDesk 网关的 sessionKey（保留上下文、少建会话）
- 新选项 `maxHistory`（默认 6，可改）
- 新增 4 个测试（历史截断、会话复用稳定性），共 71 个全绿
- 协议 v3 那条无法改（ToDesk 没官方 OpenAI API），但已逆向实现且有证据链，改版能跟修

## 0.8.5 — 2026-12-07

彻底移除 provider 面板（截图里内容溢出、和「高级」折叠区里的设置项叠在一起，很难看）。

- `package.json` 删掉 `magpie.panels` 和 files 里的 `panel/`
- 删除整个 `panel/` 目录
- 面板原本只是静态介绍（模型/功能/活动清单），删掉不影响功能；所有功能入口都在「插件选项」的两个开关里
- 测试 67/67、冒烟 11/11

## 0.8.4 — 2026-12-07

面板精简：删掉所有「复制命令 / 代码块」卡片。

- 积分入口已在插件选项的两个开关里，面板里的复制命令卡片多余且导致内容溢出、和设置项叠在一起（截图很难看）
- `overview.js` 删掉积分自动化整段；`overview.html` 删掉 code/copy 样式
- 删除废弃页面 `action.html` / `action.js` / `launcher.html` / `boot.js`
- 面板现在只有紧凑的静态清单：内置模型 / 功能 / 活动 / 会员与积分包 / 积分消耗
- 无头浏览器验证：无「复制命令」、无代码块

## 0.8.3 — 2026-12-07

让插件选项真正生效（0.8.2 只是显示了开关，点了没动作）：

- `auth.checkin` 从第三个参数 `extra.input` 读选项（magpie 实际传值的位置，同 magpie-msmoli）
- `auto_daily_signin`（默认开）：签到 + 每日积分
- `auto_tasks`（默认关）：签到后跑一遍自动化（上传图片/PDF、对话累积、可领任务），加分写进签到结果
- 修 import 丢失：`claimDaily`/`claimSignIn` 从 `src/tasks.mjs` 导入（返回 `{ok,result}` 形状）
- 测试 66 → 67 全绿

## 0.8.2 — 2026-12-07

按你给的 magpie-msmoli 样式，把功能做成**插件选项开关**（设置 → 插件选项里直接显示，像「自动喜欢」那样）：

- `auth.options` 加两个开关：`auto_daily_signin`（自动签到领积分，默认开）、`auto_tasks`（自动任务领积分，默认关）
- 卸载并删除了独立的 `magpie-todeskai-points` 插件和 GitHub 仓库（hosted page 方案因 magpie 单包不能同时有 provider 和 page，体验又差，已放弃）
- 一个包搞定，Repo 仍是 `nircikt/magpie-todeskai`

## 0.8.1 — 2026-12-07

拆包修复 hosted page 导致的 provider 消失问题：

- magpie 的 `servers(mod)` 逻辑：只要 `export default` 是 `{id,server}`，就只调用 `default.server`，忽略其它命名导出——所以 0.8.0 加 default export 后 provider 整个没了，服务也没起来（页面报「127.0.0.1 拒绝连接」）
- 本包恢复为**纯 provider**（去掉 default export / page / actions），provider 恢复正常
- 积分操作 UI 拆到独立包 `magpie-todeskai-points`，两个都要装

## 0.8.0 — 2026-12-07

「积分操作」从复制命令页改成**真正可点的 UI**（你发的「上下文洞察」那种卡片界面）。

- 按 magpie-chat 的 hosted page 模式：`index.mjs` 加 `export default {id, server}`，启动本地服务（默认 3488，被占自动换空闲端口）
- `panel/launcher.html` + `boot.js`：沙箱 launcher 读 port 后把 iframe 跳到 `http://127.0.0.1:<port>/`
- `server/points.mjs`：提供真 UI（进度卡、自动任务按钮、只领每日积分按钮、刷新）和 `/api/status`、`/api/run`、`/api/signin`；点按钮直接跑自动化并把「本次 +N 积分」和明细回显在界面里
- 安全：`/api/*` 随机 token 守卫（写进自身 HTML）、Host 必须 127.0.0.1/localhost、Origin 白名单
- 实测：服务启动、页面 200、status 读到真实进度 1550/2600、token 守卫 403、坏 Origin 403
- 测试 64 → 65 全绿

## 0.7.4 — 2026-12-06

修「积分操作」页卡在「加载中…」的真正原因：

- magpie 插件页面（P4，P6 菜单动作打开的整页）**禁止 inline script**（CSP），原来的 `<script>...</script>` 根本没执行，所以永远停在「加载中…」——无头浏览器能跑是因为它没这个 CSP
- 把 action.html / overview.html 的内联脚本都抽到外部 `action.js` / `overview.js`，HTML 用 `<script src>` 引用
- 无头实测 action.html 正常渲染出标题/命令/复制按钮

## 0.7.3 — 2026-12-06

修面板卡在「读取中…」的真正根因：

- 除了 `magpie.ready`，`magpie.options.get()` 在 provider 面板里也会 postMessage 等宿主响应而永不返回，裸 `await` 把整个渲染卡死（这正是你截图里「读取中…」一直不动的原因）。给 options.get 也加 600ms 超时兜底
- 初始占位文字改成明确提示
- 无头浏览器实测：面板能完整渲染出「积分自动化 · 两个入口」+ 复制按钮，说明面板代码本身没问题，卡住纯粹是 bridge 请求挂起

## 0.7.2 — 2026-12-06

- 修面板卡在「读取中…」：provider 面板里 `magpie.ready` 可能永不 resolve，改为 800ms 超时兜底，静态内容照常渲染
- 修面板字间距太挤：加大 gap / line-height / padding
- 用量卡 `usage.actions` 按钮在当前 magpie 版本没渲染出来 → 加 **P6 菜单动作**：右键供应商行出现「自动任务领积分」入口（`magpie.page` + `magpie.actions`），点开是可复制命令页

## 0.7.1 — 2026-12-06

- 修「签到重复」：`auth.action` 的自动任务不再领签到（签到只由设置里的「每日自动签到」开关负责）；CLI 手动跑仍全领
- 修「自动任务领积分按钮找不到」：`usage.actions` 改为无条件返回（原来用 `magpie.cardActions` 判断，值可能不是 boolean 导致按钮永远不出现；不支持的 magpie 会忽略该字段，无害）

## 0.7.0 — 2026-12-06

用 magpie 官方 hook 做真正的原生按钮：设置里的「每日自动签到」开关 + 用量卡上的「自动任务领积分」按钮。

- 加 `auth.checkin(getAuth)` hook：magpie 设置 → 用量 → 插件 tab 自动出现「ToDesk AI · 每日自动签到」开关 + 立即签到按钮；北京时间每天自动跑一次，返回 claimed/done/failed；先签到再领每日积分
- 加 `auth.usage` 的 `actions`（当 magpie 支持 `cardActions`）+ `auth.action(getAuth, provider, {id,signal})`：用量卡上出现「自动任务领积分」按钮，点击跑完整自动化，回显「本次 +N 积分（before→after）」
- 旧的「复制命令」卡片保留作 CLI 备选
- 新增 5 个 hook 测试，共 64 个全绿

## 0.6.1 — 2026-12-06

面板里的「入口」改为可点的「一键复制命令」按钮。

- magpie 面板是沙箱 iframe（`connect-src 'none'`、不能调 API、不能执行 Node），原来的命令只是文字，点了没反应
- 改为三张卡片：自动签到 / 自动化任务 / 查看进度，每张带「复制命令」按钮，粘贴到终端即可运行
- 说明：magpie 的 provider 面板 bridge 只有 `options.get/set`、`read`、`theme`、`onAction`，没有执行插件代码的能力；妙招是用沙箱允许的 `navigator.clipboard` 复制命令

## 0.6.0 — 2026-12-06

积分自动化两个入口 + 剩余任务逐项实测分类。

- 新增 `tools/auto-points.mjs` 两个入口：`--signin`（每日积分 + 签到）、默认全跑（上传图片/PDF → 对话累积 30 → 领所有可领任务），`--no-grind` 跳过耗时对话
- 新增 `src/automation.mjs`：`uploadFile` / `ensureConversations` / `autoRunAll`，自动读客户端令牌
- 面板加两个入口的命令卡片 + 能力边界说明
- 剩余 6 个任务逐项实测：
  - `create_schedule_task` — cron.add 被网关拒（external user），aiApi cron.jobs schema 复杂且需内部权限 → 无法自动
  - `share_link_extract` — homepage/track 打点不触发，需真从分享链接打开 → 无法自动
  - `multi_device_login` / `bind_chat_tool` / `clawbot_command` / `cross_device_file` — 需第二台设备或真人扫码 → 无法自动
  - `upload_image` / `upload_pdf` / `conversation_30` — 上传文件 / 30 会话已实测自动完成（+500）
- 用户任务进度实测从 1050 → 1550 / 2600

## 0.5.0 — 2026-12-06

修「模型都用不了」+ 微信扫码登录改走客户端 + 实测对话成功。

- **对话协议错误**（截图：`invalid connect params: client/id must be equal to constant`）：逆向实测出 ToDesk AI 网关的真实协议是 **v3**（不是 v4），client 必须是 `webchat-ui`/`webchat`（或 `cli`/`cli`）；`chat.send` 必须带 `sessionKey` + `idempotencyKey`，external user 不能 `sessions.messages.subscribe`。按真实协议重写 `src/chat.mjs`。
- **实测对话成功**：用真实客户端 token 跑完整链路，4.1 秒返回「收到」，正确扣 1 积分（balance.change 事件确认）。
- **微信扫码登录改走客户端**：uc 网页令牌换不到 AI 令牌（服务端 200009）。改为启动 ToDesk AI 客户端 → 用户微信扫码/手机号登录 → 轮询本地 `ToDesk-Token-AI` JWT（`waitForClientToken`），直接拿 AI 令牌；不再走 uc 账号令牌交换。
- 测试随协议重写更新，59 个全绿。

## 0.4.0 — 2026-12-06

修好「客户端登录读不到」并加一键领新手任务积分。

### 客户端导入（实测修好）
- 找到真正根因：ToDesk AI 客户端 v3.2.3 的登录态在 `%LOCALAPPDATA%\com.todesk.ai\EBWebView\Default\Local Storage\leveldb\000003.log`，键 `ToDesk-Token-AI` / `Refresh-Token-AI`；但 Chromium 的 WriteBatch key 里 JWT 紧跟在 keyname+3字节头后面，原解析器把 JWT 前 50 字节吞进 key、value 只剩半截 → 服务端回「认证令牌无效」
- 改为**二进制直扫 JWT**（`extractJwtNearKey`），绕过 WriteBatch/CRC 所有格式细节；同时处理客户端运行时文件独占（共享读）
- 实测读出完整 JWT（payload: `userid=1500134916`），裸 token 经 `/aiApi/user/get` 校验通过（余额 2031）

### 一键领积分
- 实测发现 `POST /aiApi/user/tasks/{task_id}/complete` 直接发积分（read_guide +200、set_workspace +100 已验证到账，2031→2331）
- 新增 `src/tasks.mjs`：列出任务分组/进度、领单个、一键领全部（跳过 transient 内部事件任务）；需要真实行为的任务（上传/绑定/定时任务）服务端返回 `completed:false, points_granted:0`，诚实报告
- 新增 `tools/claim-tasks.mjs`：`--list` 列出、`--daily` 每日积分+签到、默认一键领全部
- 面板加「新手任务 · 一键领积分」区域

### 测试
- 新增 9 个测试（JWT 二进制提取、真实 leveldb、任务列表/领取/汇总），共 58 个全绿

## 0.3.2 — 2026-12-06

再修「登录了没读取到」：0.3.1 的两个致命问题。

- **Chrome 继承 magpie 的全局代理**（截图里「代理：全局代理」）：启动即退（退出码 0），登录页根本没打开。加 `--proxy-server=direct://` + `--proxy-bypass-list=*`，并清掉子进程的 HTTP_PROXY/HTTPS_PROXY/ALL_PROXY 环境变量（对齐 magpie-mCloud 的成熟做法）
- **`child.on("exit")` 误判**：Chrome 在 Windows 上常有 launcher 父进程先退（code 0）而浏览器还活着，原来一 exit 就 fail，把轮询停掉了——这正是「明明登录了却读不到」的直接原因。改为 exit 只记录，不判失败；只有真读不到端口/超时才报错
- 补 `launchArguments()` 函数（0.3.1 残留在代码里引用了未定义的它，那次半截改动根本没进发布版本）
- 加 `--remote-allow-origins=*`、`--new-window`，避免新版 Chrome 的 CDP 跨域限制
- 新增 2 个测试（强制直连参数、显式代理不覆盖），共 49 个测试全绿
- 用 `HTTP_PROXY/HTTPS_PROXY/ALL_PROXY=http://127.0.0.1:7897` 模拟 magpie 环境跑 `browser-probe.mjs`，全链路通过

## 0.3.1 — 2026-12-06

修「微信扫码 / 浏览器登录 显示登录未完成」：浏览器登录链路有两个真 bug。

- **端口发现**：Chrome 用 `--remote-debugging-port=0` 时不一定把 `DevTools listening on` 打到 stderr，改为读 profile 里的 `DevToolsActivePort`（第一行端口、第二行 browser ws 路径），stdout/stderr 解析只作兜底
- **连错 target**：原来连的是 browser 级 ws，`Page.enable` / `Runtime.evaluate` 在 browser 域不存在，所以只能一路轮询到超时。改为经 `/json/list` 找 **page** target（优先 `uc.todeskai.com`）再连
- 轮询改成扫所有含 `token` 的 localStorage 键（精确键 `ToDesk-Token` 优先），超时错误里带上「窗口里现有键」，方便判断是没登录还是键名变了
- 新增 `tools/browser-probe.mjs`：无头 Chrome 实测「端口 → page target → evaluate → localStorage 读写」全链路（本机已跑通）
- 测试：44 → 47（DevToolsActivePort 解析、http 端点换算、page target 选择）

## 0.3.0 — 2026-12-06

登录方式从 3 条扩到 5 条：补上手机号 + 密码、微信扫码（浏览器）。

- **手机号 + 密码**：直连 `uc.todeskai.com/api/user/login {account,password}`，拿账号令牌后自动走 `POST /aiApi/user/login/token {token}` 换成 AI 侧令牌再校验（交换口是实测出来的：缺 token 报 `"token" is required`、假 token 报 `200009 Client token is invalid or expired`）；400010/400011 映射成「账号或密码不对」
- **微信扫码 / 二维码（浏览器）**：隔离 Chrome/Edge + CDP，打开 uc 登录页，轮询 localStorage `ToDesk-Token`，拿到即换令牌；`src/browser.mjs` 新增（findBrowser 走注册表 App Paths + 常见路径，实测命中本机 Chrome）
- `src/session.mjs` 新增 `accountLoginToAiApi`：账号令牌先直连 `/aiApi/user/get`，不行再交换，两头都不行给明确错误
- 测试：39 → 44（账号令牌直连/交换/双失败、CDP ws 地址解析、findBrowser 形状）
- README 登录章节改为五条路 + 每条路的失败提示

## 0.2.0 — 2026-12-06

登录方式扩到三条，全部先读登录态再确认成功（参考 magpie-marvis 的登录设计）。

- **从本机客户端导入**：WebView2 localStorage 直读（LevelDB 原生格式解析，键 `ToDesk-Token-AI` / `Refresh-Token-AI`），读不到就扫客户端进程内存（ToDeskAI_Desktop / ToDeskAI / zagent，ReadProcessMemory 只读、免管理员）
- **浏览器登录（控制台复制）**：客户端 F12 → 一行 JS 输出 `{token, refresh_token}`，粘回即登录
- **粘贴访问令牌**（保留并升级）：裸 token / Bearer / 请求头整行 / JSON / query 全认
- 登录收口：任何登录路都必须过 `/aiApi/user/get` 才算成功；token 过期且带 refresh_token 自动换新再验；昵称 / uid / 来源写进账号卡片
- 修复：`src/http.mjs` 拼接 URL 时 base 带路径前缀（`/aiApi`）会被开头斜杠吃掉的问题（此前 `/user/get` 会打到 `/user/get` 而不是 `/aiApi/user/get`）
- 测试：27 → 39 个（新增假 LevelDB 日志解析、登录态校验/刷新/粘贴解析），`node --test` 全绿

## 0.1.0 — 2026-12-06

首个版本。全部结论来自 2026-12-06 对 todeskai.com 的静态抓取与客户端/扩展二进制取证（`docs/protocol.md`）。

- 账号：粘贴访问令牌（裸 token / `Bearer …` / 请求头整行 / `{token, refresh_token}` JSON / query string），经 `/aiApi/user/get` 校验
- 对话：OpenClaw 网关 `wss://ai.todeskai.com/api/openclaw`，握手 → 建会话 → 订阅 → `chat.send` → `chat` 增量 → SSE；`chat.send` 支持 4 种参数形状自动回退
- 模型：`/aiApi/models/available` 动态目录 + 官网 7 个内置模型兜底
- 用量：`/aiApi/user/balance/summary`、`/users/me/quota` → 积分 / 额度窗口，字段缺失就不显示，不编数字
- 面板：内置模型、10 项功能、8 项活动、会员三档、积分包五档、积分消耗三条
- 文档：`docs/protocol.md` 记录每个地址的取证方式与验证状态；`docs/site.md` 是官网功能/活动清单
- 测试：27 个单测（含离线假网关），`node --test` 全绿
