
// 静态镜像：与官网 2026-12-06 的抓取一致（见仓库 docs/site.md）。
void (async () => {
  const MODELS = [
    ["glm-5v-turbo-32", "GLM-5V-Turbo 32+", "深度思考与代码编排"],
    ["qwen-3.5-plus", "Qwen 3.5 Plus", "复杂代码与终端执行"],
    ["kimi-k2.5", "Kimi-k2.5", "长文本与深度研报"],
    ["doubao-2.0-pro", "豆包 2.0 Pro", "视觉推理与多模态"],
    ["minimax-m2.7", "MiniMax-M2.7", "记忆检索与日常办公"],
    ["doubao-2.0-lite", "豆包 2.0 Lite", "日常助理与高性价比"],
    ["step-3.5-flash", "step-3.5-flash", "高速低成本底座"]
  ]

  const FEATURES = [
    ["Computer Use 可视化操作", "截图 → OCR/元素定位 → 动作规划 → 执行比对，循环到完成；不越过 UAC/系统权限弹窗，全屏游戏与加密应用不支持", "https://www.todeskai.com/guide/computer-use/"],
    ["Skill 技能", "对话生成 / 技能市场（IT 运维、办公、编程、搜索、营销、财务）/ 导入 zip≤10MB（需 SKILL.md）；/技能名 手动调用", "https://www.todeskai.com/guide/skills/"],
    ["定时任务", "自然语言或页面新建 cron；依赖客户端后台常驻，退出即停", "https://www.todeskai.com/guide/scheduled-tasks/"],
    ["IM 接入", "微信 / 企业微信 / 飞书扫码绑定，聊天里直接下任务，结果回同一会话", "https://www.todeskai.com/guide/chat-binding/"],
    ["跨设备调度", "手机 @ 电脑执行；每台设备可设「仅该设备使用」缩小权限面", "https://www.todeskai.com/guide/cross-device/"],
    ["文件处理", "截图/拖拽：PDF、CSV、PNG/JPG、TXT；其余格式给绝对路径（文件夹亦可）", "https://www.todeskai.com/guide/file-processing/"],
    ["智能体配置", "名称 / 称呼 / 性格 / 能力定位四项可改，保存即生效", "https://www.todeskai.com/guide/agent/"],
    ["模型配置", "7 个内置模型 + 自定义第三方 API（智谱/月之暗面/火山/DeepSeek/小米/通义/MiniMax）", "https://www.todeskai.com/guide/models/"],
    ["浏览器接管（Edge 扩展）", "智能导航 / 自动操作 / 内容采集（截图、PDF、GIF）/ 元素检查；免安装客户端网页内即用", "https://www.todeskai.com/#extension"],
    ["操作审计", "截图、操作步骤、执行结果全部可在审计日志回看", "https://www.todeskai.com/guide/computer-use/"]
  ]

  const ACTIVITIES = [
    ["新用户注册礼", "注册 1000 积分 + 新手任务（含 7 日签到）4000，合计 5000，30 天有效", "POST /aiApi/user/tasks/{id}/complete"],
    ["每日登录", "打开客户端主动领取 200 积分，当日有效；不领就不发", "POST /aiApi/user/scores/claim"],
    ["签到", "按签到规则发放，30 天有效", "POST /aiApi/user/signin/claim"],
    ["新手任务", "任务清单逐条完成领积分", "GET /aiApi/user/tasks"],
    ["拼团", "uc 站拼团：商品、开团/参团、支付与状态", "GET /api/groupbuy/products"],
    ["邀请 / 团队", "邀请二维码、成员与成员设备管理", "GET /api/team/info"],
    ["AI 会员", "49.9 / 99.9 / 399 元每月 → 7000 / 15000 / 40000 积分，随会员到期清零", "GET /api/user/product/info"],
    ["AI 积分包", "3000–40000 积分五档（29.9–299.9 元），购买后 1 年有效，可叠加", "—"]
  ]

  const PLANS = [
    ["标准版", "49.9 元/月", "7,000 积分/月"],
    ["进阶版", "99.9 元/月", "15,000 积分/月"],
    ["高阶版", "399 元/月", "40,000 积分/月"]
  ]

  const PACKS = [
    ["3,000 积分", "29.9 元"], ["6,000 积分", "49.9 元"], ["14,000 积分", "99.9 元"],
    ["25,000 积分", "199.9 元"], ["40,000 积分", "299.9 元"]
  ]

  const COSTS = [
    ["AI 对话", "按输入 + 输出文字量折算积分"],
    ["联网搜索", "单次固定 1 积分"],
    ["AI 创作", "按生成作品（图片 / 视频）数量扣除"]
  ]

  const el = (tag, cls, text) => {
    const node = document.createElement(tag)
    if (cls) node.className = cls
    if (text != null) node.textContent = text
    return node
  }

  // ⚠ provider 面板里 magpie.ready 可能永远不 resolve（bridge 的 hello 没被响应），
  //   直接 await 会永远卡在「读取中…」。用 800ms 超时兜底，静态内容照常渲染。
  try {
    if (magpie && magpie.ready) {
      await Promise.race([
        magpie.ready.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 800)),
      ])
    }
  } catch {}
  if (document.readyState === "loading") {
    await new Promise((resolve) => document.addEventListener("DOMContentLoaded", resolve, { once: true }))
  }

  const root = document.getElementById("root")
  const section = (title, nodes) => {
    const wrap = el("div", "tk")
    wrap.append(el("h3", null, title))
    for (const node of nodes) wrap.append(node)
    return wrap
  }

  const cards = (rows) => {
    const row = el("div", "row")
    for (const [name, detail, url] of rows) {
      const card = el("div", "card")
      const title = el("div", "t", name)
      if (url && /^https?:/.test(url)) {
        const link = el("a", null, " ↗")
        link.href = url
        link.target = "_blank"
        link.rel = "noreferrer"
        title.append(link)
      }
      card.append(title, el("div", "d", detail))
      row.append(card)
    }
    return row
  }

  const table = (head, rows) => {
    const tbl = el("table")
    const thead = el("thead")
    const headRow = el("tr")
    for (const cell of head) headRow.append(el("th", null, cell))
    thead.append(headRow)
    const tbody = el("tbody")
    for (const row of rows) {
      const tr = el("tr")
      for (const cell of row) tr.append(el("td", null, cell))
      tbody.append(tr)
    }
    tbl.append(thead, tbody)
    return tbl
  }

  const blocks = []
  const pointsBox = el("div", "tk")
  pointsBox.append(el("h3", null, "积分自动化 · 两个入口"))

  // magpie 面板是沙箱 iframe（不能执行 node / 不能联网），所以做成「一键复制命令」，
  // 粘贴到终端回车即可运行。这是沙箱内能给的最直接入口。
  const PLUGIN_DIR = "D:\\DSH NEXT\\Harness\\workspace\\default-workspace\\magpie-todeskai"
  const commandCard = (title, detail, command) => {
    const card = el("div", "card")
    card.append(el("div", "t", title), el("div", "d", detail))
    const code = el("code", null, command)
    const button = el("button", "copy-btn", "复制命令")
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(command)
        button.textContent = "✓ 已复制，去终端粘贴"
        setTimeout(() => (button.textContent = "复制命令"), 2500)
      } catch {
        button.textContent = "复制失败，请手动选中上面命令"
        setTimeout(() => (button.textContent = "复制命令"), 2500)
      }
    })
    card.append(code, button)
    return card
  }

  const cmd1 = commandCard(
    "① 自动签到（每日积分 + 签到）",
    "领每日 200 积分（当日有效）+ 每日签到。",
    `cd /d "${PLUGIN_DIR}" && node tools\\auto-points.mjs --signin`,
  )
  const cmd2 = commandCard(
    "② 自动化任务（上传 + 对话 + 领任务）",
    "上传图片/PDF、累计 30 次对话、领所有可直接领取的任务，约 1-2 分钟。",
    `cd /d "${PLUGIN_DIR}" && node tools\\auto-points.mjs`,
  )
  const cmd3 = commandCard(
    "查看任务进度",
    "列出 2600 分新手任务的完成情况。",
    `cd /d "${PLUGIN_DIR}" && node tools\\claim-tasks.mjs --list`,
  )
  const rowCmds = el("div", "row")
  rowCmds.append(cmd1, cmd2, cmd3)
  pointsBox.append(rowCmds)

  const note = el("div", "snap")
  note.style.fontSize = ".8em"
  note.textContent =
    "实测可自动：上传图片/PDF（+200）、累计 30 次对话（+300）、read_guide/set_workspace 等直接领（+300）。" +
    "无法自动：定时任务（external user 被网关禁止）、分享链接（需真从分享页打开）、多设备登录 / 绑定聊天工具 / 聊天工具发消息 / 跨设备文件（需第二台设备或真人扫码）。"
  pointsBox.append(note)
  blocks.push(pointsBox)
  blocks.push(section("内置模型（官网 /guide/models）", [table(["ID", "名称", "适合"], MODELS)]))
  blocks.push(section("功能", [cards(FEATURES)]))
  blocks.push(section("活动", [table(["活动", "规则", "对应接口"], ACTIVITIES)]))
  blocks.push(section("会员与积分包", [table(["档位", "价格", "积分"], PLANS), table(["积分包", "价格"], PACKS)]))
  blocks.push(section("积分消耗", [table(["场景", "规则"], COSTS)]))

  // 账号快照：插件把 usage 写进选项时这里会多一块；拿不到就整段不显示。
  // ⚠ 同样加超时：provider 面板里 options.get() 的 postMessage 可能永不回，
  //   裸 await 会把整个渲染卡在「读取中…」（实测的坑）。
  try {
    const optionsPromise = magpie?.options?.get?.()
    const options = optionsPromise
      ? (await Promise.race([optionsPromise.catch(() => null), new Promise((resolve) => setTimeout(() => resolve(null), 600))])) || null
      : null
    const snapshot = options?.usageSnapshot || options?.todeskSnapshot || null
    if (snapshot && typeof snapshot === "object") {
      const lines = []
      if (snapshot.plan) lines.push(`套餐：${snapshot.plan}`)
      if (snapshot.user) lines.push(`账号：${snapshot.user}`)
      for (const window of snapshot.windows || []) {
        if (window?.display) lines.push(`${window.name}：${window.display}`)
      }
      if (lines.length) {
        const box = el("div", "snap")
        for (const line of lines) box.append(el("div", null, line))
        blocks.unshift(section("当前账号", [box]))
      }
    }
  } catch {
    // bridge 不在（比如在普通浏览器里打开这个 html）就只显示静态镜像
  }

  const footer = el("div", "muted")
  footer.style.fontSize = ".75em"
  footer.textContent = "数据抓取自 todeskai.com 与 ai.todeskai.com（2026-12-06）；积分数额与套餐以官网当日页面为准。"
  blocks.push(footer)

  root.replaceChildren(...blocks)
})()

