// P6 菜单动作页：从供应商行右键菜单点进来。
// ⚠ magpie 的插件页面（P4）禁止 inline script，必须放外部 .js 文件，
//   否则整页永远卡在「加载中…」（实测的坑）。
// 页面沙箱不能联网/执行 node，所以这里展示可复制的一键命令；实际执行在终端。

void (async () => {
  const PLUGIN_DIR = "D:\\DSH NEXT\\Harness\\workspace\\default-workspace\\magpie-todeskai"
  const command = `cd /d "${PLUGIN_DIR}" && node tools\\auto-points.mjs`

  try {
    if (window.magpie?.ready) {
      await Promise.race([
        window.magpie.ready.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 600)),
      ])
    }
  } catch {}

  if (document.readyState === "loading") {
    await new Promise((resolve) => document.addEventListener("DOMContentLoaded", resolve, { once: true }))
  }

  const root = document.getElementById("root")
  if (!root) return

  const card = document.createElement("div")
  card.className = "card"

  const h3 = document.createElement("h3")
  h3.textContent = "自动任务领积分"
  card.append(h3)

  const detail = document.createElement("div")
  detail.className = "d"
  detail.textContent =
    "上传图片/PDF、累计对话、领所有可领任务。跑完会在终端显示「本次 +N 积分」。点下面按钮复制命令，粘贴到终端回车即可。"
  card.append(detail)

  const code = document.createElement("code")
  code.textContent = command
  card.append(code)

  const btn = document.createElement("button")
  btn.className = "btn"
  btn.textContent = "复制命令"
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(command)
      btn.textContent = "✓ 已复制，去终端粘贴"
      setTimeout(() => (btn.textContent = "复制命令"), 2500)
    } catch {
      btn.textContent = "复制失败，请手动选中"
      setTimeout(() => (btn.textContent = "复制命令"), 2500)
    }
  })
  card.append(btn)

  const msg = document.createElement("div")
  msg.className = "msg"
  msg.textContent = "提示：magpie 的用量卡按钮由版本决定；如果这个菜单能点开，说明你的 magpie 支持插件菜单动作。"
  card.append(msg)

  root.replaceChildren(card)
})().catch((error) => {
  const root = document.getElementById("root")
  if (root) {
    root.textContent = "加载失败：" + (error?.message || String(error))
  }
})
