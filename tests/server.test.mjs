import assert from "node:assert/strict"
import test from "node:test"

import { startServer } from "../server/points.mjs"

test("hosted page 服务：页面、ping、token 守卫", async () => {
  const server = await startServer({ port: 0 })
  try {
    const base = `http://127.0.0.1:${server.port}`

    const ping = await fetch(`${base}/api/ping`)
    assert.equal(ping.status, 200)
    assert.deepEqual(await ping.json(), { ok: true })

    const page = await fetch(base)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /开始自动任务/)
    assert.match(html, /自动任务领积分/)

    const match = html.match(/const TOKEN = ([^\n]+);/)
    assert.ok(match)
    const token = match[1].trim().replace(/^"|"$/g, "")
    assert.equal(token.length, 64)

    const withoutToken = await fetch(`${base}/api/status`)
    assert.equal(withoutToken.status, 403)
    assert.match((await withoutToken.json()).error, /口令不对/)

    const fromBadOrigin = await fetch(`${base}/api/ping`, {
      headers: { Origin: "https://evil.example" },
    })
    assert.equal(fromBadOrigin.status, 403)
  } finally {
    await server.close()
  }
})
