# Changelog

## 0.1.0 — 2026-12-06

首个版本。全部结论来自 2026-12-06 对 todeskai.com 的静态抓取与客户端/扩展二进制取证（`docs/protocol.md`）。

- 账号：粘贴访问令牌（裸 token / `Bearer …` / 请求头整行 / `{token, refresh_token}` JSON / query string），经 `/aiApi/user/get` 校验
- 对话：OpenClaw 网关 `wss://ai.todeskai.com/api/openclaw`，握手 → 建会话 → 订阅 → `chat.send` → `chat` 增量 → SSE；`chat.send` 支持 4 种参数形状自动回退
- 模型：`/aiApi/models/available` 动态目录 + 官网 7 个内置模型兜底
- 用量：`/aiApi/user/balance/summary`、`/users/me/quota` → 积分 / 额度窗口，字段缺失就不显示，不编数字
- 面板：内置模型、10 项功能、8 项活动、会员三档、积分包五档、积分消耗三条
- 文档：`docs/protocol.md` 记录每个地址的取证方式与验证状态；`docs/site.md` 是官网功能/活动清单
- 测试：27 个单测（含离线假网关），`node --test` 全绿
