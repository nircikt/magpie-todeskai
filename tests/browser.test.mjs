import assert from "node:assert/strict"
import test from "node:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  findBrowser,
  findPageTarget,
  httpEndpointOf,
  launchArguments,
  parseDevToolsUrl,
  readDevToolsActivePort,
} from "../src/browser.mjs"

test("从浏览器 stderr 抠 DevTools ws 地址", () => {
  const sample =
    "DevTools listening on ws://127.0.0.1:52463/devtools/browser/53b1d1b9-8a5f-4a02-9e7c-3c2a1e0a9b12\n" +
    "some other output\n"
  assert.equal(
    parseDevToolsUrl(sample),
    "ws://127.0.0.1:52463/devtools/browser/53b1d1b9-8a5f-4a02-9e7c-3c2a1e0a9b12",
  )
  assert.equal(parseDevToolsUrl("nothing here"), "")
  assert.equal(parseDevToolsUrl(""), "")
})

test("ws 地址换算 http 端点", () => {
  assert.equal(httpEndpointOf("ws://127.0.0.1:52463/devtools/browser/abc"), "http://127.0.0.1:52463")
  assert.equal(httpEndpointOf("not a url"), "")
})

test("从 DevToolsActivePort 文件读端口（--remote-debugging-port=0 的可靠入口）", () => {
  const dir = mkdtempSync(join(tmpdir(), "todeskai-port-test-"))
  try {
    writeFileSync(join(dir, "DevToolsActivePort"), "61326\n/devtools/browser/974a8f27-e2e5\n", "utf8")
    assert.equal(readDevToolsActivePort(dir), "ws://127.0.0.1:61326/devtools/browser/974a8f27-e2e5")

    writeFileSync(join(dir, "DevToolsActivePort"), "garbage\n", "utf8")
    assert.equal(readDevToolsActivePort(dir), "")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  assert.equal(readDevToolsActivePort(join(tmpdir(), "definitely-not-here-" + Date.now())), "")
})

test("findPageTarget 挑 page target，并优先 uc.todeskai.com", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    return new Response(
      JSON.stringify([
        { type: "browser", url: "devtools://browser", webSocketDebuggerUrl: "ws://b/1" },
        { type: "page", url: "chrome://newtab/", webSocketDebuggerUrl: "ws://p/newtab" },
        { type: "page", url: "https://uc.todeskai.com/login", webSocketDebuggerUrl: "ws://p/uc" },
      ]),
      { status: 200 },
    )
  }
  try {
    assert.equal(await findPageTarget("http://127.0.0.1:1", { timeoutMs: 2000 }), "ws://p/uc")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("findBrowser 返回字符串（有浏览器就是路径，没有就是空串）", async () => {
  assert.equal(typeof (await findBrowser()), "string")
})

test("launchArguments 强制直连绕过全局代理（magpie 环境必需）", () => {
  const args = launchArguments({ profile: "C:\\prof", url: "https://uc.todeskai.com/login" })
  assert.ok(args.includes("--proxy-server=direct://"))
  assert.ok(args.includes("--proxy-bypass-list=*"))
  assert.ok(args.includes("--remote-allow-origins=*"))
  assert.ok(args.includes("--new-window"))
  assert.ok(args.includes("--user-data-dir=C:\\prof"))
  assert.ok(args.includes("https://uc.todeskai.com/login"))
})

test("launchArguments 显式 proxy 时不覆盖", () => {
  const args = launchArguments({ profile: "C:\\prof", proxyServer: "http://proxy:8080" })
  assert.ok(args.includes("--proxy-server=http://proxy:8080"))
  assert.ok(args.includes("--proxy-bypass-list=127.0.0.1;localhost"))
  assert.ok(!args.includes("--proxy-server=direct://"))
})

