import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { asyncTaskTool, pagedReadTool } from "../../src/context/session-v2-tool.fixture"
import { installSseTransport } from "../utils/sse-transport"
import {
  assistantMessage,
  session,
  sessionID,
  textPart,
  toolPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

test("Web MCP and skill expansion shows persisted results and keeps copy actions", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const mcp = JSON.stringify({ status: "OK", result: [{ handle: "tourist", rating: 3384 }] }, null, 2)
  const skill = "# Brainstorming\n\nRead the project context before discussing the design."
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({
      items: [
        userMessage(),
        assistantMessage([
          toolPart("prt_mcp", "codeforces_get_user_info", "completed", { handles: "tourist" }, { output: mcp }),
          toolPart("prt_skill", "skill", "completed", { name: "brainstorming" }, { output: skill }),
          textPart("prt_answer", "Read both results."),
        ]),
      ],
    }),
    sessionStatus: { [sessionID]: { type: "idle" } },
  })
  await page.addInitScript(() =>
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({ general: { newLayoutDesigns: true, showReasoningSummaries: true } }),
    ),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await page.locator(".assistant-process-header").click()
  for (const [id, output, expected] of [
    ["prt_mcp", mcp, "3384"],
    ["prt_skill", skill, "Read the project context"],
  ] as const) {
    const tool = page.locator(`[data-tool-part-id="${id}"]`)
    await tool.locator(".web-tool-row").click()
    await expect(tool.locator('[data-component="tool-output"]')).toContainText(expected)
    await tool.getByRole("button", { name: "Copy result", exact: true }).click()
    // Windows clipboard text uses CRLF even when writeText receives LF.
    await expect
      .poll(async () => (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n"))
      .toBe(output)
    await tool.locator(".web-tool-row").click()
    await expect(tool.locator(".web-tool-row")).toHaveAttribute("aria-expanded", "false")
    await expect(tool.locator(".web-tool-detail")).toHaveAttribute("inert", "")
    await expect(tool.locator('[data-component="tool-output"]')).toBeHidden()
    await tool.locator(".web-tool-row").click()
    await expect(tool.locator('[data-component="tool-output"]')).toContainText(expected)
  }
})

test("V2 read success exposes actual text-page code before refresh and keeps paging metadata after reload", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const gate = Promise.withResolvers<void>()
  const state = { complete: false, hold: false }
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  const user: SessionMessage = {
    id: "msg_structured_read_prompt",
    type: "user",
    text: "Read the terminal source",
    time: { created: 1 },
  }
  const assistant: Extract<SessionMessage, { type: "assistant" }> = {
    id: "msg_structured_read_reply",
    type: "assistant",
    agent: "general",
    model: { providerID: "codemao", id: "gpt-5.6-luna" },
    time: { created: pagedReadTool.time.created },
    content: [
      {
        ...pagedReadTool,
        time: { created: pagedReadTool.time.created },
        state: { status: "running", input: pagedReadTool.state.input, structured: {}, content: [] },
      },
    ],
  }
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: "idle" } },
  })
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/message`,
    async (route) => {
      if (state.hold) await gate.promise
      return route.fulfill({
        json: {
          data: [
            state.complete
              ? {
                  ...assistant,
                  time: { ...assistant.time, completed: pagedReadTool.time.completed },
                  content: [pagedReadTool],
                }
              : assistant,
            user,
          ],
          cursor: {},
        },
      })
    },
  )
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  try {
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    await transport.waitForConnection()
    const expand = async () => {
      const process = page.locator(".assistant-process-header").first()
      await expect(process).toBeVisible()
      if ((await process.getAttribute("aria-expanded")) !== "true") await process.click()
      const group = page.locator(".web-context-group > .web-tool-row").first()
      if ((await group.getAttribute("aria-expanded")) !== "true") await group.click()
      const row = page.locator(`.web-context-steps [data-timeline-part-id="${pagedReadTool.id}"]`)
      const button = row.locator(".web-tool-row")
      if ((await button.getAttribute("aria-expanded")) !== "true") await button.click()
      return row
    }
    const row = await expand()
    state.hold = true
    await transport.send({
      directory: session().directory,
      payload: {
        id: "evt_actual_structured_read_success",
        type: "session.next.tool.success",
        properties: {
          sessionID,
          assistantMessageID: assistant.id,
          callID: pagedReadTool.id,
          timestamp: pagedReadTool.time.completed,
          structured: pagedReadTool.state.structured,
          content: [],
          provider: { executed: false },
        },
      },
    })
    await expect(row.locator("pre[data-scrollable]")).toHaveText(pagedReadTool.state.structured.content)
    await expect(row.locator('[data-component="tool-output-metadata"]')).toContainText('"offset": 510')
    await expect(row.locator('[data-component="tool-output-metadata"]')).toContainText('"truncated": true')
    await expect(row.locator('[data-component="tool-output-metadata"]')).toContainText('"next": 570')
    await row.getByRole("button", { name: "Copy result", exact: true }).click()
    await expect
      .poll(async () => (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n"))
      .toBe(pagedReadTool.state.structured.content)
    state.complete = true
    state.hold = false
    gate.resolve()
    await page.reload()
    const reloaded = await expand()
    await expect(reloaded.locator("pre[data-scrollable]")).toHaveText(pagedReadTool.state.structured.content)
    await expect(reloaded.locator('[data-component="tool-output-metadata"]')).toContainText('"next": 570')
    await reloaded.locator(".web-tool-row").click()
    await expect(reloaded.locator("pre[data-scrollable]")).toHaveCount(0)
    await reloaded.locator(".web-tool-row").click()
    await expect(reloaded.locator("pre[data-scrollable]")).toHaveText(pagedReadTool.state.structured.content)
  } finally {
    gate.resolve()
    await page.unrouteAll({ behavior: "wait" })
  }
})

test("V2 directory reads show entries and the real continuation fields", async ({ page }) => {
  const directory = {
    entries: [
      { path: "packages/app", type: "directory" },
      { path: "AGENTS.md", type: "file" },
    ],
    truncated: true,
    next: 101,
  }
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: "idle" } },
  })
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/message`,
    (route) =>
      route.fulfill({
        json: {
          data: [
            {
              id: "msg_directory_reply",
              type: "assistant",
              agent: "general",
              model: { providerID: "codemao", id: "gpt-5.6-luna" },
              time: { created: 2, completed: 3 },
              content: [
                {
                  ...pagedReadTool,
                  id: "call_directory_read",
                  state: { status: "completed", input: { path: ".", limit: 100 }, content: [], structured: directory },
                },
              ],
            },
            { id: "msg_directory_prompt", type: "user", text: "List the project", time: { created: 1 } },
          ],
          cursor: {},
        },
      }),
  )
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await page.locator(".assistant-process-header").click()
  await page.locator(".web-context-group > .web-tool-row").click()
  const row = page.locator('.web-context-steps [data-timeline-part-id="call_directory_read"]')
  await row.locator(".web-tool-row").click()
  await expect(row.locator("pre[data-scrollable]")).toHaveText(JSON.stringify(directory, null, 2))
})

test("Native async Task expansion retains result, live child status and navigation across SSE and refresh", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const childID = asyncTaskTool.state.structured.agentId
  const child = { ...session(), id: childID, title: "Actual review child" }
  const childStatus: { type: "busy" | "idle" } = { type: "busy" }
  const gate = Promise.withResolvers<void>()
  const state = { complete: false, hold: false }
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  const assistant: Extract<SessionMessage, { type: "assistant" }> = {
    id: "msg_async_task_reply",
    type: "assistant",
    agent: "general",
    model: { providerID: "codemao", id: "gpt-5.6-luna" },
    time: { created: asyncTaskTool.time.created },
    content: [
      {
        ...asyncTaskTool,
        time: { created: asyncTaskTool.time.created },
        state: { status: "running", input: asyncTaskTool.state.input, structured: {}, content: [] },
      },
    ],
  }
  await mockStodexServer(page, {
    sessions: [session(), child],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: "idle" }, [childID]: childStatus },
  })
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/message`,
    async (route) => {
      if (state.hold) await gate.promise
      return route.fulfill({
        json: {
          data: [
            state.complete
              ? {
                  ...assistant,
                  time: { ...assistant.time, completed: asyncTaskTool.time.completed },
                  content: [asyncTaskTool],
                }
              : assistant,
            {
              id: "msg_async_task_prompt",
              type: "user",
              text: "Review the authentication patch",
              time: { created: 1 },
            },
          ],
          cursor: {},
        },
      })
    },
  )
  await page.route(
    (url) => url.pathname === `/api/session/${childID}/message`,
    (route) =>
      route.fulfill({
        json: {
          data: [
            {
              id: "msg_review_result",
              type: "assistant",
              agent: "general",
              model: assistant.model,
              time: { created: 3, completed: 4 },
              content: [
                {
                  type: "text",
                  id: "prt_review_result",
                  text: "Actual child review transcript",
                  time: { created: 3, completed: 4 },
                },
              ],
            },
            { id: "msg_review_prompt", type: "user", text: asyncTaskTool.state.input.prompt, time: { created: 2 } },
          ],
          cursor: {},
        },
      }),
  )
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  const hostHref = `/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`
  const childHref = `/server/${base64Encode(fixture.serverKey)}/session/${childID}`
  const expand = async () => {
    const process = page.locator(".assistant-process-header").first()
    await expect(process).toBeVisible()
    if ((await process.getAttribute("aria-expanded")) !== "true") await process.click()
    const row = page.locator(`[data-tool-part-id="${asyncTaskTool.id}"]`)
    await expect(row).toBeVisible()
    const button = row.locator(".web-tool-row")
    if ((await button.getAttribute("aria-expanded")) !== "true") await button.click()
    return row
  }
  try {
    await page.goto(hostHref)
    await transport.waitForConnection()
    const row = await expand()
    await expect(row.locator('[data-component="task-tool-spinner"]')).toBeVisible()
    state.hold = true
    await transport.send({
      directory: session().directory,
      payload: {
        id: "evt_actual_native_task_success",
        type: "session.next.tool.success",
        properties: {
          sessionID,
          assistantMessageID: assistant.id,
          callID: asyncTaskTool.id,
          timestamp: asyncTaskTool.time.completed,
          structured: asyncTaskTool.state.structured,
          content: asyncTaskTool.state.content,
          provider: asyncTaskTool.provider,
        },
      },
    })
    await expect(row.locator('[data-component="tool-output"]')).toHaveText(asyncTaskTool.state.content[0].text)
    const link = row.locator(`a[href="${childHref}"]`)
    await expect(link).toBeVisible()
    await expect(link).toContainText("(background)")
    await expect(link.locator('[data-component="task-tool-spinner"]')).toBeVisible()
    await row.getByRole("button", { name: "Copy result", exact: true }).click()
    await expect
      .poll(async () => (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n"))
      .toBe(asyncTaskTool.state.content[0].text)
    childStatus.type = "idle"
    await transport.send({
      directory: session().directory,
      payload: {
        id: "evt_actual_child_idle",
        type: "session.status",
        properties: { sessionID: childID, status: { type: "idle" } },
      },
    })
    await expect(link.locator('[data-component="task-tool-spinner"]')).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`${sessionID}$`))
    state.complete = true
    state.hold = false
    gate.resolve()
    await page.reload()
    const restored = await expand()
    await expect(restored.locator('[data-component="tool-output"]')).toHaveText(asyncTaskTool.state.content[0].text)
    await expect(restored.locator(`a[href="${childHref}"]`)).toBeVisible()
    await expect(restored.locator('[data-component="task-tool-spinner"]')).toHaveCount(0)
    await restored.locator(".web-tool-row").click()
    await expect(restored.locator(".web-tool-row")).toHaveAttribute("aria-expanded", "false")
    await expect(restored.locator(".web-tool-detail")).toHaveAttribute("inert", "")
    await expect(restored.locator('[data-component="task-tool-card"]')).toBeHidden()
    await restored.locator(".web-tool-row").click()
    await restored.locator(`a[href="${childHref}"]`).click()
    await expect(page).toHaveURL(new RegExp(`${childID}$`))
    await expect(page.getByText("Actual child review transcript", { exact: true })).toBeVisible()
    await page.goBack()
    await expect(page).toHaveURL(new RegExp(`${sessionID}$`))
    await expect((await expand()).locator(`a[href="${childHref}"]`)).toBeVisible()
  } finally {
    gate.resolve()
    await page.unrouteAll({ behavior: "wait" })
  }
})
