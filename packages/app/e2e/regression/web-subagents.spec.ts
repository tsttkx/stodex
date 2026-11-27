import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage, TeamListResponse, BackgroundShell } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { asyncTaskTool } from "../../src/context/session-v2-tool.fixture"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"
import { previewPdf } from "../utils/preview-pdf"
import { dragColumn } from "../utils/resize"

test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } })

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

test.describe("right sidebar native scrollbars", () => {
  test("list and child transcript stay light when content is hovered and darken only on the thumb", async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const data = await setup(page, { long: true })
    data.state.members = Array.from({ length: 60 }, (_, index) => member(index === 0 ? childA : `ses_scroll_${index}`))
    await page.reload()
    const panel = await open(page)
    await expect(panel.locator(".web-subagents-row")).toHaveCount(60)
    for (const selector of [".web-subagents-list", ".web-workflow-transcript"]) {
      if (selector.includes("transcript")) {
        await panel.locator(`[data-subagent-session-id="${childA}"]`).click()
        await expect(panel.locator(selector)).toContainText("Durable child answer")
        await panel.locator(selector).evaluate((element) => {
          element.scrollTop = 0
        })
      }
      const viewport = panel.locator(selector)
      await expect
        .poll(() => viewport.evaluate((element) => element.scrollHeight - element.clientHeight))
        .toBeGreaterThan(300)
      await page.mouse.move(0, 0)
      expect(await viewport.evaluate((element) => getComputedStyle(element, "::-webkit-scrollbar").width)).toBe("12px")
      const box = (await viewport.boundingBox())!
      const clip = { x: box.x + box.width - 12, y: box.y + 5, width: 12, height: 16 }
      const normal = await page.screenshot({ clip })
      await page.mouse.move(box.x + box.width - 35, box.y + 12)
      expect((await page.screenshot({ clip })).equals(normal)).toBe(true)
      await page.mouse.move(box.x + box.width - 6, box.y + 12)
      expect((await page.screenshot({ clip })).equals(normal)).toBe(false)
      await info.attach(`${selector.slice(1)}-thumb-hover`, {
        body: await viewport.screenshot(),
        contentType: "image/png",
      })
      await page.mouse.move(box.x + box.width - 35, box.y + 12)
      expect((await page.screenshot({ clip })).equals(normal)).toBe(true)
      await page.mouse.wheel(0, 300)
      await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
      await viewport.evaluate((element) => {
        element.scrollTop = 0
      })
    }
  })
})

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

const contextOutputs = [
  { name: "glob", input: { pattern: "**/*.md", path: "docs" }, output: "docs/design.md\ndocs/README.md" },
  { name: "grep", input: { pattern: "TODO", path: "src" }, output: "src/index.ts:12: TODO verify input" },
  { name: "list", input: { path: "src" }, output: "src/index.ts\nsrc/utils.ts" },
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
    noGit?: boolean
    deliverable?: boolean
    nativeWrite?: boolean
    unlistedFolder?: boolean
    collision?: "short" | "mixed"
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
    session({
      ...(options.unlistedFolder ? { projectID: "global" } : {}),
      ...(options.changes ? { summary: { additions: 2, deletions: 1, files: 1 } } : {}),
    }),
    { ...session(), id: otherHost, title: "Other task host" },
    ...children,
  ]
  const project = {
    ...fixture.project,
    ...(options.unlistedFolder ? { id: "global" } : {}),
    ...(options.noGit ? { vcs: undefined } : {}),
    icon: { color: "purple" },
  }
  await mockStodexServer(page, {
    sessions,
    directory: session().directory,
    project,
    vcsDiff: options.changes ? nativePatch.files : [],
    ...(options.deliverable
      ? {
          fileList: () => [{ name: "exam.pdf", path: "exam.pdf", type: "file", ignored: false }],
          fileContent: () => ({
            type: "binary",
            content: previewPdf(2),
            encoding: "base64",
            mimeType: "application/pdf",
          }),
        }
      : {}),
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
    sessionStatus: {
      [sessionID]: { type: "idle" },
      [childA]: { type: options.copy ? "idle" : "busy" },
      [childB]: { type: "busy" },
    },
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
    if (options.unlistedFolder && path === "/project") return json([])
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
            name: index === 3 ? "C:\\Stodex\\Samples\\source-4.svg" : `source-${index + 1}.svg`,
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
            ...(options.deliverable
              ? [
                  { id: "prt_delivered", type: "text" as const, text: "[Exam PDF](./exam.pdf)" },
                  {
                    id: "prt_source",
                    type: "tool" as const,
                    name: "websearch",
                    provider: { executed: false },
                    time: { created: 1, completed: 2 },
                    state: { status: "completed" as const, input: {}, outputPaths: [], structured: {}, content: [] },
                  },
                  ...(options.noGit || options.changes
                    ? [
                        {
                          id: "prt_edit",
                          type: "tool" as const,
                          name: "apply_patch",
                          provider: { executed: false },
                          time: { created: 1, completed: 2 },
                          state: {
                            status: "completed" as const,
                            input: {},
                            outputPaths: [],
                            structured: nativePatch,
                            content: [],
                          },
                        },
                      ]
                    : []),
                ]
              : []),
            ...(options.nativeWrite
              ? [
                  {
                    id: "prt_write_cpp",
                    type: "tool" as const,
                    name: "write",
                    provider: { executed: false },
                    time: { created: 1, completed: 2 },
                    state: {
                      status: "completed" as const,
                      input: {},
                      outputPaths: [],
                      structured: {
                        type: "create",
                        operation: "write",
                        resource: "p02-color-sweep/color_sweep.cpp",
                        originalFile: null,
                        structuredPatch: [],
                        content: "// fixture\n".repeat(56) + "int main() { return 0; }\n",
                      },
                      content: [],
                    },
                  },
                ]
              : []),
            ...(options.copy
              ? [
                  {
                    id: "prt_parent_copy",
                    type: "text" as const,
                    text: parentCopyText,
                  },
                ]
              : []),
            ...(options.collision
              ? [
                  {
                    id: "prt_collision",
                    type: "text" as const,
                    text: [
                      ...Array.from({ length: 24 }, (_, i) => "短句 " + i),
                      ...Array.from({ length: 18 }, (_, i) =>
                        options.collision === "short"
                          ? "审核 " + i
                          : "核对正文 " + i + "：" + "这行文字延伸到右侧空白位置。".repeat(15),
                      ),
                    ].join("\n\n"),
                  },
                ]
              : []),
          ]
        return json({ data: messages.toReversed(), cursor: {} })
      }
      if (![childA, childB, nestedChild].includes(id)) return json({ data: [], cursor: {} })
      const messages = history(id, options.long && id === childA ? 90 : 1)
      if (id === childA && options.long) {
        const latest = messages.at(-1)
        if (latest?.type === "assistant")
          latest.content.push({
            id: "prt_long_report",
            type: "text",
            text: Array.from({ length: 40 }, (_, i) => `Audit finding ${i + 1}`).join("\n\n"),
          })
      }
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
            ...[
              // Exact native input shapes from the real oh-my-pi Luna subagent.
              { path: "packages/utils/package.json", offset: 1, limit: 200 },
              { path: "packages/utils/src/abortable.ts", offset: 1, limit: 200 },
              { filePath: "src/legacy.ts", path: "src/ignored.ts", offset: 1, limit: 200 },
            ].map((input, index) => ({
              type: "tool" as const,
              id: `call_native_read_${index}`,
              name: "read",
              provider: { executed: false },
              time: { created: 1700000001100 + index, completed: 1700000001200 + index },
              state: {
                status: "completed" as const,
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
            })),
            ...contextOutputs.map((item, index) => ({
              type: "tool" as const,
              id: `call_native_${item.name}`,
              name: item.name,
              provider: { executed: false },
              time: { created: 1700000001110 + index, completed: 1700000001210 + index },
              state: {
                status: "completed" as const,
                input: item.input,
                content: [{ type: "text" as const, text: item.output }],
                outputPaths: [],
                structured: {},
              },
            })),
          ]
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
  // Navigate within the same document so the delayed request is still in flight.
  await page.evaluate(
    (url) => {
      window.history.pushState(null, "", url)
      window.dispatchEvent(new PopStateEvent("popstate"))
    },
    href(sessionID, secondServer),
  )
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
    const footer = page.locator(".web-response-footer").last()
    await footer.hover()
    await footer.getByRole("button", { name: "Copy response", exact: true }).click()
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
        const actions = item.part === `prt_${childA}_0000` ? detail.locator(`[data-copy-part="${item.part}"]`) : message
        const button = actions.locator('[data-slot="text-part-copy-wrapper"] button')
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
      if (!page.isClosed()) {
        await cdp.send("Browser.resetPermissions", { browserContextId: target.targetInfo.browserContextId })
        await cdp.detach()
      }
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

test("subagent time ticks while waiting and changes to relative completion after settlement", async ({ page }) => {
  const data = await setup(page)
  const now = Date.now()
  const startedAt = now - 20 * 60 * 60_000
  const finishedAt = now - 15 * 60 * 60_000
  data.state.members = [member(childA, { timeCreated: startedAt, timeUpdated: now })]
  await page.reload()
  const panel = await open(page)
  const row = panel.locator(`[data-subagent-session-id="${childA}"]`)
  const elapsed = row.locator('time[data-subagent-timing="elapsed"]')
  await expect(elapsed).toHaveAttribute("datetime", /^PT\d+S$/)
  data.state.permissions = [
    {
      id: "per_subagent_time",
      sessionID: childA,
      action: "read",
      resources: ["src/auth.ts"],
      source: { type: "tool", messageID: `msg_${childA}_0000_b`, callID: "call_subagent_time" },
    },
  ]
  await data.transport.send({
    directory: session().directory,
    payload: { id: "evt_subagent_time_waiting", type: "permission.v2.asked", properties: data.state.permissions[0] },
  })
  await expect(row).toHaveAttribute("data-subagent-status", "waiting_permission")
  const elapsedSeconds = async () => Number((await elapsed.getAttribute("datetime"))?.match(/^PT(\d+)S$/)?.[1])
  const initial = await elapsedSeconds()
  expect(initial).toBeGreaterThanOrEqual(20 * 60 * 60)
  await expect.poll(elapsedSeconds, { timeout: 4_000 }).toBeGreaterThan(initial)
  await expect(row).toHaveAttribute("data-subagent-status", "waiting_permission")

  data.state.members = [
    member(childA, { state: "settled", timeCreated: startedAt, timeUpdated: finishedAt,
      outcome: { status: "completed", reason: "result" } }),
  ]
  await expect(row).toHaveAttribute("data-subagent-state", "settled")
  await expect(elapsed).toHaveCount(0)
  const completion = row.locator('time[data-subagent-timing="finished"]')
  await expect(completion).toHaveAttribute("datetime", new Date(finishedAt).toISOString())
  await expect(completion).toHaveText("15h ago")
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

for (const [colorScheme, width] of [
  ["light", 1440],
  ["dark", 1440],
  ["light", 390],
  ["dark", 390],
] as const)
  test(`child context tools use shared framed output in ${colorScheme} mode at ${width}px after reload`, async ({
    page,
    context,
  }) => {
    await page.emulateMedia({ colorScheme })
    await page.setViewportSize({ width, height: 1000 })
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    await setup(page, { reads: true })
    for (const reload of [false, true]) {
      if (reload) {
        await page.reload()
        // Desktop tabs persist; narrow layouts reopen through the same overlay entry point.
        if (width >= 768) {
          await expect(page.locator(panelSelector)).toBeVisible()
          await expect(page.locator('[data-component="session-panel-row"]')).toHaveAttribute(
            "data-subagents-open",
            "true",
          )
        }
      }
      const panel = await open(page)
      await panel.locator(`[data-subagent-session-id="${childA}"]`).click()
      const detail = page.locator(detailSelector)
      await detail.locator(".web-subagent-work-toggle").click()
      const triggers = detail.locator(".web-tool-row")
      await expect(triggers).toHaveCount(6)
      await expect(triggers.nth(0)).toHaveText(/Read.*package.json/)
      await expect(triggers.nth(1)).toHaveText(/Read.*abortable.ts/)
      await expect(triggers.nth(2)).toHaveText(/Read.*legacy.ts/)
      const items = [
        ...readOutputs.map((output, index) => ({
          id: `call_native_read_${index}`,
          output,
          title: ["package.json", "abortable.ts", "legacy.ts"][index],
        })),
        ...contextOutputs.map((item) => ({ id: `call_native_${item.name}`, output: item.output, title: "Plain text" })),
      ]
      for (const [index, item] of items.entries()) {
        const output = detail.locator(`[data-timeline-part-id="${item.id}"] .web-output-box`)
        await expect(output).toBeHidden()
        await triggers.nth(index).click()
        await expect(output).toBeVisible()
        await expect(output).toHaveCSS("border-top-style", "solid")
        // Chrome rounds a one-pixel border to the device-pixel grid at Windows display scales.
        const border = await output.evaluate((node) => parseFloat(getComputedStyle(node).borderTopWidth))
        expect(border).toBeGreaterThan(0)
        expect(border).toBeLessThanOrEqual(1)
        await expect(output).toHaveCSS("border-radius", "9px")
        await expect(output).toHaveCSS(
          "background-color",
          colorScheme === "light" ? "rgb(243, 244, 244)" : "rgb(36, 36, 38)",
        )
        await expect(output.locator(".web-output-title > span")).toHaveText(item.title!)
        await expect(output.locator("pre")).toHaveText(item.output)
        await expect(output.getByRole("button", { name: "Copy result", exact: true })).toHaveCount(1)
        if (index === 1)
          expect(await output.locator("pre").evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true)
        if (!reload && colorScheme === "light" && width === 1440) {
          await output.getByRole("button", { name: "Copy result", exact: true }).click()
          await expect
            .poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replaceAll("\r\n", "\n")))
            .toBe(item.output)
        }
        expect(await detail.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
        if (!reload && index === 0)
          await page.screenshot({ path: test.info().outputPath(`framed-tool-${colorScheme}-${width}.png`) })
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

test("selected child history loads while its detail module is still downloading", async ({ page }, testInfo) => {
  const data = await setup(page)
  data.state.holdDetail = true
  const release = Promise.withResolvers<void>()
  let moduleRequested = false
  let reads = 0
  await page.route(/\/assets\/dialog-web-subagent-[^/]+\.js$/, async (route) => {
    moduleRequested = true
    await release.promise
    return route.continue()
  })
  await page.route(
    (url) => url.pathname === `/api/session/${childA}/message`,
    (route) => {
      reads++
      return route.fallback()
    },
  )
  const panel = await open(page)
  const ring = panel.locator(".web-subagent-loading > span")
  try {
    await panel.locator(`button[data-subagent-session-id="${childA}"]`).click()
    await expect.poll(() => moduleRequested).toBe(true)
    await expect.poll(() => reads, { timeout: 1500 }).toBe(1)
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
    await expect(panel.locator(".web-subagent-heading strong")).toHaveText("authentication-review")
    await expect(ring).toBeVisible()
    await expect(ring).toHaveCSS("animation-name", "web-loading-ring-turn")
    const initial = (await ring.boundingBox())!
    release.resolve()
    await expect(panel.locator(detailSelector)).toBeVisible()
    await expect(ring).toBeVisible()
    const loaded = (await ring.boundingBox())!
    // A rotating square's bounding box varies; its center must stay fixed.
    const center = (box: typeof initial) => [box.x + box.width / 2, box.y + box.height / 2]
    const heading = (await panel.locator(".web-subagent-heading").boundingBox())!
    const detail = (await panel.locator(detailSelector).boundingBox())!
    expect(center(loaded)[0]).toBeCloseTo(center(initial)[0], 0)
    expect(center(loaded)[1]).toBeCloseTo(center(initial)[1], 0)
    expect(center(loaded)[0]).toBeCloseTo(center(detail)[0], 0)
    expect(center(loaded)[1]).toBeCloseTo((heading.y + heading.height + detail.y + detail.height) / 2, 0)
    await panel.screenshot({ path: testInfo.outputPath("subagent-loading.png"), animations: "allow" })
    await page.emulateMedia({ reducedMotion: "reduce" })
    await expect(ring).toHaveCSS("animation-name", "none")
  } finally {
    release.resolve()
    data.gates.detail.resolve()
  }
  await expect(page.locator(detailSelector)).toContainText(`Child prompt 0 for ${childA}`)
  await expect(ring).toHaveCount(0)
  await panel.locator('[data-action="subagent-back"]').click()
  await panel.locator(`button[data-subagent-session-id="${childA}"]`).click()
  await expect(page.locator(detailSelector)).toContainText(`Child prompt 0 for ${childA}`)
  await expect(ring).toHaveCount(0)
  expect(reads).toBe(1)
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
  await expect(older).toHaveCount(0)
  const spinner = detail.locator(".web-subagent-history-loading .web-loading-ring")
  let held = Promise.withResolvers<void>()
  let reversed = false
  await page.route(
    (url) => url.pathname === `/api/session/${childA}/message` && url.searchParams.has("cursor"),
    async (route) => {
      await held.promise
      await route.fallback()
    },
  )
  for (let index = 0; index < 5; index++) {
    held = Promise.withResolvers<void>()
    const loaded = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname === `/api/session/${childA}/message` && url.searchParams.has("cursor")
    })
    try {
      await transcript.evaluate((el) => el.scrollTo(0, 0))
      await transcript.hover()
      await page.mouse.wheel(0, -140)
      await expect(spinner).toBeVisible()
      await expect(spinner).toHaveCSS("animation-name", "web-loading-ring-turn")
      if (await transcript.evaluate((el) => el.scrollHeight > el.clientHeight + 120)) {
        await page.mouse.wheel(0, 90)
        await expect.poll(() => transcript.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
        reversed = true
        const anchor = await transcript.evaluate((el) => {
          const y = el.getBoundingClientRect().top + el.clientHeight / 2
          const row = [...el.querySelectorAll("article")].find(
            (node) => node.getBoundingClientRect().top <= y && node.getBoundingClientRect().bottom > y,
          )!
          return { id: row.dataset.messageId, top: row.getBoundingClientRect().top }
        })
        held.resolve()
        await expect(spinner).toHaveCount(0)
        const row = transcript.locator(`article[data-message-id="${anchor.id}"]`)
        await expect.poll(async () => Math.abs((await row.boundingBox())!.y - anchor.top)).toBeLessThan(2)
      }
    } finally {
      held.resolve()
    }
    const result = (await (await loaded).json()) as { cursor: { next?: string } }
    await expect(spinner).toHaveCount(0)
    if (!result.cursor.next) break
  }
  expect(reversed).toBe(true)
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
  await expect(detail.locator('[data-component="task-tool-card"]')).toHaveCount(0)
  await detail.locator('[data-action="open-activity-agent"]').click()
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
  await expect(detail.locator(".web-workflow-transcript")).toBeVisible()
  await expect(detail.locator(".web-subagent-status")).toHaveCount(0)
  const bounds = (await detail.boundingBox())!
  await page.screenshot({
    path: test.info().outputPath("running-label-removed.png"),
    clip: { ...bounds, height: Math.min(bounds.height, 180) },
  })
  data.state.members[0] = member(childA, {
    state: "settled",
    outcome: { status: "completed", reason: "Review finished while open", durationMs: 1500 },
  })
  await expect(detail.locator(".web-subagent-status")).toHaveCount(0)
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
  await expect(editor).toBeEditable()
  await editor.fill("Parent draft is preserved")
  const panel = await open(page)
  await expect(panel.locator('[data-subagents-group="active"] .web-subagents-row')).toHaveCount(1)
  await expect(panel.locator('[data-subagents-group="done"] .web-subagents-row')).toHaveCount(10)
  const visibleRows = panel.locator('[data-subagents-group="done"] .web-subagents-row')
  const glyphs = () =>
    visibleRows.evaluateAll((rows) =>
      rows.map((row) => [
        row.getAttribute("data-subagent-session-id"),
        row.querySelector("svg")?.getAttribute("data-glyph"),
      ]),
    )
  const firstTen = await glyphs()
  await expect(panel.locator('[data-subagents-group="active"] .web-subagents-avatar')).toHaveCSS(
    "animation-name",
    "none",
  )
  await expect(visibleRows.first().locator(".web-subagents-avatar")).toHaveCSS("animation-name", "none")
  const firstRow = (await visibleRows.first().boundingBox())!
  const secondRow = (await visibleRows.nth(1).boundingBox())!
  expect(secondRow.y - firstRow.y).toBe(44)
  await expect(visibleRows.first().locator(".web-subagents-avatar")).toHaveCSS("width", "22px")
  await expect(panel.locator('[data-action="subagents-more"]')).toHaveText("Show 7 more")
  await panel.locator('[data-action="subagents-more"]').click()
  await expect(panel.locator('[data-subagents-group="done"] .web-subagents-row')).toHaveCount(17)
  const toggle = panel.locator('[data-action="subagents-more"]')
  await expect(toggle).toHaveText("Show less")
  expect(new Set((await glyphs()).map(([, glyph]) => glyph)).size).toBeLessThan(17)
  await toggle.click()
  await expect(panel.locator('[data-subagents-group="done"] .web-subagents-row')).toHaveCount(10)
  await expect(toggle).toHaveText("Show 7 more")
  expect(await glyphs()).toEqual(firstTen)
  await toggle.click()
  await expect(panel.locator('[data-subagents-group="done"] .web-subagents-row')).toHaveCount(17)
  expect((await glyphs()).slice(0, 10)).toEqual(firstTen)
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
  await expect(page.locator(".web-workbench-header")).toBeHidden()
  await expect(page.locator('[data-action="open-workbench-tabs"]')).toHaveCount(0)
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
  await expect(card.locator('[data-shell-id="shell_fixture"]')).toHaveCount(0)
  await expect(card.locator('[data-card-section="processes"]')).toHaveCount(0)
  await expect(card.locator("pre")).toHaveCount(0)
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

test("session popup only shows running shells while the task page retains terminal history", async ({ page }) => {
  const data = await setup(page, { empty: true })
  data.state.shells = (["running", "completed", "failed", "killed"] as const).map((status) => ({
    id: `shell_${status}`,
    sessionID,
    command: `fixture-${status}`,
    description: `Fixture ${status}`,
    kind: "bash",
    status,
    startTime: 1700000000000,
  }))
  await page.locator('[data-action="subagents-menu"]').click()
  const card = page.locator('[data-component="web-session-card"]')
  await expect(card.locator("[data-shell-id]")).toHaveCount(1)
  await expect(card.locator('[data-shell-id="shell_running"]')).toBeVisible()
  await page.locator('[data-action="subagents-menu"]').click()
  await page.getByRole("button", { name: "Background tasks", exact: true }).click()
  await page.getByRole("button", { name: "This conversation", exact: true }).click()
  const rows = page.locator(".activity-task-row")
  for (const status of ["running", "completed", "failed", "killed"]) {
    await expect(rows.filter({ hasText: `Fixture ${status}` })).toBeVisible()
  }
  expect(writes(data.state.requests)).toEqual([])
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

for (const width of [390, 1280, 1920]) {
  test(`details card opens on demand without moving messages at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 })
    await setup(page, { sources: true })
    const timeline = page.locator('[data-component="session-timeline"]')
    const before = await timeline.boundingBox()
    const toggle = page.locator('[data-action="subagents-menu"]')
    const card = page.locator(".web-session-card-popup")
    await expect(card).toHaveCount(0)
    await toggle.click()
    await expect(card).toBeVisible()
    await expect(card.getByRole("button", { name: "source-1.svg", exact: true })).toBeVisible()
    expect(await timeline.boundingBox()).toEqual(before)
    await page.keyboard.press("Escape")
    await expect(card).toHaveCount(0)
    await expect(toggle).toBeFocused()
    await toggle.click()
    await page.locator('[data-component="prompt-input"]').click()
    await expect(card).toBeVisible()
    await toggle.click()
    await expect(card).toHaveCount(0)
    expect(await timeline.boundingBox()).toEqual(before)
  })
}

test("details uses empty message space and yields to text on scroll or resize; manual opening can overlap", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1200, height: 900 })
  await setup(page, { collision: "mixed", sources: true })
  const transcript = page.locator('[data-component="session-timeline"]')
  const toggle = page.locator('[data-action="subagents-menu"]')
  const popup = page.locator(".web-session-card-popup")
  const place = async (prefix: string) => {
    const line = transcript
      .locator("p")
      .filter({ hasText: new RegExp("^" + prefix) })
      .first()
    const target = await line.evaluate((p) => {
      const pane = p.closest(".scroll-view__viewport")!.getBoundingClientRect()
      return { x: pane.left + 25, y: pane.top + 80, delta: p.getBoundingClientRect().top - pane.top - 50 }
    })
    await page.mouse.move(target.x, target.y)
    await page.mouse.wheel(0, target.delta)
    await expect
      .poll(() =>
        line.evaluate((p) =>
          Math.abs(
            p.getBoundingClientRect().top - p.closest(".scroll-view__viewport")!.getBoundingClientRect().top - 50,
          ),
        ),
      )
      .toBeLessThan(3)
  }
  await place("短句 4$")
  await toggle.click()
  await expect(popup).toBeVisible()
  await place("短句 6$")
  await expect(popup).toBeVisible()
  await place("核对正文 4：")
  await expect(popup).toHaveCount(0)
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await toggle.click()
  await expect(popup.getByRole("button", { name: "source-1.svg", exact: true })).toBeVisible()
  await page.locator('[data-component="prompt-input"]').click()
  await expect(popup).toBeVisible()
  await page.setViewportSize({ width: 2320, height: 900 })
  await place("核对正文 4：")
  await expect(popup).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath("details-in-reading-margin.png") })
  await page.setViewportSize({ width: 1160, height: 900 })
  await expect(popup).toHaveCount(0)
})

test("compact session card hides empty sections and can still add a local preview", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1000 })
  const data = await setup(page, { empty: true })
  if ((await page.locator('[data-action="subagents-menu"]').getAttribute("aria-expanded")) !== "true")
    await page.locator('[data-action="subagents-menu"]').click()
  const card = page.locator('[data-component="web-session-card"]')
  await expect(card).toBeVisible()
  await expect.poll(() => data.state.completedLists).toBeGreaterThan(0)
  await expect(card.locator("[data-card-section]")).toHaveCount(0)
  await expect(card.locator('[data-action="session-card-review"]')).toHaveText("Changes")
  await card.locator(".web-session-card-project").click()
  await expect(card.locator('[data-action="session-card-review"]')).toBeHidden()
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
  if ((await page.locator('[data-action="subagents-menu"]').getAttribute("aria-expanded")) !== "true")
    await page.locator('[data-action="subagents-menu"]').click()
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
  await card.screenshot({ path: ".tmp/compact-card-populated.png" })
  await card.locator('[data-action="subagents-toggle"]').click()
  await expect(page.locator(panelSelector)).toBeVisible()
  expect(writes(data.state.requests)).toEqual([])
})

test("session card archive sources omit order after the first page cursor", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1000 })
  await setup(page, { sources: true, collision: "short" })
  const requests: { cursor: string | null; order: string | null }[] = []
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/message` && url.searchParams.get("limit") === "100",
    (route) => {
      const query = new URL(route.request().url()).searchParams
      const cursor = query.get("cursor")
      const order = query.get("order")
      requests.push({ cursor, order })
      if (cursor && order)
        return route.fulfill({ status: 400, json: { message: "Cursor cannot be combined with order" } })
      return route.fulfill({
        json: {
          data: cursor
            ? [
                {
                  ...history(sessionID)[0],
                  type: "user",
                  files: [{ uri: "data:text/plain,archived", mime: "text/plain", name: "archived-source.txt" }],
                },
              ]
            : [],
          cursor: cursor ? {} : { next: "archive-next" },
        },
      })
    },
  )
  if ((await page.locator('[data-action="subagents-menu"]').getAttribute("aria-expanded")) !== "true")
    await page.locator('[data-action="subagents-menu"]').click()
  const card = page.locator('[data-component="web-session-card"]')
  await card.locator('[data-action="session-card-sources"]').click()
  await expect(
    page
      .locator('[data-component="web-session-sources"]')
      .getByRole("link", { name: "archived-source.txt", exact: true }),
  ).toBeVisible()
  await expect(card.getByRole("alert")).toHaveCount(0)
  expect(requests).toEqual([
    { cursor: null, order: "desc" },
    { cursor: "archive-next", order: null },
  ])
  // Explicitly open Changes, then switch between the two existing tabs.
  // Reopen against the settled column: opening Sources can auto-close a card covering text.
  const details = page.locator('[data-action="subagents-menu"]')
  if ((await details.getAttribute("aria-expanded")) === "true") await details.click()
  await details.click()
  await card.locator('[data-action="session-card-review"]').click()
  await expect(page.getByRole("tab", { name: /Changes/ })).toHaveAttribute("aria-selected", "true")
  await page.getByRole("tab", { name: /Sources/ }).click()
  await expect(
    page
      .locator('[data-component="web-session-sources"]')
      .getByRole("link", { name: "archived-source.txt", exact: true }),
  ).toBeVisible()
  await page.getByRole("tab", { name: /Sources/ }).press("ArrowLeft")
  await expect(page.getByRole("tab", { name: /Changes/ })).toHaveAttribute("aria-selected", "true")
  await page.getByRole("tab", { name: /Changes/ }).press("ArrowRight")
  await expect(page.getByRole("tab", { name: /Sources/ })).toHaveAttribute("aria-selected", "true")
  expect(requests).toHaveLength(2)
})

for (const noGit of [false, true]) {
  test(`project card keeps changes anchored and restores open tabs (${noGit ? "folder" : "git"})`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1560, height: 900 })
    await setup(page, { sources: true, changes: !noGit, noGit, deliverable: true, collision: "short" })
    const details = page.locator('[data-action="subagents-menu"]')
    await details.click()
    const popup = page.locator(".web-session-card-popup")
    const project = popup.locator(".web-session-card-project")
    const review = popup.locator('[data-action="session-card-review"]')
    const output = popup.getByRole("button", { name: "Output", exact: true })
    const pdf = popup.getByRole("button", { name: "exam.pdf", exact: true })
    await expect(review).toContainText("+2-1")
    await expect(pdf).toBeVisible()
    await project.press("Enter")
    await expect(review).toBeHidden()
    await expect(pdf).toBeVisible()
    await expect(page.locator(".web-workbench-header")).toHaveCount(0)
    await output.click()
    await expect(pdf).toBeHidden()
    await project.press("Space")
    await expect(review).toBeVisible()
    await expect(pdf).toBeHidden()
    await review.click()
    const file = page.locator(".web-review-file").filter({ hasText: "RESULT.md" })
    await expect(file).toBeVisible()
    await file.click()
    await expect(page.locator(".web-review-files")).toContainText("Native patch contract verified")
    await expect(page.getByRole("button", { name: "Change scope", exact: true })).toHaveText(
      noGit ? "This session" : "Uncommitted",
    )
    const column = page.locator('[data-component="session-conversation"]')
    // A right-aligned prompt occupies the same pixels as the popup when the pane first opens.
    // Drag beside short assistant lines to check anchoring specifically in free space.
    await column.getByText("短句 5", { exact: true }).hover()
    await page.mouse.wheel(0, -80)
    await column.getByText("短句 5", { exact: true }).evaluate((p) => {
      const pane = p.closest(".scroll-view__viewport")!
      pane.scrollTop += p.getBoundingClientRect().top - pane.getBoundingClientRect().top - 48
    })
    if ((await details.getAttribute("aria-expanded")) !== "true") await details.click()
    const gap = async () => {
      const c = (await column.boundingBox())!,
        p = (await popup.boundingBox())!
      return Math.round(c.x + c.width - p.x - p.width)
    }
    await expect.poll(gap).toBe(8)
    const handle = page.getByRole("separator", { name: "Review and files", exact: true })
    for (const delta of [80, -120]) {
      const before = (await popup.boundingBox())!.x
      await dragColumn(page, handle, delta)
      await expect.poll(async () => Math.round((await popup.boundingBox())!.x - before)).toBe(delta)
      await expect.poll(gap).toBe(8)
    }
    if ((await output.getAttribute("aria-expanded")) === "false") await output.click()
    await page.screenshot({ path: testInfo.outputPath("session-details-and-changes.png") })
    await page.locator('[data-component="prompt-input"]').click()
    await expect(popup).toBeVisible()
    await page.getByRole("button", { name: "Collapse workbench", exact: true }).click()
    await expect(popup).toBeVisible()
    await details.click()
    const tabs = page.getByRole("button", { name: "Open tabs", exact: true })
    await expect(tabs).toHaveText("1")
    await tabs.hover()
    await expect(page.getByRole("region", { name: "Open tabs", exact: true })).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath("open-tabs-menu.png") })
    await page
      .getByRole("region", { name: "Open tabs", exact: true })
      .getByRole("button", { name: "Changes", exact: true })
      .click()
    await expect(file).toBeVisible()
    await details.click()
    if ((await output.getAttribute("aria-expanded")) === "false") await output.click()
    await pdf.click()
    await expect(page.getByRole("tab", { name: /exam.pdf/ })).toBeVisible()
    await expect(page.locator('[data-component="web-pdf-preview"]')).toContainText("1 / 2")
  })
}

test("output-only card opens a PDF without an empty project section or motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await setup(page, { deliverable: true })
  await page.locator('[data-action="subagents-menu"]').click()
  const popup = page.locator(".web-session-card-popup")
  await expect(popup.getByRole("button", { name: "exam.pdf", exact: true })).toBeVisible()
  await expect(popup.locator(".web-session-card-project")).toHaveCount(0)
  await expect(popup).toHaveCSS("animation-name", "none")
  await popup.getByRole("button", { name: "exam.pdf", exact: true }).click()
  await expect(page.locator('[data-component="web-pdf-preview"]')).toContainText("1 / 2")
})

test("non-Git review shows a native 57-line file creation for the last turn", async ({ page }, testInfo) => {
  await setup(page, { noGit: true, empty: true, nativeWrite: true, unlistedFolder: true })
  await page.locator('[data-action="subagents-menu"]').click()
  await page.locator('[data-action="session-card-review"]').click()
  const scope = page.getByRole("button", { name: "Change scope", exact: true })
  await scope.click()
  await expect(page.getByRole("menuitem", { name: "Uncommitted", exact: true })).toHaveCount(0)
  await page.getByRole("menuitem", { name: "Last turn", exact: true }).click()
  await expect(scope).toContainText("Last turn")
  const file = page.locator(".web-review-file").filter({ hasText: "color_sweep.cpp" })
  await expect(file).toContainText("+57")
  await expect(file).toContainText("-0")
  await page.locator('[data-action="subagents-menu"]').click()
  await page.locator(".web-review-panel").screenshot({ path: testInfo.outputPath("ordinary-folder-last-turn.png") })
  await file.click()
  await expect(page.locator(".web-review-files")).toContainText("int main() { return 0; }")
})

test("non-Git review finds an edit older than the loaded conversation without replaying history into the chat", async ({
  page,
}) => {
  await setup(page, { noGit: true, empty: true })
  const archiveRequests: string[] = []
  const pageRequests: string[] = []
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/message`,
    async (route) => {
      const url = new URL(route.request().url())
      const cursor = url.searchParams.get("cursor")
      const archive = url.searchParams.get("limit") === "100"
      pageRequests.push(url.search)
      if (archive) archiveRequests.push(cursor ?? "latest")
      // The timeline can prefill another 200 messages; keep the edit beyond that page.
      const items = history(sessionID, 230)
      const first = items[1]
      if (first?.type === "assistant")
        first.content = [
          {
            type: "tool",
            id: "older-edit",
            name: "apply_patch",
            provider: { executed: false },
            time: { created: 1, completed: 2 },
            state: { status: "completed", input: {}, outputPaths: [], structured: nativePatch, content: [] },
          },
        ]
      const end = cursor ? Number(cursor) : items.length
      const start = Math.max(end - Number(url.searchParams.get("limit") ?? "20"), 0)
      await route.fulfill({
        json: { data: items.slice(start, end).reverse(), cursor: start ? { next: String(start) } : {} },
      })
    },
  )
  await page.reload()
  await page.locator('[data-action="subagents-menu"]').click()
  const chat = page.locator('[data-component="session-conversation"]')
  const oldestPrompt = chat.getByText(`Child prompt 0 for ${sessionID}`, { exact: true })
  await expect(oldestPrompt).toHaveCount(0)
  expect(archiveRequests).toEqual([])
  await page.locator('[data-action="session-card-review"]').click()
  const edited = page.locator(".web-review-file").filter({ hasText: "RESULT.md" })
  await expect(edited).toBeVisible()
  await edited.click()
  await expect(page.locator(".web-review-files")).toContainText("Native patch contract verified")
  expect(archiveRequests, pageRequests.join("\n")).toEqual(["latest", "360", "260", "160", "60"])
  await expect(oldestPrompt).toHaveCount(0)
})

test("compact session card reveals and removes process sections as their content changes", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1000 })
  const data = await setup(page, { empty: true })
  if ((await page.locator('[data-action="subagents-menu"]').getAttribute("aria-expanded")) !== "true")
    await page.locator('[data-action="subagents-menu"]').click()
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

test("session card sources open in a dedicated tab, preview, attach and copy the actual directory", async ({
  page,
  context,
}, testInfo) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await setup(page, { sources: true, deliverable: true, changes: true })
  await page.locator('[data-action="subagents-menu"]').click()
  if ((await page.locator('[data-action="subagents-menu"]').getAttribute("aria-expanded")) !== "true")
    await page.locator('[data-action="subagents-menu"]').click()
  const card = page.locator('[data-component="web-session-card"]')
  await expect(card.getByRole("button", { name: "source-1.svg", exact: true })).toBeVisible()
  await expect(card.getByRole("button", { name: "source-4.svg", exact: true })).toHaveCount(0)
  await card.getByRole("button", { name: "View all", exact: true }).click()
  const list = page.locator('[data-component="web-session-sources"]')
  await expect(page.getByRole("tab", { name: /Sources/ })).toHaveAttribute("aria-selected", "true")
  await expect(list.getByText("Attached to conversation", { exact: true })).toHaveCount(4)
  await expect(list.locator(".web-source-tool")).toContainText(/web search/i)
  await expect(list.getByText("C:\\Stodex\\Samples\\source-4.svg", { exact: true })).toBeVisible()
  await expect(list.locator(".web-source-path")).toHaveCount(1)
  await list.screenshot({ path: testInfo.outputPath("session-sources.png") })
  await list.getByRole("button", { name: "source-4.svg", exact: true }).click()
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
  await expect(page.getByRole("button", { name: /^Remove attachment:/ })).toBeVisible()
})

test("mobile View all opens the conversation sources inside the workbench", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setup(page, { sources: true })
  await page.locator('[data-action="subagents-menu"]').click()
  await page.locator('[data-action="session-card-sources"]').click()
  const sources = page.locator('[data-component="web-session-sources"]')
  await expect(page.locator(".web-session-card-popup")).toHaveCount(0)
  await sources.getByRole("button", { name: "source-4.svg", exact: true }).click()
  await expect(page.getByRole("dialog").getByRole("img", { name: "source-4.svg" })).toBeVisible()
  expect(page.context().pages()).toHaveLength(1)
})

test("Chinese sources show local image thumbnails and preserve the original Windows paths", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1710, height: 965 })
  await page.addInitScript(() => localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" })))
  const fixtureState = await setup(page)
  fixtureState.state.members = ["a", "b", "c", "d"].map((suffix) =>
    member("ses_source_" + suffix, {
      state: "settled",
      outcome: { status: "completed", reason: "result", resultMessageID: "msg_result_" + suffix },
    }),
  )
  const names = [
    "codex-clipboard-ddaac4ad-ba7d-45a2-8105-5ff203d015ae.png",
    "codex-clipboard-9e7bb4bc-b621-4165-816c-25c85e3c181d.png",
    "codex-clipboard-0150d504-af12-41af-a5a8-8b8cbb6a3ceb.png",
    "codex-clipboard-7916dbc0-c660-4f81-8f46-ad43f7d7a53c.png",
    "codex-clipboard-ac8ed35d-9fd9-4fd3-b0f5-b9f4c67e3110.png",
    "codex-clipboard-edeab8c9-61a1-4158-bec5-969df0b19dd5.png",
    "codex-clipboard-acd7d22c-72f1-4387-b372-b6b32503320d.png",
    "codex-clipboard-3fcdf64c-dd4d-436b-97f6-1f57875d44d1.png",
    "codex-clipboard-9c524958-81c8-4ac2-8a55-62aff41c17e0.png",
    "一级试卷批注.png",
  ]
  const paths = names.map((name, index) => (index < 9 ? "C:/Users/PC/AppData/Local/Temp/" : "D:/project/") + name)
  const files = names.map((name, index) => ({ uri: "file:///" + encodeURI(paths[index]), name, mime: "image/png" }))
  const rows = history(sessionID)
  if (rows[0]?.type === "user") rows[0].files = files
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/message`,
    (route) => route.fulfill({ json: { data: [...rows].reverse(), cursor: {} } }),
  )
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAEgAAABICAIAAADajyQQAAAA1ElEQVR42u3awQnCMBSH8VZ6cQIdQTqBCJ4cRRyjJ8cQR/EkiBOII+gEHuNd8BLTGtLfu/US8vH4f30kqUMIVYk1qQotYMCA9VvNx/e2O2S1v+N+p2PAgOVYtZEKGDBgKSaP0/ma2xY366WO0T0w8ujNFuQhY8BMHil0Qh4ylmnGbo/X74u286mODdWxhPW8XwYAmC1WftDAgJUlj2+x1jFghmAdAwZsZEcDEWcErChjwMYtj+gLCvKQMWAmjyidkIeMAfOWylsq8gAGDBgwYMCA/afeJOA8+FovMJEAAAAASUVORK5CYII="
  await page.route(
    (url) => url.pathname === "/file/content" && names.some((name) => url.searchParams.get("path")?.endsWith(name)),
    (route) =>
      route.fulfill({
        json: { encoding: "base64", type: "binary", mimeType: "image/png", content: png },
      }),
  )
  await page.reload()
  await page.locator('[data-action="subagents-menu"]').click()
  const card = page.locator(".web-session-card-popup")
  await expect(card.locator(".web-subagents-avatar")).toHaveCount(4)
  await expect(card.locator('[data-action="subagents-toggle"]')).toContainText("4 完成")
  await card.locator(".web-session-card-project").click()
  const section = card.locator('[data-card-section="sources"]')
  await expect(section.locator(".web-source-preview-row")).toHaveCount(3)
  await expect(section.locator(".web-local-thumbnail img")).toHaveCount(3)
  const row = section.locator(".web-source-preview-row").first()
  const icon = (await row.locator(".web-local-thumbnail").boundingBox())!
  const label = (await row.locator(".web-source-name").boundingBox())!
  expect(icon.width).toBe(18)
  expect(label.x - icon.x - icon.width).toBe(7)
  expect(await row.locator(".web-source-name").evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
  await section.getByRole("button", { name: names[0], exact: true }).hover()
  await card.screenshot({ path: testInfo.outputPath("sources-card-zh.png") })
  await section.getByRole("button", { name: "查看全部", exact: true }).click()
  const panel = page.getByRole("tabpanel").filter({ has: page.locator('[data-component="web-session-sources"]') })
  await expect(panel.getByText("已附加到对话", { exact: true })).toHaveCount(names.length)
  await expect(panel.locator(".web-source-path")).toHaveText(paths.map((path) => path.replaceAll("/", "\\")))
  const list = panel.locator(".web-source-list")
  await expect(list).toHaveCSS("background-color", "rgb(255, 255, 255)")
  const last = list.getByRole("button", { name: names.at(-1), exact: true })
  await expect(list.locator(".web-source-list-row").first().locator("img")).toBeVisible()
  const header = page.locator(".web-workbench-header")
  await expect(header.getByRole("tab")).toHaveCount(1)
  await expect(header.getByRole("tab", { name: "来源" })).toHaveAttribute("aria-selected", "true")
  const handle = page.getByRole("separator", { name: "审查和文件", exact: true })
  await dragColumn(page, handle, Math.round((await panel.boundingBox())!.width - 754))
  const tab = (await header.locator('[data-slot="tabs-trigger-wrapper"][data-value="sources"]').boundingBox())!
  const plus = (await header.locator('[data-action="workbench-add"]').boundingBox())!
  expect(tab.width).toBe(238)
  expect(plus.x - tab.x - tab.width).toBeGreaterThanOrEqual(0)
  expect(plus.x - tab.x - tab.width).toBeLessThanOrEqual(12)
  const area = (await panel.boundingBox())!
  const top = (await header.boundingBox())!.y
  await page.mouse.move(0, 0)
  await page.screenshot({
    path: testInfo.outputPath("sources-workbench-zh.png"),
    clip: { x: area.x, y: top, width: area.width, height: area.height + area.y - top },
  })
  await last.scrollIntoViewIfNeeded()
  await expect
    .poll(() =>
      last
        .locator("img")
        .evaluateAll((images) => images.some((img) => img instanceof HTMLImageElement && img.naturalWidth > 0)),
    )
    .toBe(true)
  await expect(header.getByRole("tab", { name: "来源" })).toBeInViewport()
  await header.getByRole("button", { name: "收起工作台" }).click()
  const openTabs = page.locator('[data-action="open-workbench-tabs"]')
  await expect(openTabs).toHaveText("1")
  await openTabs.click()
  await expect(panel).toBeVisible()
  await expect(header.getByRole("tab")).toHaveCount(1)
})

test("workbench count previews on hover, opens directly and never stacks header overlays", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 960 })
  await setup(page, { sources: true, changes: true })
  const details = page.locator('[data-action="subagents-menu"]')
  const card = page.locator(".web-session-card-popup")
  const count = page.locator('[data-action="open-workbench-tabs"]')
  const preview = page.getByRole("region", { name: "Open tabs", exact: true })
  const workbench = page.locator(".web-workbench-header")
  const collapse = page.getByRole("button", { name: "Collapse workbench", exact: true })
  await details.click()
  await card.locator('[data-action="session-card-review"]').click()
  await expect(workbench).toBeVisible()
  if ((await details.getAttribute("aria-expanded")) !== "true") await details.click()
  await expect(card).toBeVisible()
  await card.locator('[data-action="session-card-sources"]').click()
  await expect(workbench.getByRole("tab", { name: /Sources/ })).toHaveAttribute("aria-selected", "true")
  await collapse.click()
  if (!(await card.isVisible())) await details.click()
  await expect(card).toBeVisible()
  await expect(count).toHaveText("2")
  await count.hover()
  await expect(preview).toBeVisible()
  await expect(card).toBeHidden()
  await expect(workbench).toBeHidden()
  await expect(preview.getByRole("button")).toHaveText(["Changes", "Sources"])
  await page.screenshot({ path: testInfo.outputPath("hover-tabs-preview.png") })
  await count.click()
  await expect(workbench.getByRole("tab", { name: /Sources/ })).toHaveAttribute("aria-selected", "true")
  await expect(preview).toBeHidden()
  await expect(card).toBeHidden()

  await collapse.click()
  await count.hover()
  await expect(preview).toBeVisible()
  await details.click()
  await expect(card).toBeVisible()
  await expect(preview).toBeHidden()
  // A quick click must open the sidebar even before the hover delay has elapsed.
  await count.click()
  await expect(workbench).toBeVisible()
  await expect(card).toBeHidden()
  await collapse.click()
  await count.hover()
  await expect(preview).toBeVisible()
  await preview.getByRole("button", { name: "Changes", exact: true }).click()
  await expect(workbench.getByRole("tab", { name: /Changes/ })).toHaveAttribute("aria-selected", "true")

  await collapse.click()
  await count.hover()
  await expect(preview).toBeVisible()
  await page.mouse.move(600, 600)
  await expect(preview).toBeHidden()
  await count.focus()
  await expect(preview).toBeVisible()
  await count.press("Escape")
  await expect(preview).toBeHidden()
  await count.press("Enter")
  await expect(workbench).toBeVisible()
  await collapse.click()
  await count.press("Space")
  await expect(workbench).toBeVisible()
  await collapse.click()
  await details.click()
  await page.locator(".web-session-header").getByRole("button", { name: "More options", exact: true }).click()
  await expect(page.getByRole("menuitem", { name: /Rename/ })).toBeVisible()
  await expect(card).toBeHidden()
  await page.keyboard.press("Escape")
  await count.hover()
  await expect(preview).toBeVisible()
  await page.setViewportSize({ width: 767, height: 960 })
  await expect(preview).toBeHidden()
  await page.mouse.move(400, 600)
  await page.setViewportSize({ width: 1440, height: 960 })
  await expect(count).toBeVisible()
  await expect(preview).toBeHidden()
})

test("details menu is usable before shell discovery and only scans old attachments on demand", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 960 })
  await setup(page)
  const historyReads: string[] = []
  const childLists: string[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (request.method() === "GET" && url.pathname === `/session/${sessionID}/children`) childLists.push(url.search)
  })
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/message`,
    (route) => {
      const url = new URL(route.request().url())
      if (route.request().method() !== "GET") return route.fallback()
      if (url.searchParams.get("limit") === "100") historyReads.push(url.search)
      const cursor = url.searchParams.get("cursor")
      const items = history(sessionID, 198).toReversed()
      const oldest = items.at(-1)
      if (oldest?.type === "user")
        oldest.files = [{ uri: "data:text/plain,older", mime: "text/plain", name: "older.txt" }]
      const offset = Number(cursor ?? 0)
      const end = offset + Number(url.searchParams.get("limit") ?? 2)
      return route.fulfill({
        json: { data: items.slice(offset, end), cursor: end < items.length ? { next: String(end) } : {} },
      })
    },
  )
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/shell`,
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback()
      await new Promise((resolve) => setTimeout(resolve, 1000))
      return route.fulfill({ json: { data: [] } })
    },
  )
  await page.reload()
  await expect(page.locator('[data-component="user-message"]').last()).toBeVisible()
  const trigger = page.locator('[data-action="subagents-menu"]')
  const read = async () => {
    await trigger.evaluate((button) =>
      button.addEventListener("click", () => performance.mark("details-click"), { once: true, capture: true }),
    )
    await trigger.click()
    const child = page.locator('[data-action="subagents-toggle"]')
    await child.waitFor({ state: "visible" })
    const elapsed = await page.evaluate(() => performance.measure("details-ready", "details-click").duration)
    await child.click()
    await expect(page.locator(panelSelector)).toBeVisible()
    // A narrower conversation may already have dismissed the card to protect the text.
    await expect(async () => {
      if ((await trigger.getAttribute("aria-expanded")) === "true") await trigger.click()
      expect(await trigger.getAttribute("aria-expanded")).toBe("false")
    }).toPass({ timeout: 3000 })
    return Math.round(elapsed)
  }
  const cold = await read()
  const warm = await read()
  console.log("Session details click to usable (ms)", { cold, warm, archiveReads: historyReads.length })
  expect(historyReads).toEqual([])
  expect(childLists).toEqual([])
  expect(cold).toBeLessThan(800)
  expect(warm).toBeLessThan(800)
  await trigger.click()
  const card = page.locator('[data-component="web-session-card"]')
  await card.locator('[data-action="session-card-sources"]').click()
  await expect(
    page.locator('[data-component="web-session-sources"]').getByRole("link", { name: "older.txt", exact: true }),
  ).toBeVisible()
})

test("child transcript groups sent images and native image reads across provider messages", async ({ page }) => {
  await setup(page)
  const [user, reply] = history(childA)
  if (user?.type !== "user" || reply?.type !== "assistant") throw new Error("Expected a child turn")
  const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2hsAAAAASUVORK5CYII="
  const mime = "image/png"
  const files = ["first.png", "second.png"].map((name) => ({ name, mime, uri: `data:${mime};base64,${base64}` }))
  const data: SessionMessage[] = [
    { ...user, files },
    ...files.map(
      (file, index): SessionMessage => ({
        ...reply,
        id: `msg_read_${index}`,
        time: { ...reply.time, created: reply.time.created + index },
        content: [
          {
            id: "reused-call-id",
            type: "tool",
            name: "read",
            provider: { executed: false },
            time: reply.time,
            state: {
              status: "completed",
              input: { path: file.name },
              outputPaths: [],
              structured: { encoding: "base64", mime, content: base64 },
              content: [{ type: "file", ...file }],
            },
          },
        ],
      }),
    ),
    { ...reply, id: "msg_final", time: { ...reply.time, created: reply.time.created + files.length } },
  ]
  await page.route(
    (url) => url.pathname === `/api/session/${childA}/message`,
    (route) => route.fulfill({ json: { data: data.toReversed(), cursor: {} } }),
  )
  const panel = await open(page)
  await panel.locator(`[data-subagent-session-id="${childA}"]`).click()
  const detail = page.locator(detailSelector)
  const activities = detail.locator('[data-component="web-image-activity"]')
  await expect(activities).toHaveCount(2)
  await expect(activities.getByRole("img")).toHaveCount(0)
  await detail.locator(".web-subagent-work-toggle").click()
  await expect(activities).toHaveCount(2)
  for (const i of [0, 1]) {
    await activities.nth(i).getByRole("button", { name: "Viewed 2 images" }).press("Enter")
    await expect(activities.nth(i).getByRole("img")).toHaveCount(2)
    await expect(activities.nth(i).getByRole("img").nth(1)).toHaveAttribute("alt", "second.png")
  }
})

for (const width of [1600, 390]) {
  test(`child transcript uses space only for visible work at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await setup(page)
    const [prompt, reply] = history(childA)
    if (!prompt || reply?.type !== "assistant") throw new Error("Expected one child turn")
    const contents: (typeof reply.content)[] = [
      [{ id: "empty-text", type: "text", text: "  " }],
      ...["29", "33", "35"].flatMap((image): (typeof reply.content)[] => [
        [
          {
            type: "tool",
            id: `read-${image}`,
            name: "read",
            provider: { executed: false },
            state: {
              status: "completed",
              input: { path: `images/image${image}.png` },
              content: [],
              outputPaths: [],
              structured: {
                type: "text-page",
                content: `Read image ${image}`,
                mime: "text/plain",
                offset: 1,
                truncated: false,
              },
            },
            time: { created: reply.time.created, completed: reply.time.completed },
          },
        ],
        [{ type: "text", id: `spacer-${image}`, text: "\n" }],
      ]),
      [
        { type: "reasoning", id: "blank-thought", text: "  " },
        { type: "reasoning", id: "real-thought", text: "Verify the map scale." },
        { type: "text", id: "report", text: "The image matches the program." },
      ],
    ]
    const data = [
      prompt,
      ...contents.map((content, index) => ({
        ...reply,
        id: `message-${index}`,
        time: { ...reply.time, created: reply.time.created + index },
        content,
      })),
    ].toReversed()
    await page.route(
      (url) => url.pathname === `/api/session/${childA}/message`,
      (route) => route.fulfill({ json: { data, cursor: {} } }),
    )
    const panel = await open(page)
    await panel.locator(`[data-subagent-session-id="${childA}"]`).click()
    const detail = page.locator(detailSelector)
    const work = detail.locator(".web-subagent-work-toggle")
    const answer = detail.getByText("The image matches the program.", { exact: true })
    const gap = async (above: typeof work, below: typeof work) => {
      const top = (await above.boundingBox())!
      return (await below.boundingBox())!.y - top.y - top.height
    }
    await expect(answer).toBeVisible()
    const group = detail.locator(".assistant-process-header").filter({ hasText: "Inspected 3 files" })
    await expect(group).toHaveAttribute("aria-expanded", "false")
    await expect.poll(() => gap(work, group)).toBeLessThanOrEqual(16)
    await expect.poll(() => gap(group, answer)).toBeLessThanOrEqual(16)
    await detail.screenshot({ path: `.tmp/reference-child-collapsed-${width}.png` })
    await work.press("Enter")
    const reads = detail.locator(".web-tool-row")
    await expect(reads).toHaveCount(3)
    for (let i = 1; i < 3; i++) {
      await expect.poll(() => gap(reads.nth(i - 1), reads.nth(i))).toBeGreaterThanOrEqual(0)
      await expect.poll(() => gap(reads.nth(i - 1), reads.nth(i))).toBeLessThanOrEqual(8)
    }
    const thought = detail.locator(".assistant-process-step-label")
    await expect(thought).toHaveCount(1)
    await detail.screenshot({ path: `.tmp/reference-child-expanded-${width}.png` })
    await thought.press("Enter")
    await expect(detail.locator('[data-component="reasoning-part"]')).toHaveText("Verify the map scale.")
    await work.click()
    await expect(reads).toHaveCount(0)
    await expect(group).toHaveAttribute("aria-expanded", "false")
    await expect.poll(() => gap(group, answer)).toBeLessThanOrEqual(16)
    await expect(detail.getByText("The image matches the program.", { exact: true })).toBeVisible()
  })
}

test("opening a completed multi-step child reads its actual turn in bounded requests and reuses recent history", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 960 })
  await setup(page, { copy: true })
  const prompt = history(childA)[0]!
  const answer = history(childA)[1]!
  const items = [
    ...history(childA + "_older", 8),
    prompt,
    ...Array.from({ length: 11 }, (_, index) => ({
      ...answer,
      id: `msg_step_${index}`,
      time: { created: answer.time.created + index },
    })),
  ].toReversed()
  const pages: number[] = []
  const refresh = Promise.withResolvers<void>()
  await page.route(
    (url) => url.pathname === `/api/session/${childA}/message`,
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback()
      const query = new URL(route.request().url()).searchParams
      const start = Number(query.get("cursor") ?? 0)
      // The native endpoint returns this turn through its prompt, never the
      // previous turn's attachments. The HTTP suite exercises its SQL and cursors.
      const size = Number(query.get("promptLimit") ?? query.get("limit"))
      const limit = query.has("promptLimit") && start === 0 ? Math.min(size, 12) : size
      pages.push(limit)
      if (pages.length > 1) await refresh.promise
      await new Promise((resolve) => setTimeout(resolve, 80))
      return route.fulfill({
        json: {
          data: items.slice(start, start + limit),
          cursor: start + limit < items.length ? { next: String(start + limit) } : {},
        },
      })
    },
  )
  const panel = await open(page)
  const row = panel.locator(`button[data-subagent-session-id="${childA}"]`)
  const detail = page.locator(detailSelector)
  const read = async () => {
    await row.evaluate((button) =>
      button.addEventListener("click", () => performance.mark("child-click"), { once: true, capture: true }),
    )
    await row.click()
    await detail.getByText(`Child prompt 0 for ${childA}`, { exact: true }).first().waitFor({ state: "visible" })
    await detail.locator(".web-subagent-prose").first().waitFor({ state: "visible" })
    return Math.round(await page.evaluate(() => performance.measure("child-ready", "child-click").duration))
  }
  const cold = await read()
  const coldPages = pages.length
  await detail.locator('[data-action="subagent-back"]').click()
  const warm = await read()
  await expect(detail.getByRole("status")).toHaveCount(0)
  console.log("Child click to readable turn (ms)", { cold, warm, coldPages, warmPages: pages.length - coldPages })
  expect(coldPages).toBe(1)
  expect(pages).toHaveLength(coldPages)
  await detail.locator('[data-action="subagent-back"]').click()
  await page.clock.setFixedTime(new Date(Date.now() + 16_000))
  const revalidated = page.waitForResponse(
    (res) => res.request().method() === "GET" && new URL(res.url()).pathname === `/api/session/${childA}/message`,
  )
  try {
    await read()
    await expect.poll(() => pages.length).toBe(2)
    await expect(detail.getByRole("status")).toHaveCount(0)
  } finally {
    refresh.resolve()
  }
  await revalidated
})

test("slow details-card data never suspends the parent transcript or composer", async ({ page }) => {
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
    if ((await page.locator('[data-action="subagents-menu"]').getAttribute("aria-expanded")) !== "true")
      await page.locator('[data-action="subagents-menu"]').click()
    await expect(page.locator(".web-session-card-popup")).toBeVisible()
    gate.resolve()
    if ((await page.locator('[data-action="subagents-menu"]').getAttribute("aria-expanded")) !== "true")
      await page.locator('[data-action="subagents-menu"]').click()
    await expect(page.locator(".web-session-card-popup")).toBeVisible()
    await page.setViewportSize({ width: 800, height: 900 })
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
    await expect(page.locator('[data-action="subagents-menu"]')).toBeVisible()
    await page.setViewportSize({ width: 1920, height: 1080 })
    if ((await page.locator('[data-action="subagents-menu"]').getAttribute("aria-expanded")) !== "true")
      await page.locator('[data-action="subagents-menu"]').click()
    await expect(page.locator(".web-session-card-popup")).toBeVisible()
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
    await page.locator('[data-action="subagents-menu"]').click()
    if ((await page.locator('[data-action="subagents-menu"]').getAttribute("aria-expanded")) !== "true")
      await page.locator('[data-action="subagents-menu"]').click()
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
    await page.locator('[data-action="subagents-menu"]').click()
    await expect(card.locator('a[href="http://localhost:4781/preview"]')).toBeVisible()
    expect(writes(data.state.requests)).toEqual([])
  })
}
