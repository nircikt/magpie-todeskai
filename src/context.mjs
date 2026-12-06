// 常量与静态表。
//
// 反代目标（2026-12-06 实测，证据见 docs/protocol.md）：
//   https://ai.todeskai.com/aiApi/*      账号 / 积分 / 模型目录 / Skill / 定时任务 / IM 绑定
//   wss://ai.todeskai.com/api/openclaw   对话（OpenClaw 网关）
//   https://uc.todeskai.com/api/*        ToDesk 主账号（登录、积分、拼团、邀请）

export const PROVIDER = "todeskai"
export const PROVIDER_NAME = "ToDesk AI"

export const AI_BASE = "https://ai.todeskai.com"
export const AI_API = `${AI_BASE}/aiApi`
export const WS_PATH = "/api/openclaw"
export const WS_URL = `wss://ai.todeskai.com${WS_PATH}`

export const UC_BASE = "https://uc.todeskai.com"
export const SITE = "https://www.todeskai.com"
export const GUIDE = `${SITE}/guide`

// 官网 /guide/models 的内置模型表（2026-12-06 抓取）。
export const BUILTIN_MODELS = Object.freeze([
  Object.freeze({ id: "glm-5v-turbo-32", name: "GLM-5V-Turbo 32+", note: "深度思考与代码编排" }),
  Object.freeze({ id: "qwen-3.5-plus", name: "Qwen 3.5 Plus", note: "复杂代码与终端执行" }),
  Object.freeze({ id: "kimi-k2.5", name: "Kimi-k2.5", note: "长文本与深度研报" }),
  Object.freeze({ id: "doubao-2.0-pro", name: "豆包 2.0 Pro", note: "视觉推理与多模态" }),
  Object.freeze({ id: "minimax-m2.7", name: "MiniMax-M2.7", note: "记忆检索与日常办公" }),
  Object.freeze({ id: "doubao-2.0-lite", name: "豆包 2.0 Lite", note: "日常助理与高性价比" }),
  Object.freeze({ id: "step-3.5-flash", name: "step-3.5-flash", note: "高速低成本底座" }),
])

// 官网 /guide/credits、/guide/pricing 的积分与套餐规则（2026-12-06 抓取）。
export const CREDIT_RULES = Object.freeze({
  newUserBonus: 5000,
  registerCredits: 1000,
  newbieTaskCredits: 4000,
  dailyLoginCredits: 200,
  activityCreditsTtlDays: 60,
  chargeCreditsTtlDays: 365,
  memberCreditsTtlDays: 31,
  costs: Object.freeze([
    Object.freeze({ scene: "AI 对话", rule: "按输入 + 输出文字量折算积分" }),
    Object.freeze({ scene: "联网搜索", rule: "单次固定 1 积分" }),
    Object.freeze({ scene: "AI 创作", rule: "按生成作品（图片 / 视频）数量扣除" }),
  ]),
})

export const PLANS = Object.freeze([
  Object.freeze({ id: "standard", name: "标准版 AI 会员", pricePerMonth: 49.9, monthlyCredits: 7000 }),
  Object.freeze({ id: "advanced", name: "进阶版 AI 会员", pricePerMonth: 99.9, monthlyCredits: 15000 }),
  Object.freeze({ id: "premium", name: "高阶版 AI 会员", pricePerMonth: 399, monthlyCredits: 40000 }),
])

export const CREDIT_PACKS = Object.freeze([
  Object.freeze({ credits: 3000, price: 29.9 }),
  Object.freeze({ credits: 6000, price: 49.9 }),
  Object.freeze({ credits: 14000, price: 99.9 }),
  Object.freeze({ credits: 25000, price: 199.9 }),
  Object.freeze({ credits: 40000, price: 299.9 }),
])

// 官网页面的功能清单（首页 + /guide/*）。
export const SITE_FEATURES = Object.freeze([
  Object.freeze({ key: "computer-use", name: "Computer Use 可视化操作", detail: "截图 → OCR/元素定位 → 动作规划 → 执行比对，循环到完成；不会越过 UAC/系统权限弹窗", doc: `${GUIDE}/computer-use/` }),
  Object.freeze({ key: "skills", name: "Skill 技能", detail: "对话生成 / 技能市场 / 导入 zip（≤10MB，需 SKILL.md）；支持 /技能名 手动调用", doc: `${GUIDE}/skills/` }),
  Object.freeze({ key: "cron", name: "定时任务", detail: "自然语言或页面新建 cron；依赖客户端在后台常驻，退出即停", doc: `${GUIDE}/scheduled-tasks/` }),
  Object.freeze({ key: "im", name: "IM 接入（微信 / 企业微信 / 飞书）", detail: "客户端扫码绑定后可直接在聊天里下任务，结果回到同一会话", doc: `${GUIDE}/chat-binding/` }),
  Object.freeze({ key: "cross-device", name: "跨设备调度", detail: "手机 @ 办公室电脑执行；设备可设「仅该设备使用」缩小权限面", doc: `${GUIDE}/cross-device/` }),
  Object.freeze({ key: "files", name: "文件处理", detail: "截图/拖拽支持 PDF、CSV、PNG/JPG、TXT；其它格式用绝对路径调", doc: `${GUIDE}/file-processing/` }),
  Object.freeze({ key: "agent", name: "智能体配置", detail: "名称 / 称呼 / 性格 / 能力定位四项可改，保存即生效", doc: `${GUIDE}/agent/` }),
  Object.freeze({ key: "models", name: "模型配置", detail: "7 个内置模型 + 自定义第三方 API（智谱/月之暗面/火山/DeepSeek/小米/通义/MiniMax）", doc: `${GUIDE}/models/` }),
  Object.freeze({ key: "extension", name: "浏览器接管（Edge 扩展）", detail: "智能导航 / 自动操作 / 内容采集（截图、PDF、GIF）/ 元素检查", doc: `${SITE}/#extension` }),
  Object.freeze({ key: "audit", name: "操作审计", detail: "截图、操作步骤、执行结果全部可在审计日志回看", doc: `${GUIDE}/computer-use/` }),
])

// 官网存在的「活动」入口（与 uc.todeskai.com 的活动接口对应）。
export const SITE_ACTIVITIES = Object.freeze([
  Object.freeze({ key: "register", name: "新用户注册礼", detail: "注册 1000 积分 + 新手引导任务（含 7 日签到）4000 积分，合计 5000，30 天有效", api: null }),
  Object.freeze({ key: "daily", name: "每日登录", detail: "打开客户端主动领取 200 积分，当日有效（不领就不发）", api: "POST /aiApi/user/scores/claim" }),
  Object.freeze({ key: "signin", name: "签到 / 7 日签到", detail: "按签到规则发放，30 天有效", api: "POST /aiApi/user/signin/claim" }),
  Object.freeze({ key: "tasks", name: "新手任务", detail: "任务清单按条完成，完成后领对应积分", api: "GET /aiApi/user/tasks + POST /aiApi/user/tasks/{id}/complete" }),
  Object.freeze({ key: "groupbuy", name: "拼团", detail: "uc 站拼团：查商品、开团/参团、支付与状态查询", api: "GET /api/groupbuy/products（uc.todeskai.com）" }),
  Object.freeze({ key: "invite", name: "邀请 / 团队", detail: "邀请二维码、成员管理、成员设备", api: "GET /api/team/info（uc.todeskai.com）" }),
  Object.freeze({ key: "member", name: "AI 会员", detail: "49.9 / 99.9 / 399 元每月，分别 7000 / 15000 / 40000 积分，积分随会员到期清零", api: "GET /api/user/product/info（uc.todeskai.com）" }),
  Object.freeze({ key: "packs", name: "AI 积分包", detail: "3000–40000 积分五档，29.9–299.9 元，购买后 1 年有效，可叠加", api: null }),
])

export function siteSnapshot() {
  return {
    site: SITE,
    guide: GUIDE,
    models: BUILTIN_MODELS.map((model) => ({ ...model })),
    features: SITE_FEATURES.map((feature) => ({ ...feature })),
    activities: SITE_ACTIVITIES.map((activity) => ({ ...activity })),
    plans: PLANS.map((plan) => ({ ...plan })),
    packs: CREDIT_PACKS.map((pack) => ({ ...pack })),
    credits: {
      newUserBonus: CREDIT_RULES.newUserBonus,
      dailyLoginCredits: CREDIT_RULES.dailyLoginCredits,
      costs: CREDIT_RULES.costs.map((cost) => ({ ...cost })),
    },
    capturedAt: "2026-12-06",
  }
}
