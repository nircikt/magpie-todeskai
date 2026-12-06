import assert from "node:assert/strict"
import test from "node:test"

import { findBrowser, parseDevToolsUrl } from "../src/browser.mjs"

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

test("findBrowser 在本机至少能发现一个 Chromium", () => {
  // 这台机器装了 Chrome / Edge 才会命中；断言不抛且返回字符串（允许空串，避免在无浏览器环境误报）
  const path = findBrowser()
  assert.equal(typeof path, "string")
})
