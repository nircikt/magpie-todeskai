import assert from "node:assert/strict"
import test from "node:test"

import { claimAllTasks, claimTask, flattenTasks, listTasks } from "../src/tasks.mjs"

function mockFetch(routes) {
  globalThis.fetch = async (url, init) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, "")
    const route = routes[path]
    if (!route) {
      return new Response(JSON.stringify({ code: 404, msg: "no route" }), { status: 200 })
    }
    const body = typeof route === "function" ? route(init) : route
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 })
  }
}

test("flattenTasks 展平分组", () => {
  const tasks = flattenTasks({
    groups: [
      { name: "G1", tasks: [{ task_id: "a", title: "A", points: 100, is_completed: true }] },
      { name: "G2", tasks: [{ task_id: "b", title: "B", points: 200, is_completed: false, transient: true }] },
    ],
  })
  assert.equal(tasks.length, 2)
  assert.deepEqual(tasks[0], { id: "a", title: "A", points: 100, completed: true, transient: false, group: "G1" })
  assert.equal(tasks[1].transient, true)
})

test("listTasks 读取进度", async () => {
  mockFetch({
    "/aiApi/user/tasks": {
      data: {
        groups: [{ name: "G", tasks: [{ task_id: "a", points: 100, is_completed: false }] }],
        earned: 500,
        total: 2600,
        percentage: 19,
      },
    },
  })
  try {
    const data = await listTasks({ token: "tok" })
    assert.equal(data.earned, 500)
    assert.equal(data.tasks.length, 1)
  } finally {
    delete globalThis.fetch
  }
})

test("claimTask 领到积分", async () => {
  mockFetch({
    "/aiApi/user/tasks/a/complete": {
      data: { completed: true, already_completed: false, points_granted: 200 },
    },
  })
  try {
    const result = await claimTask({ token: "tok", taskId: "a" })
    assert.equal(result.ok, true)
    assert.equal(result.pointsGranted, 200)
  } finally {
    delete globalThis.fetch
  }
})

test("claimTask 跳过 transient 内部任务", async () => {
  const result = await claimTask({ token: "tok", taskId: "first_registration" })
  assert.equal(result.ok, false)
  assert.equal(result.skipped, true)
})

test("claimAllTasks 只领能领的，汇总积分", async () => {
  const calls = []
  mockFetch({
    "/aiApi/user/tasks": {
      data: {
        groups: [
          {
            name: "G",
            tasks: [
              { task_id: "a", title: "A", points: 100, is_completed: false },
              { task_id: "b", title: "B", points: 200, is_completed: false },
              { task_id: "done", title: "Done", points: 300, is_completed: true },
              { task_id: "first_registration", title: "内部", points: 1000, is_completed: false, transient: true },
            ],
          },
        ],
        earned: 0,
        total: 1600,
      },
    },
    "/aiApi/user/tasks/a/complete": () => {
      calls.push("a")
      return { data: { completed: true, points_granted: 100 } }
    },
    "/aiApi/user/tasks/b/complete": () => {
      calls.push("b")
      return { data: { completed: false, points_granted: 0 } }
    },
  })
  try {
    const result = await claimAllTasks({ token: "tok" })
    assert.deepEqual(calls, ["a", "b"])
    assert.equal(result.granted, 100)
    assert.equal(result.claimed, 1)
    assert.equal(result.skipped, 2) // done + transient
  } finally {
    delete globalThis.fetch
  }
})
