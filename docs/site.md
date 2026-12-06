# ToDesk AI 官网功能与活动（2026-12-06 抓取）

来源：`www.todeskai.com` 首页与 `/guide/*` 全部 12 个页面、`/pricing`、`/guide/credits`。面板 `panel/overview.html` 是这份清单的展示版本。

## 功能

| 功能 | 要点 | 页面 |
|---|---|---|
| Computer Use | 五阶段：意图解析 → 屏幕感知（OCR/元素定位/布局）→ 动作规划 → 执行并对比 → 循环。不越过 UAC/系统权限弹窗；不支持全屏游戏、加密应用；窗口被遮挡需先恢复前台；1920×1080 / 100% 缩放效果最好 | `/guide/computer-use/` |
| Skill 技能 | 对话生成、技能市场（IT 运维、办公提效、编程开发、搜索研究、自媒体营销、财务金融）、导入 zip ≤10MB 需含 `SKILL.md`；`/技能名` 手动调用；按智能体独立安装 | `/guide/skills/` |
| 定时任务 | 对话里描述或页面新建；【已定时】可开关，【已完成】看结果；依赖客户端后台常驻，退出即停 | `/guide/scheduled-tasks/` |
| IM 接入 | 微信 / 企业微信 / 飞书扫码绑定；会话在所有设备同步；不打开客户端也能下任务 | `/guide/chat-binding/` |
| 跨设备 | 手机 @ 电脑执行；设备列表里可设「任意登录设备可用」或「仅该设备使用」 | `/guide/cross-device/` |
| 文件处理 | 截图/拖拽：PDF、CSV、PNG/JPG、TXT；其它格式（Word/Excel/PPT/压缩包/脚本）给绝对路径，文件夹也可 | `/guide/file-processing/` |
| 智能体配置 | 名称、您的称呼、性格设定、能力定位 | `/guide/agent/` |
| 模型配置 | 7 内置模型 + 自定义第三方 API（智谱 GLM、月之暗面 Kimi、火山豆包、DeepSeek、小米 MiLM、阿里通义、MiniMax）；仅支持 `sk-` 按量计费 key，不支持套餐制 Token Plan | `/guide/models/` |
| 浏览器接管 | Edge 扩展（`lccnlcjahfljfcopiafhnmjcbffmdfkm`）：智能导航、自动操作、内容采集（截图/PDF/GIF 录制）、元素检查；与桌面端通过 `127.0.0.1` 本地通道通信 | 首页 `#extension` |
| 审计日志 | 截图、操作步骤、执行结果可回看 | `/guide/computer-use/` |

## 活动与积分

| 活动 | 规则 | 入口 |
|---|---|---|
| 新用户 | 注册 1000 + 新手任务 4000（含 7 日签到），合计 5000，30 天有效 | 注册即得 |
| 每日登录 | 200 积分，当日有效，需在客户端主动领取（不自动到账） | `POST /aiApi/user/scores/claim` |
| 签到 | 按签到规则，30 天有效 | `POST /aiApi/user/signin/claim` |
| 新手任务 | 逐条完成领积分 | `GET /aiApi/user/tasks`、`POST /aiApi/user/tasks/{id}/complete` |
| 拼团 | 商品、开团/参团、支付与状态查询 | `uc.todeskai.com/api/groupbuy/*` |
| 邀请 / 团队 | 邀请二维码、成员与成员设备 | `uc.todeskai.com/api/team/*` |
| AI 会员 | 49.9 / 99.9 / 399 元每月 → 7000 / 15000 / 40000 积分，随会员到期清零 | `uc.todeskai.com/api/user/product/info` |
| AI 积分包 | 3000 / 6000 / 14000 / 25000 / 40000 积分，29.9–299.9 元，1 年有效，可叠加 | 购买页 |

积分扣除优先级：每日积分（当日过期）→ 签到/新手任务/VIP 赠送 → 运营活动积分 → 付费充值积分（最后消耗）。

消耗规则：AI 对话按输入+输出文字量；联网搜索 1 积分/次；AI 创作按作品数。

省积分建议（官网原文）：别在一个会话里干完所有问答；把流程封成 Skill 下次直接调；指令写清楚，少寒暄。
