import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage, TeamListResponse, BackgroundShell } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { asyncTaskTool } from "../../src/context/session-v2-tool.fixture"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"
import { dragColumn } from "../utils/resize"

const childA = "ses_subagents_parallel_a"
const childB = "ses_subagents_parallel_b"
const nestedChild = "ses_subagents_nested"
const otherHost = "ses_subagents_other_host"
const secondServer = `http://127.0.0.1:${Number(new URL(fixture.serverKey).port) + 1}`
const href = (id: string, server = fixture.serverKey) => `/server/${base64Encode(server)}/session/${id}`
const panelSelector = '[data-component="web-subagents"]'
const detailSelector = '[data-component="web-subagent-detail"]'
const parentCopyText = [
  "Parent result is distinct from the child reply.",
  ...Array.from(
    { length: 24 },
    (_, index) => `Parent paragraph ${index + 1}: retain this reading position while inspecting the child.`,
  ),
].join("\n\n")

test("subagent column boundary resizes beyond the old fixed ratio and retains its width", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await setup(page)
  const panel = await open(page)
  const handle = page.getByRole("separator", { name: "Review and files", exact: true })
  const before = (await panel.boundingBox())!.width
  await dragColumn(page, handle, 80)
  await expect.poll(async () => (await panel.boundingBox())!.width).toBeCloseTo(before - 80, 0)
  await dragColumn(page, handle, -120)
  const saved = before + 40
  await expect.poll(async () => (await panel.boundingBox())!.width).toBeCloseTo(saved, 0)
  await panel.locator(`[data-subagent-session-id="${childA}"]`).click()
  await expect(page.locator(detailSelector)).toBeVisible()
  await expect.poll(async () => (await panel.boundingBox())!.width).toBeCloseTo(saved, 0)
  await page.locator('[data-action="subagents-close"]').click()
  await open(page)
  await expect.poll(async () => (await panel.boundingBox())!.width).toBeCloseTo(saved, 0)
  await page.reload()
  await open(page)
  await expect.poll(async () => (await panel.boundingBox())!.width).toBeCloseTo(saved, 0)
  await expect(page).toHaveURL(href(sessionID))
})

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
    copy?: boolean
    sources?: boolean
    changes?: boolean
    patch?: "snapshot" | "live"
  } = {},
) {
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  const gates = { list: Promise.withResolvers<void>(), detail: Promise.withResolvers<void>() }
  const state = {
    members: options.empty
      ? []
      : [
          member(
            childA,
            options.copy
              ? {
                  state: "settled",
                  outcome: { status: "completed", reason: "result", resultMessageID: `msg_${childA}_0000_b` },
                }
              : {},
          ),
          member(childB),
          ...(options.nested ? [member(nestedChild, { parentID: childA, name: "nested-review" })] : []),
        ],
    failList: options.failList ?? false,
    failDetail: options.failDetail ?? false,
    holdList: options.holdList ?? false,
    holdDetail: false,
    patchCompleted: options.patch === "snapshot",
    completedLists: 0,
    teams: [] as TeamListResponse,
    shells: [] as BackgroundShell[],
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
  const sessions = [
    session(options.changes ? { summary: { additions: 2, deletions: 1, files: 1 } } : {}),
    { ...session(), id: otherHost, title: "Other task host" },
    ...children,
  ]
  const project = { ...fixture.project, icon: { color: "purple" } }
  await mockStodexServer(page, {
    sessions,
    directory: session().directory,
    project,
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
    if (path === "/teams") return json(url.origin === fixture.serverKey ? state.teams : [])
    if (path === `/api/session/${sessionID}/shell`) return json({ data: state.shells })
    if (path === `/api/session/${sessionID}/shell/shell_fixture/output`)
      return json({ content: "Listening on 127.0.0.1:4780", bytesTotal: 29 })
    if (path === `/api/session/${sessionID}/shell/shell_fixture/stop`) {
      state.shells = state.shells.map((shell) => ({ ...shell, status: "killed" }))
      return json({ data: true })
    }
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
        if (options.sources && messages[0]?.type === "user")
          messages[0].files = Array.from({ length: 4 }, (_, index) => ({
            uri: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text y="8">${index}</text></svg>`)}`,
            name: `source-${index + 1}.svg`,
            mime: "image/svg+xml",
          }))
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
            ...(options.copy
              ? [
                  {
                    id: "prt_parent_copy",
                    type: "text" as const,
                    text: parentCopyText,
                  },
                ]
              : []),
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
    if (path === "/project") return json([project])
    if (path === "/project/current") return json(project)
    if (path === "/experimental/session")
      return json(url.origin === secondServer ? [session()] : sessions.filter((item) => !item.parentID))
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
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server, secondServer] }))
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
  if (!options.empty && !options.holdList) await expect(page.locator('[data-action="subagents-menu"]')).toBeVisible()
  if (options.empty || options.holdList)
    await expect.poll(() => state.requests.some((item) => item.path.endsWith("/agent-tasks"))).toBe(true)
  return { state, gates, transport }
}

async function selectPeerSession(page: Page) {
  await page.locator(".web-brand").click()
  await page
    .getByRole("button")
    .filter({ has: page.locator('[data-action="home-server-collapse"]') })
    .filter({ hasText: new URL(secondServer).host })
    .click()
  await page.locator('[data-component="home-session-row"]').filter({ hasText: session().title }).click()
  await expect(page).toHaveURL(href(sessionID, secondServer))
}

async function open(page: Page) {
  const panel = page.locator(panelSelector)
  if (!(await panel.isVisible())) {
    await page.locator('[data-action="subagents-menu"]').click()
    await page.locator('[data-action="subagents-toggle"]').click()
  }
  await expect(panel).toBeVisible()
  await page.locator('[data-component="session-panel-row"]').evaluate(async (element) => {
    await Promise.all(
      Array.from(element.children)
        .flatMap((child) => child.getAnimations())
        .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
        .map((animation) => animation.finished),
    )
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  return panel
}

function writes(requests: { path: string; method: string }[]) {
  return requests.filter(
    (item) =>
      !["GET", "OPTIONS"].includes(item.method) &&
      !/\/runtime\/(open|close)$/.test(item.path) &&
      !/^\/web\/session\/[^/]+\/connect$/.test(item.path) &&
      item.path !== "/session/usage",
  )
}

for (const permission of ["granted", "denied"] as const) {
  test(`completed child side panel Copy response replaces the actual parent clipboard with the child text when clipboard API is ${permission}`, async ({
    page,
    context,
  }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const data = await setup(page, { copy: true })
    await page.bringToFront()
    const parent = page.locator('[data-component="text-part"][data-timeline-part-id="prt_parent_copy"]')
    await expect(parent).toContainText("Parent result is distinct from the child reply.")
    await parent.hover()
    await parent.getByRole("button", { name: "Copy response", exact: true }).click()
    await expect
      .poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, "\n")))
      .toBe(parentCopyText)

    const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport').first()
    await expect
      .poll(() => viewport.evaluate((element) => element.scrollHeight - element.clientHeight))
      .toBeGreaterThan(300)
    const bounds = (await viewport.boundingBox())!
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
    await page.mouse.wheel(0, -240)
    await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
    await expect
      .poll(() => viewport.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
      .toBeGreaterThan(100)
    const panel = await open(page)
    const row = panel.locator(`[data-subagent-session-id="${childA}"]`)
    const position = await viewport.evaluate((element) => element.scrollTop)
    await row.click()
    const detail = page.locator(detailSelector)
    const child = detail.locator(`[data-component="text-part"][data-timeline-part-id="prt_${childA}_0000"]`)
    await expect(child).toContainText(`Durable child answer 0 for ${childA}`)

    const cdp = await context.newCDPSession(page)
    const target = await cdp.send("Target.getTargetInfo")
    try {
      if (permission === "denied") {
        await cdp.send("Browser.setPermission", {
          permission: { name: "clipboard-write", allowWithoutSanitization: false },
          setting: "denied",
          origin: new URL(page.url()).origin,
          browserContextId: target.targetInfo.browserContextId,
        })
        await expect
          .poll(() =>
            page.evaluate(
              async () => (await navigator.permissions.query({ name: "clipboard-write" as PermissionName })).state,
            ),
          )
          .toBe("denied")
      }
      for (const item of [
        { part: `prt_${childA}_0000`, expected: `Durable child answer 0 for ${childA}` },
        { part: `msg_${childA}_0000_a:text`, expected: `Child prompt 0 for ${childA}` },
      ]) {
        const message = detail.locator(`[data-component="text-part"][data-timeline-part-id="${item.part}"]`)
        await message.hover()
        const button = message.locator('[data-slot="text-part-copy-wrapper"] button')
        await button.focus()
        await button.click()
        await expect(button).toHaveAttribute("aria-label", "Copied")
        try {
          await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(item.expected)
          await expect(button).toBeFocused()
        } finally {
          await info.attach(`modal-child-clipboard-${permission}-${item.part}`, {
            body: JSON.stringify({
              expected: item.expected,
              actual: await page.evaluate(() => navigator.clipboard.readText()),
              labelAfterPolling: await button.getAttribute("aria-label"),
              parentCopyEstablished: true,
              copiedLabelObserved: true,
              permission,
              method:
                "Actual parent, modal assistant and modal user Copy response; CDP permission only, no clipboard seed or navigator mock",
            }),
            contentType: "application/json",
          })
        }
      }
      await page.keyboard.press("Escape")
      await expect(detail).toHaveCount(0)
      await expect(row).toBeFocused()
      await expect(page).toHaveURL(href(sessionID))
      await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBeCloseTo(position, 0)
      expect(writes(data.state.requests)).toEqual([])
    } finally {
      await cdp.send("Browser.resetPermissions", { browserContextId: target.targetInfo.browserContextId })
      await cdp.detach()
    }
  })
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
  await expect(panel.locator('[data-subagents-group="done"] [data-subagent-session-id]')).toHaveCount(0)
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
  for (const [id, status] of [
    [childA, "completed"],
    [childB, "failed"],
    ["ses_subagents_stopped", "cancelled"],
  ])
    await expect(panel.locator(`[data-subagent-session-id="${id}"]`)).toHaveAttribute("data-subagent-status", status!)
  await expect(panel.locator('[data-subagents-group="done"] [data-subagent-session-id]')).toHaveCount(3)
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
  await expect(row).toHaveAttribute("data-subagent-status", "completed")
  await page.reload()
  await open(page)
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
    await detail.locator(".web-subagent-work-toggle").click()
    const triggers = detail.locator(".web-tool-row")
    await expect(triggers).toHaveCount(3)
    await expect(triggers).toHaveText([/Read.*package.json/, /Read.*abortable.ts/, /Read.*legacy.ts/])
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
      await page.locator(detailSelector).locator(".web-subagent-work-toggle").click()
      return page.locator(detailSelector)
    }
    const card = await show()
    await expect(card).toBeVisible()
    if (source === "live") {
      await expect(card.locator('[data-component="web-edit-files"]')).toHaveCount(0)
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
      const files = card.locator('[data-component="web-edit-files"][data-tool-part-id="call_native_patch_ui"]')
      await expect(files.locator("[data-edit-file]")).toHaveCount(2)
      for (const [file, lines] of [
        ["src/index.ts", ["nativeBefore", "nativeAfter"]],
        ["RESULT.md", ["Native patch contract verified"]],
      ] as const) {
        const item = files.locator(`[data-edit-file="${file}"]`)
        const trigger = item.locator(".web-tool-row")
        const diff = item.locator(".web-edit-diff-scroll")
        await expect(trigger).toHaveAttribute("aria-expanded", "false")
        await expect(diff).toHaveCount(0)
        await trigger.click()
        await expect(diff).toBeVisible()
        for (const line of lines)
          await expect(diff.locator("[data-line]").filter({ hasText: line }).first()).toBeVisible()
        await trigger.click()
        await expect(diff).toHaveCount(0)
        await trigger.click()
        for (const line of lines)
          await expect(diff.locator("[data-line]").filter({ hasText: line }).first()).toBeVisible()
        await trigger.click()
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

test("child result card opens only the selected file from a multi-file patch", async ({ page }) => {
  await setup(page, { patch: "snapshot" })
  const panel = await open(page)
  await panel.locator(`[data-subagent-session-id="${childA}"]`).click()
  const changes = page.locator(detailSelector).locator('[data-component="subagent-changes"]')
  await changes.getByRole("button", { name: /src\/index.ts/ }).click()
  const diff = changes.locator(".web-subagent-change-diff")
  await expect(diff.locator("[data-line]").filter({ hasText: "nativeAfter" })).toBeVisible()
  await expect(diff).not.toContainText("Native patch contract verified")
  await changes.getByRole("button", { name: /RESULT.md/ }).click()
  await expect(diff.locator("[data-line]").filter({ hasText: "Native patch contract verified" })).toBeVisible()
  await expect(diff).not.toContainText("nativeAfter")
})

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
  await detail.locator(".web-subagent-work-toggle").click()
  await detail.locator(".web-tool-row").click()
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
      await (crossServer
        ? selectPeerSession(page)
        : page.locator(`.web-session-sidebar a[data-action="history-session-select"][href="${target}"]`).click())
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
      await (crossServer
        ? selectPeerSession(page)
        : page.locator(`.web-session-sidebar a[data-action="history-session-select"][href="${target}"]`).click())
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
  await page.setViewportSize({ width: 390, height: 820 })
  await page.emulateMedia({ colorScheme: "dark" })
  await page.reload()
  const panel = await open(page)
  const row = panel.locator(`[data-subagent-session-id="${childA}"]`)
  await expect(row).toBeVisible()
  await expect(row.locator(".web-subagents-state")).toHaveText("Running")
  await expect(row.locator(".web-subagents-avatar")).toBeVisible()
  const heading = await row.locator("strong").boundingBox()
  expect(heading).not.toBeNull()
  expect(heading!.x).toBeGreaterThanOrEqual(0)
  expect(heading!.x + heading!.width).toBeLessThanOrEqual(390)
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
  await expect(detail.locator(".web-subagent-heading strong")).toHaveAttribute(
    "title",
    "Updated while the transcript is open",
  )
  await detail.locator('[data-action="subagent-back"]').click()
  await expect(detail).toHaveCount(0)
  await expect(row).toBeFocused()

  data.state.members[0] = {
    ...data.state.members[0]!,
    description: "Updated after returning to the task list",
    timeUpdated: 1700000003000,
  }
  await expect(row).toHaveAttribute("title", /Updated after returning to the task list/)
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
  await expect(detail.locator(".web-subagent-status")).toHaveText("Completed")
  await expect(detail.locator("[data-subagent-result]")).toHaveCount(0)
  await page.keyboard.press("Escape")
  await expect(detail).toHaveCount(0)
  await expect(panel.locator(`[data-subagent-session-id="${childA}"]`)).toBeFocused()
  await expect(page).toHaveURL(href(sessionID))
  expect(writes(data.state.requests)).toEqual([])
})

test("subagent groups coexist, completed rows expand ten at a time, and close preserves the parent", async ({
  page,
}) => {
  const data = await setup(page)
  data.state.members = [
    member(childA),
    ...Array.from({ length: 17 }, (_, i) =>
      member(`ses_completed_${i}`, {
        state: "settled",
        name: `Completed review ${i + 1}`,
        timeUpdated: 1700000001000 + i,
        outcome: { status: "completed", reason: "result" },
      }),
    ),
  ]
  await page.reload()
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Parent draft is preserved")
  const panel = await open(page)
  await expect(panel.locator('[data-subagents-group="active"] .web-subagents-row')).toHaveCount(1)
  await expect(panel.locator('[data-subagents-group="done"] .web-subagents-row')).toHaveCount(10)
  await expect(panel.locator('[data-action="subagents-more"]')).toHaveText("Show 7 more")
  await panel.locator('[data-action="subagents-more"]').click()
  await expect(panel.locator('[data-subagents-group="done"] .web-subagents-row')).toHaveCount(17)
  await expect(panel.locator('[data-action="subagents-more"]')).toHaveCount(0)
  const bounds = await panel.boundingBox()
  const main = await page.locator('[data-component="session-timeline"]').boundingBox()
  expect(main!.x + main!.width).toBeLessThanOrEqual(bounds!.x + 1)
  await page.setViewportSize({ width: 1920, height: 1080 })
  // The content sits inside the workbench's one-pixel divider.
  await expect
    .poll(async () =>
      Math.abs(
        (await panel.boundingBox())!.width -
          (await page.locator('[data-component="session-workbench"]').boundingBox())!.width,
      ),
    )
    .toBeLessThanOrEqual(1)
  expect((await page.locator('[data-component="session-timeline"]').boundingBox())!.width).toBeGreaterThanOrEqual(600)
  const timeline = (await page.locator('[data-component="session-timeline"]').boundingBox())!
  const message = (await page.locator("[data-timeline-row][data-message-id]").first().boundingBox())!
  const composer = (await page.locator('[data-component="session-composer"]').boundingBox())!
  expect(Math.abs(message.x + message.width / 2 - timeline.x - timeline.width / 2)).toBeLessThanOrEqual(1)
  expect(Math.abs(message.x + message.width / 2 - composer.x - composer.width / 2)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: ".tmp/web-luna-acceptance/subagents-group-regression.png" })
  await panel.locator(`[data-subagent-session-id="${childA}"]`).click()
  await expect(page.locator(detailSelector)).toContainText(`Durable child answer 0 for ${childA}`)
  await page.screenshot({ path: ".tmp/web-luna-acceptance/subagents-detail-regression.png" })
  await page.locator('[data-action="subagents-close"]').click()
  await expect(panel).toHaveCount(0)
  await expect(editor).toHaveText("Parent draft is preserved")
  await expect(page).toHaveURL(href(sessionID))
  await expect(page.locator('.web-workbench-header [role="tab"][data-value="review"]')).toBeVisible()
  expect(writes(data.state.requests)).toEqual([])
})

test("named Team agents and background processes appear in the session card and open real details", async ({
  page,
}) => {
  const data = await setup(page, { empty: true })
  data.state.teams = [
    {
      name: "session-team",
      createdAt: 1700000000000,
      leadSessionID: sessionID,
      leadAgentId: "lead",
      members: [
        {
          agentId: "lead",
          name: "lead",
          agentType: "general",
          sessionID,
          cwd: session().directory,
          joinedAt: 1700000000000,
          status: "active",
        },
        {
          agentId: "named-review",
          name: "named-review",
          agentType: "general",
          model: "codemao/gpt-5.6-luna",
          sessionID: childA,
          cwd: session().directory,
          joinedAt: 1700000000000,
          status: "idle",
        },
      ],
    },
    {
      name: "unrelated-team",
      createdAt: 1700000000000,
      leadSessionID: otherHost,
      leadAgentId: "other-lead",
      members: [
        {
          agentId: "unrelated",
          name: "unrelated",
          agentType: "general",
          sessionID: childB,
          cwd: session().directory,
          joinedAt: 1700000000000,
          status: "active",
        },
      ],
    },
  ]
  data.state.shells = [
    {
      id: "shell_fixture",
      sessionID,
      command: "bun run fixture-server",
      description: "Fixture server",
      kind: "bash",
      status: "running",
      startTime: 1700000000000,
    },
  ]
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Keep this parent draft")
  await page.locator('[data-action="subagents-menu"]').click()
  const card = page.locator('[data-component="web-session-card"]')
  await expect(card).toBeVisible()
  await expect(card).toContainText("Background processes")
  await expect(card.getByRole("link", { name: "Local preview", exact: true })).toHaveAttribute(
    "href",
    "http://127.0.0.1:4780/",
  )
  await card.locator('[data-shell-id="shell_fixture"]').click()
  await expect(card.locator("pre")).toHaveText("Listening on 127.0.0.1:4780")
  await card.getByRole("button", { name: "Stop Fixture server", exact: true }).click()
  await expect(card.locator('[data-shell-id="shell_fixture"]')).toContainText("Stopped")
  await card.locator('[data-action="subagents-toggle"]').click()
  const row = page.locator(`${panelSelector} [data-subagent-session-id="${childA}"]`)
  await expect(row).toHaveAttribute("data-subagent-status", "completed")
  await expect(row).toContainText("named-review")
  await expect(page.locator(panelSelector)).not.toContainText("unrelated")
  await row.click()
  await expect(page.locator(detailSelector)).toContainText(`Durable child answer 0 for ${childA}`)
  await expect(page).toHaveURL(href(sessionID))
  await page.locator('[data-action="subagents-close"]').click()
  await expect(editor).toHaveText("Keep this parent draft")
  expect(writes(data.state.requests).map((item) => item.path)).toEqual([
    `/api/session/${sessionID}/shell/shell_fixture/stop`,
  ])
})

test("Team provider failure remains distinct from an explicit stop and exposes its real reason", async ({ page }) => {
  const data = await setup(page, { empty: true })
  data.state.teams = [
    {
      name: "session-team",
      createdAt: 1700000000000,
      leadSessionID: sessionID,
      leadAgentId: "lead",
      members: [childA, childB].map((id) => ({
        agentId: id,
        name: id === childA ? "failed-review" : "stopped-review",
        agentType: "general",
        sessionID: id,
        cwd: session().directory,
        joinedAt: 1700000000000,
        status: "stopped" as const,
      })),
    },
  ]
  await page.route(
    (url) => url.pathname === `/api/session/${childA}/message`,
    (route) =>
      route.fulfill({
        json: {
          data: [
            {
              type: "assistant",
              id: "msg_failed_child",
              agent: "general",
              model: { providerID: "codemao", id: "gpt-5.6-luna" },
              time: { created: 1700000000001, completed: 1700000000002 },
              finish: "error",
              error: { type: "unknown", message: "gateway_concurrency_limit: Concurrency limit exceeded" },
              content: [],
            },
          ],
          cursor: {},
        },
      }),
  )
  const panel = await open(page)
  const failed = panel.locator(`[data-subagent-session-id="${childA}"]`)
  await expect(failed).toHaveAttribute("data-subagent-status", "failed")
  await expect(panel.locator(`[data-subagent-session-id="${childB}"]`)).toHaveAttribute(
    "data-subagent-status",
    "cancelled",
  )
  await failed.click()
  await expect(page.locator(detailSelector).locator("[data-subagent-result]")).toContainText(
    "gateway_concurrency_limit",
  )
  expect(writes(data.state.requests)).toEqual([])
})

test("session card stays fixed at the upper right with room and moves behind its entry on narrow layouts", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await setup(page, { empty: true })
  const card = page.locator(".web-session-card-fixed")
  await expect(card).toBeVisible()
  const before = await card.boundingBox()
  await page
    .locator('[data-component="session-timeline"] .scroll-view__viewport')
    .first()
    .evaluate((element) => (element.scrollTop = element.scrollHeight))
  const after = await card.boundingBox()
  expect(after?.y).toBe(before?.y)
  await page.screenshot({ path: ".tmp/web-luna-acceptance/session-card-fixed-regression.png" })
  await page.setViewportSize({ width: 800, height: 900 })
  await expect(card).toHaveCount(0)
  await expect(page.locator('[data-action="subagents-menu"]')).toBeVisible()
  await page.locator('[data-action="subagents-menu"]').click()
  await expect(page.locator('[data-component="web-session-card"]')).toBeVisible()
  await expect(page.locator('[data-action="subagents-toggle"]')).toHaveCount(0)
})

for (const width of [1920]) {
  test(`session card remains pinned through outside clicks, typing and scrolling at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 })
    await setup(page, { sources: true })
    const toggle = page.locator('[data-action="subagents-menu"]')
    const card = page.locator('[data-component="web-session-card"]')
    if (width < 1400) await toggle.click()
    await expect(card).toBeVisible()
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    const assertSeparate = async () => {
      const bounds = (await card.boundingBox())!
      const timeline = (await page.locator('[data-component="session-timeline"]').boundingBox())!
      const composer = (await page.locator('[data-component="session-composer"]').boundingBox())!
      const rail = await page.locator(".web-session-card-fixed").isVisible()
      if (rail) {
        const message = (await page
          .locator('[data-component="session-timeline"] [data-timeline-row][data-message-id]')
          .first()
          .boundingBox())!
        const input = (await page.locator('[data-component="prompt-input"]').boundingBox())!
        expect(message.x + message.width).toBeLessThanOrEqual(bounds.x)
        expect(input.x + input.width).toBeLessThanOrEqual(bounds.x)
        expect(timeline.width).toBeGreaterThanOrEqual(640)
      } else {
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(timeline.y)
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(composer.y)
        expect(bounds.height).toBeLessThanOrEqual(320)
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)
    }
    await assertSeparate()
    const before = await card.boundingBox()
    const editor = page.locator('[data-component="prompt-input"]')
    await editor.click()
    await editor.fill("Keep this draft while the details card stays open")
    await expect(card).toBeVisible()
    await editor.press("Escape")
    await expect(card).toBeVisible()
    await page
      .locator('[data-component="session-timeline"] .scroll-view__viewport')
      .first()
      .evaluate((element) => {
        element.scrollTop = element.scrollHeight
      })
    expect((await card.boundingBox())!.y).toBeCloseTo(before!.y, 0)
    await toggle.click()
    await expect(card).toHaveCount(0)
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await toggle.click()
    await expect(card).toBeVisible()
    await assertSeparate()
    await expect(editor).toHaveText("Keep this draft while the details card stays open")
    await expect(card.getByRole("button", { name: "source-1.svg", exact: true })).toBeVisible()
    const alignment = await card.evaluate((element) => {
      const header = element.querySelector("header > span")!.getBoundingClientRect()
      const rows = [...element.querySelectorAll(".web-session-card-row > svg, .web-session-card-row > img")].map(
        (icon) => icon.getBoundingClientRect().left,
      )
      return { header: header.left, rows, overflow: element.scrollWidth - element.clientWidth }
    })
    for (const left of alignment.rows) expect(Math.abs(left - alignment.header)).toBeLessThanOrEqual(1)
    expect(alignment.overflow).toBeLessThanOrEqual(1)
    await page.screenshot({ path: `.tmp/web-luna-acceptance/card-pinned-${width}.png` })
  })
}

for (const width of [1280, 390])
  test(`narrow details card overlays without reserving message height at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 })
    await setup(page, { sources: true })
    const timeline = page.locator('[data-component="session-timeline"]')
    const before = await timeline.boundingBox()
    const toggle = page.locator('[data-action="subagents-menu"]')
    await toggle.click()
    await expect(page.locator(".web-session-card-inline")).toBeVisible()
    expect(await timeline.boundingBox()).toEqual(before)
    await page.locator('[data-component="prompt-input"]').click()
    await expect(page.locator(".web-session-card-inline")).toHaveCount(0)
    expect(await timeline.boundingBox()).toEqual(before)
    await toggle.click()
    await page.keyboard.press("Escape")
    await expect(page.locator(".web-session-card-inline")).toHaveCount(0)
  })

test("medium conversation shifts left for the card without changing message height or width", async ({ page }) => {
  await page.setViewportSize({ width: 1493, height: 1000 })
  await setup(page)
  const card = page.locator(".web-session-card-fixed")
  await expect(card).toBeVisible()
  const row = page.locator('[data-component="session-timeline"] [data-timeline-row][data-message-id]').first()
  const before = (await row.boundingBox())!
  const cardBounds = (await card.boundingBox())!
  expect(before.x + before.width).toBeLessThanOrEqual(cardBounds.x)
  const input = (await page.locator('[data-component="session-composer"]').boundingBox())!
  expect(input.x + input.width).toBeLessThanOrEqual(cardBounds.x)
  await page.screenshot({ path: ".tmp/card-message-dynamic-left.png" })
  await page.locator('[data-action="subagents-menu"]').click()
  const after = (await row.boundingBox())!
  expect(after.x).toBeGreaterThan(before.x)
  expect(after.y).toBe(before.y)
  expect(after.width).toBe(before.width)
  expect(after.height).toBe(before.height)
})

test("floating card leaves the message column unchanged and hides when a detail pane needs the space", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await setup(page)
  const toggle = page.locator('[data-action="subagents-menu"]')
  const card = page.locator(".web-session-card-fixed")
  const row = page.locator('[data-component="session-timeline"] [data-timeline-row][data-message-id]').first()
  await expect(card).toBeVisible()
  const before = await row.boundingBox()
  const bounds = (await card.boundingBox())!
  expect(before!.x + before!.width).toBeLessThanOrEqual(bounds.x)
  await toggle.click()
  await expect(card).toHaveCount(0)
  expect(await row.boundingBox()).toEqual(before)
  await toggle.click()
  expect(await row.boundingBox()).toEqual(before)
  await page.screenshot({ path: ".tmp/web-luna-acceptance/floating-card-layout.png" })
  await page.locator('[data-action="subagents-toggle"]').click()
  await expect(page.locator(panelSelector)).toBeVisible()
  await expect(card).toHaveCount(0)
  await page.locator('[data-action="subagents-close"]').click()
  await expect(page.locator('[data-component="session-workbench"]')).toBeVisible()
  await page.getByRole("button", { name: "Collapse workbench" }).click()
  await expect(card).toBeVisible()
  await page.setViewportSize({ width: 1280, height: 900 })
  await expect(card).toHaveCount(0)
  await page.setViewportSize({ width: 1920, height: 1080 })
  await expect(card).toBeVisible()
})

test("compact session card hides empty sections and can still add a local preview", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1000 })
  const data = await setup(page, { empty: true })
  const card = page.locator('[data-component="web-session-card"]')
  await expect(card).toBeVisible()
  await expect.poll(() => data.state.completedLists).toBeGreaterThan(0)
  await expect(card.locator("[data-card-section]")).toHaveCount(0)
  await expect(card.locator('[data-action="session-card-review"]')).toHaveCount(0)
  expect((await card.boundingBox())!.height).toBeLessThan(60)
  await card.getByRole("button", { name: "Working directory actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Add local preview", exact: true }).click()
  const input = card.getByRole("textbox", { name: "Local preview address", exact: true })
  await input.fill("http://localhost:4781/preview")
  await input.press("Enter")
  await expect(card.locator("[data-card-section]")).toHaveCount(1)
  await expect(card.locator('a[href="http://localhost:4781/preview"]')).toBeVisible()
  const toggle = card.getByRole("button", { name: "Output", exact: true })
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await expect(card.getByRole("link", { name: "Local preview", exact: true })).toBeHidden()
  await toggle.press("Enter")
  await expect(card.getByRole("link", { name: "Local preview", exact: true })).toBeVisible()
  expect(writes(data.state.requests)).toEqual([])
})

test("compact session card disclosures stay independent across live data refreshes", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1000 })
  const data = await setup(page, { sources: true })
  const card = page.locator('[data-component="web-session-card"]')
  const sources = card.getByRole("button", { name: "Sources", exact: true })
  const subagents = card.getByRole("button", { name: "Subagents", exact: true })
  await expect(sources).toHaveAttribute("aria-expanded", "true")
  await expect(card.locator("[data-card-section]")).toHaveCount(2)
  const height = (await card.boundingBox())!.height
  await sources.click()
  await expect(card.getByRole("button", { name: "source-1.svg", exact: true })).toBeHidden()
  await expect(subagents).toHaveAttribute("aria-expanded", "true")
  expect((await card.boundingBox())!.height).toBeLessThan(height - 70)
  const completed = data.state.completedLists
  await expect.poll(() => data.state.completedLists).toBeGreaterThan(completed)
  await expect(sources).toHaveAttribute("aria-expanded", "false")
  await sources.press("Space")
  await expect(card.getByRole("button", { name: "source-1.svg", exact: true })).toBeVisible()
  await subagents.click()
  await expect(card.locator('[data-action="subagents-toggle"]')).toBeHidden()
  await expect(sources).toHaveAttribute("aria-expanded", "true")
  await subagents.press("Enter")
  await expect(card.locator('[data-action="subagents-toggle"]')).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  await page.locator('[data-component="user-message"]').click()
  await card.screenshot({ path: ".tmp/compact-card-populated.png" })
  await card.locator('[data-action="subagents-toggle"]').click()
  await expect(page.locator(panelSelector)).toBeVisible()
  expect(writes(data.state.requests)).toEqual([])
})

test("session card archive sources omit order after the first page cursor", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1000 })
  await setup(page, { sources: true })
  const requests: { cursor: string | null; order: string | null }[] = []
  await page.route(url => url.pathname === `/api/session/${sessionID}/message` && url.searchParams.get("limit") === "100", route => {
    const query = new URL(route.request().url()).searchParams
    const cursor = query.get("cursor")
    const order = query.get("order")
    requests.push({ cursor, order })
    if (cursor && order) return route.fulfill({ status: 400, json: { message: "Cursor cannot be combined with order" } })
    return route.fulfill({ json: {
      data: cursor ? [{ ...history(sessionID)[0], type: "user", files: [{ uri: "data:text/plain,archived", mime: "text/plain", name: "archived-source.txt" }] }] : [],
      cursor: cursor ? {} : { next: "archive-next" },
    } })
  })
  const card = page.locator('[data-component="web-session-card"]')
  await card.locator('[data-action="session-card-sources"]').click()
  await expect(card.getByRole("link", { name: "archived-source.txt", exact: true })).toBeVisible()
  await expect(card.getByRole("alert")).toHaveCount(0)
  expect(requests).toEqual([{ cursor: null, order: "desc" }, { cursor: "archive-next", order: null }])
  await card.getByRole("button", { name: "Sources", exact: true }).click()
  await card.getByRole("button", { name: "Sources", exact: true }).click()
  await expect(card.getByRole("link", { name: "archived-source.txt", exact: true })).toBeVisible()
  expect(requests).toHaveLength(2)
})

test("compact session card retains the Changes entry when the session has changed files", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1000 })
  await setup(page, { empty: true, changes: true })
  const card = page.locator('[data-component="web-session-card"]')
  await expect(card.locator('[data-action="session-card-review"]')).toBeVisible()
  await card.locator('[data-action="session-card-review"]').click()
  await expect(page.locator('.web-workbench-header [role="tab"][data-value="review"]')).toBeVisible()
})

test("compact session card reveals and removes process sections as their content changes", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1000 })
  const data = await setup(page, { empty: true })
  const card = page.locator('[data-component="web-session-card"]')
  await expect(card.locator("[data-card-section]")).toHaveCount(0)
  data.state.shells = [
    {
      id: "shell_fixture",
      sessionID,
      command: "bun run dev",
      description: "Fixture server",
      kind: "bash",
      status: "running",
      startTime: 1700000000000,
    },
  ]
  await expect(card.getByRole("button", { name: "Background processes", exact: true })).toBeVisible()
  await expect(card.getByRole("button", { name: "Output", exact: true })).toBeVisible()
  await card.getByRole("button", { name: "Background processes", exact: true }).click()
  await expect(card.locator('[data-shell-id="shell_fixture"]')).toBeHidden()
  await expect(card.getByRole("link", { name: "Local preview", exact: true })).toBeVisible()
  data.state.shells = []
  await expect(card.locator("[data-card-section]")).toHaveCount(0)
  expect(writes(data.state.requests)).toEqual([])
})

test("session card sources expand, preview, attach and copy the actual directory", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await setup(page, { sources: true })
  await page.locator('[data-action="subagents-menu"]').click()
  const card = page.locator('[data-component="web-session-card"]')
  await expect(card.getByRole("button", { name: "source-1.svg", exact: true })).toBeVisible()
  await expect(card.getByRole("button", { name: "source-4.svg", exact: true })).toHaveCount(0)
  await card.getByRole("button", { name: "View all", exact: true }).click()
  await card.getByRole("button", { name: "source-4.svg", exact: true }).click()
  await expect(page.getByRole("dialog").getByRole("img", { name: "source-4.svg" })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog").getByRole("img", { name: "source-4.svg", exact: true })).toHaveCount(0)
  if ((await page.locator('[data-action="subagents-menu"]').getAttribute("aria-expanded")) == "false")
    await page.locator('[data-action="subagents-menu"]').click()
  await card.getByRole("button", { name: "Working directory actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Copy working directory", exact: true }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(session().directory)
  const chooser = page.waitForEvent("filechooser")
  await card.getByRole("button", { name: "Add attachment", exact: true }).click()
  const input = await chooser
  expect(input.isMultiple()).toBe(true)
  await input.setFiles({
    name: "acceptance-source.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Test-only attachment"),
  })
  await expect(page.getByText("acceptance-source.txt", { exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "Remove attachment", exact: true })).toBeVisible()
})

test("slow fixed-card data never suspends the parent transcript or composer", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await setup(page, { empty: true })
  const gate = Promise.withResolvers<void>()
  await page.route(
    (url) => url.pathname === "/teams" || url.pathname === `/api/session/${sessionID}/shell`,
    async (route) => {
      await gate.promise
      await route.fulfill({ json: new URL(route.request().url()).pathname === "/teams" ? [] : { data: [] } })
    },
  )
  try {
    await page.reload()
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
    await expect(page.locator('[data-component="user-message"]')).toContainText(`Child prompt 0 for ${sessionID}`)
    await expect(page.locator(".web-session-card-fixed")).toBeVisible()
    gate.resolve()
    await expect(page.locator(".web-session-card-fixed")).toBeVisible()
    await page.setViewportSize({ width: 800, height: 900 })
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
    await expect(page.locator('[data-action="subagents-menu"]')).toBeVisible()
    await page.setViewportSize({ width: 1920, height: 1080 })
    await expect(page.locator(".web-session-card-fixed")).toBeVisible()
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  } finally {
    gate.resolve()
  }
})

for (const width of [1920, 390]) {
  test(`session card preview and reference layout at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 })
    const data = await setup(page, { sources: true, empty: true })
    data.state.shells = [
      {
        id: "shell_fixture",
        sessionID,
        command: "bun run dev -- --host 127.0.0.1 --port 4780",
        description: "Fixture server",
        kind: "bash",
        status: "running",
        startTime: 1700000000000,
      },
    ]
    if (width < 1400) await page.locator('[data-action="subagents-menu"]').click()
    const card = page.locator('[data-component="web-session-card"]')
    await expect(card.getByRole("link", { name: "Local preview", exact: true })).toHaveAttribute(
      "href",
      "http://127.0.0.1:4780/",
    )
    await expect(card.getByRole("button", { name: "source-1.svg", exact: true })).toBeVisible()
    await expect(card.getByRole("button", { name: "source-4.svg", exact: true })).toHaveCount(0)
    const geometry = await card.evaluate((element) => ({
      width: element.getBoundingClientRect().width,
      overflow: element.scrollWidth > element.clientWidth + 1,
    }))
    expect(geometry.width).toBeLessThanOrEqual(300)
    expect(geometry.overflow).toBe(false)
    await page.screenshot({ path: `.tmp/web-luna-acceptance/card-reference-${width}.png` })
    await card.getByRole("button", { name: "Add local preview", exact: true }).click()
    const input = card.getByRole("textbox", { name: "Local preview address", exact: true })
    await input.fill("javascript:alert(1)")
    await input.press("Enter")
    await expect(input).toHaveAttribute("aria-invalid", "true")
    await input.fill("http://localhost:4781/preview")
    await input.press("Enter")
    const link = card.locator('a[href="http://localhost:4781/preview"]')
    await expect(link).toBeVisible()
    await page
      .context()
      .route("http://localhost:4781/preview", (route) =>
        route.fulfill({ contentType: "text/html", body: "<h1>Local preview opened</h1>" }),
      )
    const popup = page.waitForEvent("popup")
    await link.click()
    const preview = await popup
    await expect(preview.getByRole("heading", { name: "Local preview opened" })).toBeVisible()
    await preview.close()
    await page.reload()
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
    if (width < 1400) await page.locator('[data-action="subagents-menu"]').click()
    await expect(card.locator('a[href="http://localhost:4781/preview"]')).toBeVisible()
    expect(writes(data.state.requests)).toEqual([])
  })
}
