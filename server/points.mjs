// ToDesk AI 积分操作的本地服务（magpie hosted page 模式，参考 magpie-chat）。
//
// magpie 的插件页面跑在 sandbox iframe 里（connect-src 'none'、无 inline script），
// 页面本身不能联网/执行 node。解法：页面跳到本服务；服务提供真 UI 和 /api/*，
// 点按钮时由服务直接跑自动化并把加分显示出来。
//
// 安全：/api/* 需要随机 token（服务启动时生成、写进它自己给的 HTML），
// Host 必须是 127.0.0.1:port / localhost:port，Origin 只允许 null 或自身。

import { createServer } from "node:http"
import { randomBytes, timingSafeEqual } from "node:crypto"

import { readFromClientDisk } from "../src/client.mjs"
import { autoRunAll } from "../src/automation.mjs"
import { claimDaily, claimSignIn, listTasks } from "../src/tasks.mjs"

const TOKEN_HEADER = "x-todeskai-token"
const TOKEN = randomBytes(32).toString("hex")
let OWN = new Set()
let HOSTS = new Set()

function originAllowed(req) {
  const origin = req.headers.origin
  return origin === undefined || origin === "null" || OWN.has(origin)
}
function hostAllowed(req) {
  return HOSTS.has(String(req.headers.host || "").toLowerCase())
}
function tokenOK(req) {
  const got = Buffer.from(String(req.headers[TOKEN_HEADER] || ""))
  const want = Buffer.from(TOKEN)
  return got.length === want.length && timingSafeEqual(got, want)
}
function send(res, status, body, extra = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extra,
  })
  res.end(typeof body === "string" ? body : JSON.stringify(body))
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {})
      } catch (error) {
        reject(error)
      }
    })
    req.on("error", reject)
  })
}

function html() {
  // token 写进页面；这份 HTML 不带 CORS 头，别的页面读不到
  return `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>ToDesk AI 积分操作</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  *{box-sizing:border-box}
  body{margin:0;padding:24px;font-family:-apple-system,'Segoe UI','Microsoft YaHei',sans-serif;background:#f7f8fa;color:#1a1a1a;line-height:1.7}
  h1{font-size:20px;margin:0 0 6px;font-weight:650}
  .sub{color:#6b7280;font-size:13px;margin-bottom:20px}
  .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:14px;max-width:900px}
  .card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:18px;box-shadow:0 1px 3px rgba(0,0,0,.04)}
  .card h2{font-size:15px;margin:0 0 10px;font-weight:600}
  .big{font-size:28px;font-weight:700;color:#0175FF;line-height:1.3}
  .muted{color:#6b7280;font-size:13px}
  button{font:inherit;font-size:14px;padding:9px 16px;border-radius:8px;border:1px solid #0175FF;background:#0175FF;color:#fff;cursor:pointer;font-weight:600}
  button:hover{background:#0168e0}
  button:disabled{opacity:.55;cursor:default}
  button.alt{background:#fff;color:#0175FF}
  pre{white-space:pre-wrap;word-break:break-word;font-size:12px;color:#374151;background:#f3f4f6;border-radius:8px;padding:10px;margin-top:12px;max-height:260px;overflow:auto}
  .row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
  .msg{font-size:13px;margin-top:10px;color:#374151}
</style></head><body>
  <h1>ToDesk AI · 积分操作</h1>
  <div class="sub">直接在这里点按钮执行，不用再复制命令去终端。</div>
  <div class="cards">
    <div class="card">
      <h2>当前进度</h2>
      <div class="big" id="progress">加载中…</div>
      <div class="muted" id="detail"></div>
      <div class="row" style="margin-top:14px">
        <button class="alt" id="refresh">刷新</button>
      </div>
    </div>
    <div class="card">
      <h2>自动任务领积分</h2>
      <div class="muted">上传图片/PDF、累计对话、领所有可领任务（约 1-2 分钟，会消耗少量积分）。签到由 magpie 开关负责，这里不重复。</div>
      <div class="row" style="margin-top:14px">
        <button id="run">开始自动任务</button>
        <button class="alt" id="signin">只领每日积分</button>
      </div>
      <div class="msg" id="result"></div>
      <pre id="log"></pre>
    </div>
  </div>
<script>
const TOKEN = ${JSON.stringify(TOKEN)};
const H = {'content-type':'application/json','x-todeskai-token':TOKEN};
const $ = id => document.getElementById(id);
async function api(path, opts={}){
  const r = await fetch(path,{...opts,headers:{...H,...(opts.headers||{})}});
  const j = await r.json().catch(()=>({error:'bad json'}));
  if(!r.ok || j.error) throw new Error(j.error||('HTTP '+r.status));
  return j;
}
async function refresh(){
  try{
    const d = await api('/api/status');
    $('progress').textContent = d.earned + ' / ' + d.total + '  (' + d.percentage + '%)';
    $('detail').textContent = d.remaining + ' 项未完成；剩余任务：' + (d.remainingTasks||[]).map(t=>t.title).join('、');
  }catch(e){ $('progress').textContent='加载失败'; $('detail').textContent=e.message; }
}
async function run(kind){
  const btn = $(kind==='tasks'?'run':'signin');
  btn.disabled=true; $('result').textContent= kind==='tasks' ? '正在跑自动任务，约 1-2 分钟…' : '正在领每日积分…'; $('log').textContent='';
  try{
    const d = await api('/api/'+(kind==='tasks'?'run':'signin'),{method:'POST',body:'{}'});
    $('result').textContent = d.message;
    $('log').textContent = (d.details||[]).join('\\n');
    await refresh();
  }catch(e){ $('result').textContent='失败：'+e.message; }
  finally{ btn.disabled=false; }
}
$('run').onclick=()=>run('tasks');
$('signin').onclick=()=>run('signin');
$('refresh').onclick=refresh;
refresh();
</script></body></html>`
}

export async function startServer({ port = 3488 } = {}) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1:" + port)
    const path = url.pathname

    if (!hostAllowed(req)) return send(res, 403, { error: "只服务于 magpie 窗口里的页面" }, undefined, false)
    if (!originAllowed(req)) return send(res, 403, { error: "只服务于 magpie 窗口里的页面" })

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": req.headers.origin === "null" ? "null" : "null",
        "access-control-allow-headers": `content-type, ${TOKEN_HEADER}`,
        "access-control-allow-methods": "GET,POST,OPTIONS",
      })
      return res.end()
    }

    if (path === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      })
      return res.end(html())
    }
    if (path === "/api/ping") return send(res, 200, { ok: true })

    if (path.startsWith("/api/") && !tokenOK(req)) {
      return send(res, 403, { error: "口令不对：请重新打开页面", reload: true })
    }

    try {
      if (path === "/api/status" && req.method === "GET") {
        const found = readFromClientDisk()
        if (!found.token) return send(res, 401, { error: "没读到客户端登录态：先在 ToDesk AI 客户端里登录" })
        const data = await listTasks({ token: found.token })
        return send(res, 200, {
          earned: data.earned,
          total: data.total,
          percentage: data.percentage,
          remaining: data.tasks.filter((task) => !task.completed && !task.transient).length,
          remainingTasks: data.tasks
            .filter((task) => !task.completed && !task.transient)
            .map((task) => ({ title: task.title, points: task.points, id: task.id })),
        })
      }

      if (path === "/api/signin" && req.method === "POST") {
        const found = readFromClientDisk()
        if (!found.token) return send(res, 401, { error: "没读到客户端登录态" })
        await readBody(req)
        const daily = await claimDaily({ token: found.token })
        const signin = await claimSignIn({ token: found.token })
        return send(res, 200, {
          message: `每日积分：${daily.ok ? "已领" : "今天已领过"}；签到：${signin.ok ? "已签" : "今天已签过"}`,
          details: [daily.ok ? "每日积分 ✓" : "每日积分 ·", signin.ok ? "签到 ✓" : "签到 ·"],
        })
      }

      if (path === "/api/run" && req.method === "POST") {
        const found = readFromClientDisk()
        if (!found.token) return send(res, 401, { error: "没读到客户端登录态" })
        await readBody(req)
        const report = await autoRunAll({ token: found.token, skipSignIn: true })
        const gained = Number(report.after || 0) - Number(report.before || 0)
        const details = []
        details.push(`进度：${report.before} → ${report.after} / 2600`)
        details.push(`每日积分：${report.daily?.skipped ? "由签到开关负责" : report.daily?.ok ? "✓" : "·"}`)
        for (const upload of report.uploads || []) {
          details.push(`${upload.task}：${upload.ok ? "✓ 已触发" : "✗ " + upload.error}`)
        }
        if (report.conversation && !report.conversation.skipped) {
          details.push(`对话累积：${report.conversation.completed ? "✓ 已完成" : "未完成"}（本次 ${report.conversation.done} 次）`)
        }
        details.push(`可直接领任务：+${report.claims?.granted || 0} 积分（${report.claims?.claimed || 0} 项）`)
        if (report.remainingTasks?.length) {
          details.push("剩余需真人/设备：" + report.remainingTasks.map((task) => task.title).join("、"))
        }
        return send(res, 200, {
          message: gained > 0 ? `本次 +${gained} 积分（${report.before}→${report.after}）` : `没有新增积分（当前 ${report.after}/2600）`,
          details,
        })
      }
    } catch (error) {
      return send(res, 500, { error: String(error?.message || error) })
    }

    return send(res, 404, { error: "not found" })
  })

  const bind = (p) =>
    new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener("listening", onListening)
        reject(error)
      }
      const onListening = () => {
        server.removeListener("error", onError)
        resolve()
      }
      server.once("error", onError)
      server.once("listening", onListening)
      server.listen(p, "127.0.0.1")
    })

  let actualPort = port
  try {
    await bind(port)
    // port=0 时内核分配实际端口
    actualPort = server.address().port
  } catch (error) {
    if (error?.code !== "EADDRINUSE") throw error
    // 端口被占就换一个空闲端口；launcher 用固定端口跳，所以正常只用第一个
    actualPort = 0
    await bind(0)
    actualPort = server.address().port
  }

  OWN = new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`])
  HOSTS = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`])

  return {
    port: actualPort,
    server,
    close: async () => await new Promise((resolve) => server.close(resolve)),
  }
}
