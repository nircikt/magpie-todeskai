// 一键自动签到 + 自动化任务获取积分。
//   node tools/auto-points.mjs              # 签到 + 所有可自动任务（含对话 30 次，约 1-2 分钟）
//   node tools/auto-points.mjs --no-grind   # 跳过对话累积（不做 conversation_30）
//   node tools/auto-points.mjs --signin     # 只签到 + 每日积分

import { readFromClientDisk } from "../src/client.mjs"
import { maskToken } from "../src/credential.mjs"
import { autoRunAll } from "../src/automation.mjs"
import { claimDaily, claimSignIn } from "../src/tasks.mjs"

const found = readFromClientDisk()
if (!found.token) {
  console.log("✗ 没读到客户端登录态：先在 ToDesk AI 客户端里登录")
  process.exit(1)
}
console.log(`✓ 读到令牌（${maskToken(found.token)}）`)

const token = found.token

if (process.argv.includes("--signin")) {
  const daily = await claimDaily({ token })
  const signin = await claimSignIn({ token })
  console.log(`每日积分：${daily.ok ? "✓" : `✗ ${daily.error}`}`)
  console.log(`签到：${signin.ok ? "✓" : "· 今天已签或 " + signin.error}`)
  process.exit(0)
}

const skipGrind = process.argv.includes("--no-grind")
console.log(`\n开始一键积分（${skipGrind ? "跳过对话累积" : "含对话累积"}）…`)

try {
  const report = await autoRunAll({
    token,
    skipConversationGrind: skipGrind,
    onProgress: (text) => process.stdout.write(`\r  ${text}   `),
  })
  process.stdout.write("\n")

  console.log(`每日积分：${report.daily?.ok ? "✓" : "·"}`)
  console.log(`签到：${report.signIn?.ok ? "✓" : "· 今天已签"}`)
  for (const upload of report.uploads || []) {
    console.log(`  ${upload.task}：${upload.ok ? "✓ 已触发" : "✗ " + upload.error}`)
  }
  if (report.conversation?.skipped) {
    console.log("  对话累积：已跳过")
  } else if (report.conversation) {
    console.log(`  对话累积：${report.conversation.completed ? "✓ 已完成" : "未完成"}（本次 ${report.conversation.done} 次）`)
  }
  console.log(`可直接领任务：+${report.claims?.granted || 0} 积分（${report.claims?.claimed || 0} 项）`)

  console.log(`\n任务进度：${report.before} → ${report.after}${Number(report.total) > 0 ? ` / ${report.total}` : ""}`)
  if (report.remainingTasks?.length) {
    console.log("剩余需真人/设备或受限的任务：")
    for (const task of report.remainingTasks) {
      console.log(`  ○ ${task.title}  +${task.points}  [${task.id}]`)
    }
  }
} catch (error) {
  console.log("✗", error?.message || error)
  process.exit(1)
}
