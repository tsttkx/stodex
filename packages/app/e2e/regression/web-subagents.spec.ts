import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { asyncTaskTool } from "../../src/context/session-v2-tool.fixture"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const childA = "ses_subagents_parallel_a"
const childB = "ses_subagents_parallel_b"
const nestedChild = "ses_subagents_nested"
const otherHost = "ses_subagents_other_host"
const secondServer = `http://127.0.0.1:${Number(new URL(fixture.serverKey).port) + 1}`
const href = (id: string, server = fixture.serverKey) => `/server/${base64Encode(server)}/session/${id}`
const panelSelector = '[data-component="web-subagents"]'
const detailSelector = '[data-component="web-subagent-detail"]'

// This is the public, redacted SessionAgentTask.members projection, not AgentView.
type Member = {
  taskID: string
  childID: string
  parentID: string
  name: string
  description: string
  agent: string
  state: "preparing" | "running" | "closing" | "settled"
  background?: boolean
  contextMode?: "fresh" | "fork"
  timeCreated: number
  timeUpdated: number
  outcome?: {
    status: "completed" | "failed" | "cancelled"
    reason: string
    resultMessageID?: string
    durationMs?: number
    cancellationSource?: "agent" | "user"
  }
}

const readOutputs = [
  '{\n  "name": "@fixture/utils",\n  "version": "1.0.0"\n}',
  Array.from({ length: 80 }, (_, index) => `export const identity${index} = <T>(value: T): T => value`).join("\n"),
  "export const legacy = true\n",
]

const nativePatch = {
  applied: [
    { type: "add", resource: "RESULT.md", target: `${session().directory}/RESULT.md` },
    { type: "update", resource: "src/index.ts", target: `${session().directory}/src/index.ts` },
  ],
  files: [
    {
      file: "src/index.ts",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch:
        "--- src/index.ts\n+++ src/index.ts\n@@ -1 +1 @@\n-export const nativeBefore = true\n+export const nativeAfter = true\n",
    },
    {
      file: "RESULT.md",
      status: "added",
      additions: 1,
      deletions: 0,
      patch: "--- /dev/null\n+++ RESULT.md\n@@ -0,0 +1 @@\n+Native patch contract verified\n",
    },
  ],
}

function member(childID: string, patch: Partial<Member> = {}): Member {
  return {
    taskID: `task_${childID}`,
    childID,
    parentID: sessionID,
    name: childID === childA ? "authentication-review" : "storage-review",
    description: childID === childA ? "Review authentication boundaries" : "Review storage boundaries",
    agent: "general",
    state: "running",
    background: true,
    contextMode: "fresh",
    timeCreated: 1700000000000,
    timeUpdated: 1700000001000,
    ...patch,
  }
}

function history(id: string, turns = 1): SessionMessage[] {
  return Array.from({ length: turns }, (_, index): SessionMessage[] => {
    const suffix = `${id}_${String(index).padStart(4, "0")}`
    return [
      {
        id: `msg_${suffix}_a`,
        type: "user",
        text: `Child prompt ${index} for ${id}`,
        time: { created: 1700000000000 + index * 2000 },
      },
      {
        id: `msg_${suffix}_b`,
        type: "assistant",
        agent: "general",
        model: { providerID: "stodex", id: "claude-opus-4-6" },
        time: { created: 1700000001000 + index * 2000, completed: 1700000001900 + index * 2000 },
        finish: "stop",
        content: [{ id: `prt_${suffix}`, type: "text", text: `Durable child answer ${index} for ${id}` }],
      },
    ]
  }).flat()
}

async function setup(
  page: Page,
  options: {
    empty?: boolean
    long?: boolean
    nested?: boolean
    holdList?: boolean
    failList?: boolean
    failDetail?: boolean
    permission?: boolean
    reads?: boolean
    patch?: "snapshot" | "live"
  } = {},
) {
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  const gates = { list: Promise.withResolvers<void>(), detail: Promise.withResolvers<void>() }
  const state = {
    members: options.empty
      ? []
      : [
          member(childA),
          member(childB),
          ...(options.nested ? [member(nestedChild, { parentID: childA, name: "nested-review" })] : []),
        ],
    failList: options.failList ?? false,
    failDetail: options.failDetail ?? false,
    holdList: options.holdList ?? false,
    holdDetail: false,
    patchCompleted: options.patch === "snapshot",
    completedLists: 0,
    permissions: options.permission
      ? [
          {
            id: "per_subagent_read",
            sessionID: childA,
            action: "read",
            resources: ["src/auth.ts"],
            source: { type: "tool", messageID: `msg_${childA}_0000_b`, callID: "call_child_read" },
          },
        ]
      : [],
    requests: [] as { origin: string; path: string; method: string; body: unknown }[],
  }
  const children = [childA, childB, ...(options.nested ? [nestedChild] : [])].map((id) => ({
    ...session(),
    id,
    parentID: id === nestedChild ? childA : sessionID,
    title: `Task ${id}`,
  }))
  const sessions = [session(), { ...session(), id: otherHost, title: "Other task host" }, ...children]
  await mockStodexServer(page, {
    sessions,
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: "idle" }, [childA]: { type: "busy" }, [childB]: { type: "busy" } },
  })
  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (![fixture.serverKey, secondServer].includes(url.origin)) return route.fallback()
    const path = url.pathname
    state.requests.push({
      origin: url.origin,
      path,
      method: request.method(),
      body: request.postData() ? request.postDataJSON() : undefined,
    })
    const json = (value: unknown, status = 200) =>
      route.fulfill({ status, json: value, headers: { "access-control-allow-origin": "*" } })
    if (request.method() === "OPTIONS")
      return route.fulfill({
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "*",
          "access-control-allow-methods": "*",
        },
      })
    const list = path.match(/^\/api\/session\/([^/]+)\/agent-tasks$/)
    if (list) {
      const data = url.origin === fixture.serverKey && list[1] === sessionID ? structuredClone(state.members) : []
      if (state.holdList && url.origin === fixture.serverKey && list[1] === sessionID) await gates.list.promise
      await (state.failList ? json({ message: "Task snapshot unavailable" }, 503) : json({ data }))
      if (url.origin === fixture.serverKey && list[1] === sessionID) state.completedLists++
      return
    }
    if (path === "/api/permission/request")
      return json({ data: url.origin === fixture.serverKey ? state.permissions : [] })
    if (path === `/api/session/${childA}/permission/per_subagent_read/reply`) {
      expect(request.postDataJSON()).toEqual({ reply: "once" })
      state.permissions = []
      return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } })
    }
    const native = path.match(/^\/api\/session\/([^/]+)\/message$/)
    if (native) {
      const id = native[1]!
      if (url.origin === secondServer) return json({ data: [], cursor: {} })
      if (id === childA && state.holdDetail) await gates.detail.promise
      if (id === childA && state.failDetail) return json({ message: "Child transcript unavailable" }, 503)
      if (id === sessionID) {
        const messages = history(id)
        const reply = messages[1]
        if (reply?.type === "assistant")
          reply.content = [
            {
              ...asyncTaskTool,
              state: {
                ...asyncTaskTool.state,
                structured: { ...asyncTaskTool.state.structured, agentId: childA, taskID: `task_${childA}` },
              },
            },
          ]
        return json({ data: messages.toReversed(), cursor: {} })
      }
      if (![childA, childB, nestedChild].includes(id)) return json({ data: [], cursor: {} })
      const messages = history(id, options.long && id === childA ? 90 : 1)
      if (id === childA && options.patch) {
        const reply = messages[1]
        if (reply?.type === "assistant")
          reply.content = [
            {
              type: "tool",
              id: "call_native_patch_ui",
              name: "apply_patch",
              provider: { executed: false },
              time: { created: 1700000001100, ...(state.patchCompleted ? { completed: 1700000001200 } : {}) },
              state: state.patchCompleted
                ? {
                    status: "completed",
                    input: { patchText: "*** Begin Patch\n*** End Patch" },
                    content: [],
                    outputPaths: [],
                    structured: nativePatch,
                  }
                : {
                    status: "running",
                    input: { patchText: "*** Begin Patch\n*** End Patch" },
                    structured: {},
                    content: [],
                  },
            },
          ]
      }
      if (id === childA && options.reads) {
        const reply = messages[1]
        if (reply?.type === "assistant")
          reply.content = [
            // Exact native input shapes from the real oh-my-pi Luna subagent.
            { path: "packages/utils/package.json", offset: 1, limit: 200 },
            { path: "packages/utils/src/abortable.ts", offset: 1, limit: 200 },
            { filePath: "src/legacy.ts", path: "src/ignored.ts", offset: 1, limit: 200 },
          ].map((input, index) => ({
            type: "tool",
            id: `call_native_read_${index}`,
            name: "read",
            provider: { executed: false },
            time: { created: 1700000001100 + index, completed: 1700000001200 + index },
            state: {
              status: "completed",
              input,
              // Native read persists text-page content without text blocks.
              content: [],
              outputPaths: [],
              structured: {
                type: "text-page",
                content: readOutputs[index]!,
                mime: "text/plain",
                offset: 1,
                truncated: false,
              },
            },
          }))
      }
      if (id === childA && options.nested) {
        const reply = messages[1]
        if (reply?.type === "assistant")
          reply.content.push({
            ...asyncTaskTool,
            state: {
              ...asyncTaskTool.state,
              structured: { ...asyncTaskTool.state.structured, agentId: nestedChild, taskID: `task_${nestedChild}` },
            },
          })
      }
      const all = url.searchParams.get("order") === "asc" ? messages : messages.toReversed()
      const offset = Number(url.searchParams.get("cursor") ?? 0)
      const limit = Number(url.searchParams.get("limit") ?? 80)
      const end = Math.min(offset + limit, all.length)
      return json({ data: all.slice(offset, end), cursor: end < all.length ? { next: String(end) } : {} })
    }
    if (/^\/session\/[^/]+\/children$/.test(path))
      return json([
        ...children,
        {
          ...session(),
          id: "ses_workflow_excluded",
          parentID: sessionID,
          title: "Static Workflow unrelated child",
          metadata: { staticWorkflow: { jobID: "job_other" } },
        },
        { ...session(), id: "ses_copy_excluded", parentID: sessionID, title: "Plain session copy" },
      ])
    if (url.origin !== secondServer) return route.fallback()
    if (path === "/global/event" || path === "/event")
      return route.fulfill({ contentType: "text/event-stream", body: "retry: 30000\n\n" })
    if (path === "/global/health") return json({ healthy: true, version: "subagent-scope" })
    if (path === "/provider") return json(fixture.provider)
    if (path === "/path")
      return json({
        directory: session().directory,
        worktree: session().directory,
        config: session().directory,
        state: session().directory,
        home: "C:/Stodex",
      })
    if (path === "/project") return json([fixture.project])
    if (path === "/project/current") return json(fixture.project)
    if (path === "/session") return json(sessions)
    if (path === `/session/${sessionID}`) return json(session())
    if (path === "/agent") return json([{ name: "build", mode: "primary" }])
    if (path.endsWith("/runtime/open")) return json({ data: true })
    if (path === "/api/question/request") return json({ data: [] })
    if (["/global/config", "/config", "/provider/auth", "/mcp", "/session/status"].includes(path)) return json({})
    return json([])
  })
  await page.addInitScript(
    ({ server, secondServer, id, otherHost }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [secondServer] }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([
          { type: "session", server, sessionId: id },
          { type: "session", server, sessionId: otherHost },
          { type: "session", server: secondServer, sessionId: id },
        ]),
      )
    },
    { server: fixture.serverKey, secondServer, id: sessionID, otherHost },
  )
  await page.goto(href(sessionID))
  await transport.waitForConnection()
  if (!options.empty && !options.holdList) await expect(page.locator(panelSelector)).toBeVisible()
  if (options.empty || options.holdList)
    await expect.poll(() => state.requests.some((item) => item.path.endsWith("/agent-tasks"))).toBe(true)
  return { state, gates, transport }
}

async function open(page: Page) {
  const panel = page.locator(panelSelector)
  const toggle = panel.locator('[data-action="subagents-toggle"]')
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click()
  return panel
}

function writes(requests: { path: string; method: string }[]) {
  return requests.filter(
    (item) =>
      !["GET", "OPTIONS"].includes(item.method) &&
      !/\/runtime\/(open|close)$/.test(item.path) &&
      item.path !== "/session/usage",
  )
}

test("parallel ordinary Task launches remain active, never inherit launch completion or unrelated children", async ({
  page,
}) => {
  const data = await setup(page)
  const panel = await open(page)
  for (const id of [childA, childB])
    await expect(panel.locator(`[data-subagent-session-id="${id}"]`)).toHaveAttribute("data-subagent-state", "running")
  await expect(panel.locator("[data-subagent-session-id]")).toHaveCount(2)
  await expect(panel).not.toContainText("Static Workflow unrelated child")
  await expect(panel).not.toContainText("Plain session copy")
  await expect(panel.getByRole("progressbar")).toHaveCount(0)
  await panel.getByRole("tab", { name: /^Done \(/ }).click()
  await expect(panel.locator("[data-subagent-session-id]")).toHaveCount(0)
  expect(data.state.requests.some((item) => item.path.startsWith("/api/agent-view"))).toBe(false)
  expect(data.state.requests.some((item) => item.path === `/api/session/${childA}/message`)).toBe(false)
  expect(writes(data.state.requests)).toEqual([])
})

test("durable completed failed and user-stopped outcomes restore after refresh, while closing stays active", async ({
  page,
}) => {
  const data = await setup(page)
  data.state.members = [
    member(childA, {
      state: "settled",
      outcome: { status: "completed", reason: "result", resultMessageID: `msg_${childA}_0000_b` },
    }),
    member(childB, {
      state: "settled",
      outcome: { status: "failed", reason: "provider-error" },
    }),
    member("ses_subagents_stopped", {
      state: "settled",
      outcome: { status: "cancelled", reason: "user-interrupt", cancellationSource: "user" },
    }),
    member("ses_subagents_closing", { state: "closing", outcome: { status: "completed", reason: "result" } }),
  ]
  await page.reload()
  const panel = await open(page)
  await expect(panel.locator('[data-subagent-session-id="ses_subagents_closing"]')).toHaveAttribute(
    "data-subagent-status",
    "closing",
  )
  await panel.getByRole("tab", { name: /^Done \(/ }).click()
  for (const [id, status] of [
    [childA, "completed"],
    [childB, "failed"],
    ["ses_subagents_stopped", "cancelled"],
  ])
    await expect(panel.locator(`[data-subagent-session-id="${id}"]`)).toHaveAttribute("data-subagent-status", status!)
  await expect(panel.locator("[data-subagent-session-id]")).toHaveCount(3)
  expect(writes(data.state.requests)).toEqual([])
})

test("native permission waiting is visible and approval remains in the existing host permission dock", async ({
  page,
}) => {
  const data = await setup(page)
  const panel = await open(page)
  data.state.permissions = [
    {
      id: "per_subagent_read",
      sessionID: childA,
      action: "read",
      resources: ["src/auth.ts"],
      source: { type: "tool", messageID: `msg_${childA}_0000_b`, callID: "call_child_read" },
    },
  ]
  await data.transport.send({
    directory: session().directory,
    payload: { id: "evt_subagent_permission", type: "permission.v2.asked", properties: data.state.permissions[0] },
  })
  await expect(panel.locator(`[data-subagent-session-id="${childA}"]`)).toHaveAttribute(
    "data-subagent-status",
    "waiting_permission",
  )
  await expect(panel.getByRole("button", { name: "Allow once", exact: true })).toHaveCount(0)
  const allow = page.getByRole("button", { name: "Allow once", exact: true })
  await expect(allow).toBeVisible()
  const reply = page.waitForResponse(
    (response) => new URL(response.url()).pathname === `/api/session/${childA}/permission/per_subagent_read/reply`,
  )
  await allow.click()
  expect((await reply).status()).toBe(204)
  await data.transport.send({
    directory: session().directory,
    payload: {
      id: "evt_subagent_permission_replied",
      type: "permission.v2.replied",
      properties: { sessionID: childA, requestID: "per_subagent_read", reply: "once" },
    },
  })
  await expect(panel.locator(`[data-subagent-session-id="${childA}"]`)).toHaveAttribute(
    "data-subagent-status",
    "running",
  )
  expect(writes(data.state.requests).map((item) => item.path)).toEqual([
    `/api/session/${childA}/permission/per_subagent_read/reply`,
  ])
  await expect(page).toHaveURL(href(sessionID))
})

test("native question and retry events update the child while runtime idle cannot fabricate completion", async ({
  page,
}) => {
  const data = await setup(page)
  const panel = await open(page)
  const row = panel.locator(`[data-subagent-session-id="${childA}"]`)
  await data.transport.send({
    directory: session().directory,
    payload: {
      id: "evt_subagent_question",
      type: "question.v2.asked",
      properties: {
        id: "que_subagent_design",
        sessionID: childA,
        questions: [
          {
            header: "Design",
            question: "Which storage boundary?",
            options: [{ label: "Existing", description: "Use current storage" }],
          },
        ],
      },
    },
  })
  await expect(row).toHaveAttribute("data-subagent-status", "waiting_question")
  await data.transport.send({
    directory: session().directory,
    payload: {
      id: "evt_subagent_question_replied",
      type: "question.v2.replied",
      properties: { sessionID: childA, requestID: "que_subagent_design", answers: [["Existing"]] },
    },
  })
  await data.transport.send({
    directory: session().directory,
    payload: {
      type: "session.status",
      properties: {
        sessionID: childA,
        status: { type: "retry", attempt: 1, message: "Retrying provider", next: Date.now() + 60000 },
      },
    },
  })
  await expect(row).toHaveAttribute("data-subagent-status", "retrying")
  await data.transport.send({
    directory: session().directory,
    payload: { type: "session.status", properties: { sessionID: childA, status: { type: "idle" } } },
  })
  await expect(row).toHaveAttribute("data-subagent-status", "running")
  data.state.members[0] = member(childA, {
    state: "settled",
    outcome: { status: "completed", reason: "result", resultMessageID: `msg_${childA}_0000_b`, durationMs: 1000 },
  })
  await expect(row).toHaveCount(0)
  await panel.getByRole("tab", { name: /^Done \(/ }).click()
  await expect(row).toHaveAttribute("data-subagent-status", "completed")
  await page.reload()
  await open(page)
  await panel.getByRole("tab", { name: /^Done \(/ }).click()
  await expect(row).toHaveAttribute("data-subagent-status", "completed")
  expect(writes(data.state.requests)).toEqual([])
})

test("child read tools expand durable native output and preserve filenames and legacy filePath titles after reload", async ({
  page,
}) => {
  await setup(page, { reads: true })
  for (const reload of [false, true]) {
    if (reload) await page.reload()
    const panel = await open(page)
    await panel.locator(`[data-subagent-session-id="${childA}"]`).click()
    const detail = page.locator(detailSelector)
    const triggers = detail.locator('[data-component="tool-trigger"]')
    await expect(triggers).toHaveCount(3)
    await expect(triggers.locator('[data-slot="basic-tool-tool-subtitle"]')).toHaveText([
      "package.json",
      "abortable.ts",
      "legacy.ts",
    ])
    for (const trigger of await triggers.all()) {
      await expect(trigger).toContainText("offset=1")
      await expect(trigger).toContainText("limit=200")
    }
    for (const index of [0, 1, 2]) {
      const output = detail.locator(
        `[data-timeline-part-id="call_native_read_${index}"] [data-component="tool-output"]`,
      )
      await expect(output).toBeHidden()
      await triggers.nth(index).click()
      await expect(output).toBeVisible()
      await expect(output.locator("pre")).toHaveText(readOutputs[index]!)
      if (index === 1) expect(await output.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true)
      await triggers.nth(index).click()
      await expect(output).toBeHidden()
    }
    await expect(detail).not.toContainText("ignored.ts")
    await detail.locator('[data-action="subagent-back"]').click()
    await expect(page).toHaveURL(href(sessionID))
  }
})

for (const source of ["snapshot", "live"] as const) {
  test(`native apply_patch ${source} results expose clickable modified and added diffs and survive reload`, async ({
    page,
  }) => {
    const data = await setup(page, { patch: source })
    const show = async () => {
      const panel = await open(page)
      await panel.locator(`[data-subagent-session-id="${childA}"]`).click()
      return page.locator(detailSelector).locator('[data-timeline-part-id="call_native_patch_ui"]')
    }
    const card = await show()
    await expect(card).toBeVisible()
    if (source === "live") {
      await expect(card.locator('[data-scope="apply-patch"]')).toHaveCount(0)
      // Hold the post-event history refresh: the first diff must be rendered
      // from the real SSE adapter, never supplied by a snapshot fallback.
      data.state.holdDetail = true
      data.state.patchCompleted = true
      await data.transport.send({
        directory: session().directory,
        payload: {
          id: "evt_native_patch_ui_success",
          type: "session.next.tool.success",
          properties: {
            sessionID: childA,
            assistantMessageID: `msg_${childA}_0000_b`,
            callID: "call_native_patch_ui",
            timestamp: 1700000001200,
            structured: nativePatch,
            content: [],
            provider: { executed: false },
          },
        },
      })
    }
    const inspect = async () => {
      await expect(card.locator('[data-component="tool-trigger"]')).toContainText("2 files")
      const trigger = card.locator('[data-slot="collapsible-trigger"]').first()
      if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click()
      const accordion = card.locator('[data-scope="apply-patch"]')
      await expect(accordion.locator('[data-slot="apply-patch-filename"]')).toHaveText(["index.ts", "RESULT.md"])
      for (const [type, filename, lines] of [
        ["update", "index.ts", ["nativeBefore", "nativeAfter"]],
        ["add", "RESULT.md", ["Native patch contract verified"]],
      ] as const) {
        const item = accordion.locator(`[data-slot="accordion-item"][data-type="${type}"]`)
        const fileTrigger = item.locator('[data-slot="accordion-trigger"]')
        const diff = item.locator('[data-component="apply-patch-file-diff"]')
        if ((await fileTrigger.getAttribute("aria-expanded")) !== "true")
          await fileTrigger.getByText(filename, { exact: true }).click()
        await expect(diff).toBeVisible()
        for (const line of lines)
          await expect(diff.locator("[data-line]").filter({ hasText: line }).first()).toBeVisible()
        // Clicking the actual filename toggles the existing file accordion.
        await fileTrigger.getByText(filename, { exact: true }).click()
        await expect(diff).toBeHidden()
        await fileTrigger.getByText(filename, { exact: true }).click()
        await expect(diff).toBeVisible()
        for (const line of lines)
          await expect(diff.locator("[data-line]").filter({ hasText: line }).first()).toBeVisible()
      }
    }
    try {
      await inspect()
    } finally {
      data.state.holdDetail = false
      data.gates.detail.resolve()
    }
    await page.reload()
    await show()
    await inspect()
    await expect(page).toHaveURL(href(sessionID))
    expect(writes(data.state.requests)).toEqual([])
  })
}

test("child transcript opens and scrolls independently and returns without changing the host route or draft", async ({
  page,
}) => {
  const data = await setup(page, { long: true })
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Keep this unsent parent draft")
  const panel = await open(page)
  await panel.locator(`[data-subagent-session-id="${childA}"]`).click()
  const detail = page.locator(detailSelector)
  const transcript = detail.locator(`[data-session-id="${childA}"]`)
  await expect(transcript).toContainText(`Child prompt 89 for ${childA}`)
  expect(await transcript.locator("article[data-message-id]").count()).toBeLessThan(80)
  const older = detail.getByRole("button", { name: "Load older messages", exact: true })
  for (let index = 0; index < 5 && (await older.count()); index++) {
    const loaded = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/api/session/${childA}/message` &&
        new URL(response.url()).searchParams.has("cursor"),
    )
    await older.click()
    const result = (await (await loaded).json()) as { cursor: { next?: string } }
    if (result.cursor.next) await expect(older).toBeEnabled()
    if (!result.cursor.next) await expect(older).toHaveCount(0)
  }
  await expect(older).toHaveCount(0)
  await transcript.evaluate((element) => element.scrollTo({ top: 0 }))
  await expect(transcript).toContainText(`Child prompt 0 for ${childA}`)
  await transcript.focus()
  await page.keyboard.press("End")
  await transcript.evaluate((element) => element.scrollTo({ top: element.scrollHeight }))
  await expect(transcript).toContainText(`Durable child answer 89 for ${childA}`)
  expect(await transcript.locator("article[data-message-id]").count()).toBeLessThan(180)
  await expect(page).toHaveURL(href(sessionID))
  await detail.locator('[data-action="subagent-back"]').click()
  await expect(detail).toHaveCount(0)
  await expect(editor).toHaveText("Keep this unsent parent draft")
  await panel.locator(`[data-subagent-session-id="${childB}"]`).click()
  await expect(page.locator(detailSelector).locator(`[data-session-id="${childB}"]`)).toContainText(
    `Child prompt 0 for ${childB}`,
  )
  await page.keyboard.press("Escape")
  await expect(page.locator(detailSelector)).toHaveCount(0)
  expect(writes(data.state.requests)).toEqual([])
})

test("list failures show an error and retry the real snapshot instead of reporting no children", async ({ page }) => {
  const data = await setup(page, { failList: true })
  const panel = await open(page)
  await expect(panel.getByRole("alert")).toBeVisible()
  data.state.failList = false
  await panel.locator('[data-action="subagents-retry"]').click()
  await expect(panel.locator(`[data-subagent-session-id="${childA}"]`)).toBeVisible()
  await expect(panel.getByRole("alert")).toHaveCount(0)
  expect(writes(data.state.requests)).toEqual([])
})

test("child transcript failure preserves the list and retries only the selected child", async ({ page }) => {
  const data = await setup(page, { failDetail: true })
  const panel = await open(page)
  await panel.locator(`[data-subagent-session-id="${childA}"]`).click()
  const detail = page.locator(detailSelector)
  await expect(detail.getByRole("alert")).toBeVisible()
  data.state.failDetail = false
  await detail.locator('[data-action="subagent-detail-retry"]').click()
  await expect(detail.locator(`[data-session-id="${childA}"]`)).toContainText(`Durable child answer 0 for ${childA}`)
  await expect(detail.getByRole("alert")).toHaveCount(0)
  await expect(page).toHaveURL(href(sessionID))
  expect(data.state.requests.some((item) => item.path === `/api/session/${childB}/message`)).toBe(false)
})

test("native child text streams into the open transcript without changing the host message or draft", async ({
  page,
}) => {
  const data = await setup(page)
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Parent draft must survive child activity")
  const panel = await open(page)
  await panel.locator(`[data-subagent-session-id="${childA}"]`).click()
  const detail = page.locator(detailSelector)
  const transcript = detail.locator(`[data-session-id="${childA}"]`)
  await expect(transcript).toContainText(`Durable child answer 0 for ${childA}`)
  const properties = {
    sessionID: childA,
    assistantMessageID: `msg_${childA}_0000_b`,
    textID: "prt_subagent_live",
    timestamp: 1700000002500,
  }
  await data.transport.send({
    directory: session().directory,
    payload: {
      id: "evt_subagent_text_start",
      type: "session.next.text.started",
      properties,
    },
  })
  await data.transport.send({
    directory: session().directory,
    payload: {
      id: "evt_subagent_text_delta",
      type: "session.next.text.delta",
      properties: { ...properties, delta: "Live child boundary evidence" },
    },
  })
  await expect(transcript).toContainText("Live child boundary evidence")
  await data.transport.send({
    directory: session().directory,
    payload: {
      id: "evt_subagent_text_end",
      type: "session.next.text.ended",
      properties: { ...properties, text: "Live child boundary evidence" },
    },
  })
  await detail.locator('[data-action="subagent-back"]').click()
  await expect(page).toHaveURL(href(sessionID))
  await expect(editor).toHaveText("Parent draft must survive child activity")
  await expect(page.locator("body")).not.toContainText("Live child boundary evidence")
  expect(writes(data.state.requests)).toEqual([])
})

test("nested ordinary Task cards open their real transcript and Back returns through the same panel", async ({
  page,
}) => {
  const data = await setup(page, { nested: true })
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Keep parent draft while inspecting descendants")
  const panel = await open(page)
  await panel.locator(`[data-subagent-session-id="${childA}"]`).click()
  const detail = page.locator(detailSelector)
  await expect(detail).toHaveAttribute("data-subagent-session-id", childA)
  await detail.locator('[data-component="task-tool-card"]').click()
  await expect(detail).toHaveAttribute("data-subagent-session-id", nestedChild)
  await expect(detail.locator(`[data-session-id="${nestedChild}"]`)).toContainText(
    `Durable child answer 0 for ${nestedChild}`,
  )
  await expect(page).toHaveURL(href(sessionID))
  await detail.locator('[data-action="subagent-back"]').click()
  await expect(detail).toHaveAttribute("data-subagent-session-id", childA)
  await expect(detail.locator(`[data-session-id="${childA}"]`)).toContainText(`Durable child answer 0 for ${childA}`)
  await expect(page).toHaveURL(href(sessionID))
  await detail.locator('[data-action="subagent-back"]').click()
  await expect(detail).toHaveCount(0)
  await expect(editor).toHaveText("Keep parent draft while inspecting descendants")
  expect(writes(data.state.requests)).toEqual([])
})

test("an empty ordinary task snapshot stays empty even when session.children contains other child types", async ({
  page,
}) => {
  const data = await setup(page, { empty: true })
  await expect(page.locator(panelSelector)).toHaveCount(0)
  await expect(page.locator("[data-subagent-session-id]")).toHaveCount(0)
  expect(data.state.requests.some((item) => item.path === `/api/session/${childA}/message`)).toBe(false)
})

test("a native Task reservation reveals the previously empty panel without reloading the host", async ({ page }) => {
  const data = await setup(page, { empty: true })
  await expect(page.locator(panelSelector)).toHaveCount(0)
  const task = member(childA, { state: "preparing" })
  data.state.members = [task]
  const source = {
    parentSessionID: sessionID,
    assistantMessageID: `msg_${sessionID}_0000_b`,
    toolCallID: "call_reserved_child",
  }
  const inputID = "msg_reserved_child_input"
  await data.transport.send({
    directory: session().directory,
    payload: {
      id: "evt_subagent_reserved",
      type: "session.next.agent-task.reserved",
      properties: {
        sessionID,
        timestamp: 1700000001000,
        task: {
          taskID: task.taskID,
          childID: childA,
          source,
          inputID,
          authorization: "test-fixture-only",
          name: task.name,
          description: task.description,
          agent: "general",
          query: { background: true, contextMode: "fresh" },
          state: "preparing",
          timeCreated: task.timeCreated,
          timeUpdated: task.timeUpdated,
        },
        receipt: {
          taskID: task.taskID,
          childID: childA,
          source,
          inputID,
          prompt: { text: "Review the authentication boundary" },
          delivery: "steer",
        },
      },
    },
  })
  const panel = await open(page)
  await expect(panel.locator(`[data-subagent-session-id="${childA}"]`)).toHaveAttribute(
    "data-subagent-status",
    "preparing",
  )
  await expect(page).toHaveURL(href(sessionID))
  expect(writes(data.state.requests)).toEqual([])
})

test("a preparing task is visible before its child session exists and does not request a nonexistent transcript", async ({
  page,
}) => {
  const data = await setup(page)
  const id = "ses_subagents_preparing"
  data.state.members = [member(id, { state: "preparing", name: "prepare-review" })]
  await page.reload()
  const panel = await open(page)
  const row = panel.locator(`[data-subagent-session-id="${id}"]`)
  await expect(row).toHaveAttribute("data-subagent-status", "preparing")
  await row.click()
  const detail = page.locator(detailSelector)
  await expect(detail).toBeVisible()
  await expect(detail.getByRole("alert")).toHaveCount(0)
  await expect(detail.getByRole("status")).toHaveCount(0)
  expect(data.state.requests.some((item) => item.path === `/api/session/${id}/message`)).toBe(false)
  await detail.locator('[data-action="subagent-back"]').click()
  await expect(row).toBeFocused()
  expect(writes(data.state.requests)).toEqual([])
})

for (const crossServer of [false, true]) {
  test(`late task snapshot cannot populate another ${crossServer ? "server with the same session ID" : "host session"}`, async ({
    page,
  }) => {
    const data = await setup(page, { holdList: true })
    try {
      const target = crossServer ? href(sessionID, secondServer) : href(otherHost)
      await page.locator(`.web-session-sidebar a[href="${target}"]`).click()
      await expect(page).toHaveURL(target)
      await expect
        .poll(() =>
          data.state.requests.some(
            (item) =>
              item.path === `/api/session/${crossServer ? sessionID : otherHost}/agent-tasks` &&
              item.origin === (crossServer ? secondServer : fixture.serverKey),
          ),
        )
        .toBe(true)
      const completed = data.state.completedLists
      data.gates.list.resolve()
      await expect.poll(() => data.state.completedLists).toBeGreaterThan(completed)
      await expect(page.locator(panelSelector)).toHaveCount(0)
      await expect(page.locator(detailSelector)).toHaveCount(0)
      await expect(page).toHaveURL(target)
      expect(writes(data.state.requests)).toEqual([])
    } finally {
      data.gates.list.resolve()
    }
  })

  test(`late child response cannot leak into another ${crossServer ? "server with the same session ID" : "host session"}`, async ({
    page,
  }) => {
    const data = await setup(page)
    data.state.holdDetail = true
    try {
      const panel = await open(page)
      await panel.locator(`[data-subagent-session-id="${childA}"]`).click()
      await expect
        .poll(() => data.state.requests.some((item) => item.path === `/api/session/${childA}/message`))
        .toBe(true)
      await page.keyboard.press("Escape")
      const target = crossServer ? href(sessionID, secondServer) : href(otherHost)
      await page.locator(`.web-session-sidebar a[href="${target}"]`).click()
      await expect(page).toHaveURL(target)
      const finished = page.waitForResponse(
        (response) => new URL(response.url()).pathname === `/api/session/${childA}/message`,
      )
      data.gates.detail.resolve()
      await (await finished).finished()
      await expect(page.locator(detailSelector)).toHaveCount(0)
      await expect(page.locator(panelSelector)).toHaveCount(0)
      await expect(page.locator("[data-subagent-session-id]")).toHaveCount(0)
      await expect(page.locator("body")).not.toContainText(`Durable child answer 0 for ${childA}`)
      expect(writes(data.state.requests)).toEqual([])
    } finally {
      data.gates.detail.resolve()
      data.gates.list.resolve()
    }
  })
}

test("long child labels fit a narrow viewport and keyboard entry and back preserve focus", async ({ page }) => {
  const data = await setup(page)
  data.state.members[0]!.name = "Long authentication boundary review ".repeat(12)
  data.state.members[0]!.description = "多项目共享会话审查与边界验证 ".repeat(15)
  await page.setViewportSize({ width: 480, height: 820 })
  await page.reload()
  const panel = await open(page)
  const row = panel.locator(`[data-subagent-session-id="${childA}"]`)
  await expect(row).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)
  await row.focus()
  await page.keyboard.press("Enter")
  await expect(page.locator(detailSelector)).toBeVisible()
  await expect(page.locator(detailSelector).locator(`[data-session-id="${childA}"]`)).toContainText(
    `Durable child answer 0 for ${childA}`,
  )
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)
  await page.keyboard.press("Escape")
  await expect(page.locator(detailSelector)).toHaveCount(0)
  await expect(row).toBeFocused()
})

test("Done task polling preserves focus after closing a transcript and subsequent metadata updates", async ({
  page,
}) => {
  const data = await setup(page)
  data.state.members[0] = member(childA, {
    state: "settled",
    outcome: { status: "cancelled", reason: "Review stopped", durationMs: 1500 },
  })
  await page.reload()
  const panel = await open(page)
  await panel.getByRole("tab", { name: /^Done \(/ }).click()
  const row = panel.locator(`[data-subagent-session-id="${childA}"]`)
  await row.click()
  const detail = page.locator(detailSelector)
  await expect(detail.locator(`[data-session-id="${childA}"]`)).toContainText(`Durable child answer 0 for ${childA}`)

  // The other task remains active, so these snapshots arrive through real polling.
  data.state.members[0] = {
    ...data.state.members[0]!,
    description: "Updated while the transcript is open",
    timeUpdated: 1700000002000,
  }
  await expect(detail).toContainText("Updated while the transcript is open")
  await detail.locator('[data-action="subagent-back"]').click()
  await expect(detail).toHaveCount(0)
  await expect(row).toBeFocused()

  data.state.members[0] = {
    ...data.state.members[0]!,
    description: "Updated after returning to the task list",
    timeUpdated: 1700000003000,
  }
  await expect(row).toContainText("Updated after returning to the task list")
  await expect(row).toBeFocused()
  await expect(page).toHaveURL(href(sessionID))
  expect(writes(data.state.requests)).toEqual([])
})

test("closing a task that settled while open returns focus to its list entry point", async ({ page }) => {
  const data = await setup(page)
  const panel = await open(page)
  await panel.locator(`[data-subagent-session-id="${childA}"]`).click()
  const detail = page.locator(detailSelector)
  await expect(detail).toBeVisible()
  data.state.members[0] = member(childA, {
    state: "settled",
    outcome: { status: "completed", reason: "Review finished while open", durationMs: 1500 },
  })
  await expect(detail).toContainText("Review finished while open")
  await expect(panel.locator(`[data-subagent-session-id="${childA}"]`)).toHaveCount(0)
  await page.keyboard.press("Escape")
  await expect(detail).toHaveCount(0)
  await expect(panel.locator('[data-action="subagents-toggle"]')).toBeFocused()
  await expect(page).toHaveURL(href(sessionID))
  expect(writes(data.state.requests)).toEqual([])
})
