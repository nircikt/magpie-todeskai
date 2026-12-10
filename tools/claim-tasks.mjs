// 从已登录的 ToDesk AI 客户端读令牌，一键领取新手任务积分。
//   node tools/claim-tasks.mjs              # 领当前账号所有未完成的任务
//   node tools/claim-tasks.mjs --list       # 只列出，不领取
//   node tools/claim-tasks.mjs --daily      # 只领每日积分 + 签到

import { readFromClientDisk } from "../src/client.mjs"
import { maskToken } from "../src/credential.mjs"
import { claimAllTasks, claimDaily, claimSignIn, listTasks } from "../src/tasks.mjs"

const found = readFromClientDisk()
if (!found.token) {
  console.log("✗ 没读到客户端登录态：先在 ToDesk AI 客户端里登录，再跑这个脚本")
  process.exit(1)
}
console.log(`✓ 从 ${found.source} 读到令牌（${maskToken(found.token)}）`)

const token = found.token

try {
  if (process.argv.includes("--list")) {
    const data = await listTasks({ token })
    console.log(`\n任务进度：${data.earned}/${data.total}（${data.percentage}%）`)
    for (const task of data.tasks) {
      const mark = task.completed ? "✓" : task.transient ? "·" : "○"
      console.log(`  ${mark} ${task.title}  +${task.points}`)
    }
  } else if (process.argv.includes("--daily")) {
    const daily = await claimDaily({ token })
    console.log("每日积分：", daily.ok ? "✓ 已领" : `✗ ${daily.error}`)
    const signin = await claimSignIn({ token })
    console.log("签到：", signin.ok ? "✓ 已领" : `✗ ${signin.error}`)
  } else {
    const daily = await claimDaily({ token })
    console.log("每日积分：", daily.ok ? "✓" : `· ${daily.error}`)

    console.log("\n任务进度：")
    const result = await claimAllTasks({ token })
    for (const entry of result.results) {
      const status = entry.ok ? (entry.pointsGranted > 0 ? `+${entry.pointsGranted}` : "已领过") : `失败：${entry.error}`
      console.log(`  ${entry.title}：${status}`)
    }
    console.log(`\n本次共领 ${result.claimed} 项，+${result.granted} 积分`)
    console.log(`任务进度：${result.earnedBefore}/${result.total} → 约 ${result.earnedBefore + result.granted}/${result.total}`)
  }
} catch (error) {
  console.log("✗", error?.message || error)
  process.exit(1)
}
