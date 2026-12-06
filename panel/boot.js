// launcher：沙箱 iframe 不能联网，只能靠 magpie.options 读端口，然后把自己跳到本地服务。
// ⚠ 外部 js（magpie 页面禁 inline script）。
void (async () => {
  const DEFAULT_PORT = 3488
  const root = document.getElementById("root")

  let port = DEFAULT_PORT
  try {
    const options = await Promise.race([
      window.magpie?.options?.get?.().catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), 800)),
    ])
    const configured = Number(options?.pointsPort)
    if (Number.isFinite(configured) && configured > 0) port = configured
  } catch {}

  const url = `http://127.0.0.1:${port}/`
  if (root) {
    root.innerHTML = ""
    const p = document.createElement("p")
    p.className = "muted"
    p.textContent = "如果界面没自动打开，请点这里："
    const a = document.createElement("a")
    a.href = url
    a.textContent = "打开积分操作界面"
    root.append(p, a)
  }
  // 沙箱里 navigate self 是唯一的网络出口（magpie-chat 同款）
  location.replace(url)
})().catch((error) => {
  const root = document.getElementById("root")
  if (root) root.textContent = "启动失败：" + (error?.message || String(error))
})
