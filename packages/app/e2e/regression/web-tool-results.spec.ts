import { expect, test } from "@playwright/test"
import { readFile } from "node:fs/promises"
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

for (const width of [1440, 390]) {
  test(`sent images and consecutive image reads form independent thumbnail rows at ${width}px`, async ({
    page,
  }, info) => {
    const files = await Promise.all(
      ["favicon-96x96-v3.png", "apple-touch-icon.png"].map(async (filename) => ({
        filename,
        mime: "image/png",
        url: `data:image/png;base64,${(await readFile(new URL(`../../public/${filename}`, import.meta.url))).toString("base64")}`,
      })),
    )
    const reads = files.map((file, i) =>
      toolPart(
        `prt_02_read_${i}`,
        "read",
        "completed",
        { path: file.filename },
        {
          metadata: { contentFiles: [file] },
          output: "Image read successfully",
        },
      ),
    )
    await page.setViewportSize({ width, height: 900 })
    await mockStodexServer(page, {
      sessions: [session()],
      directory: session().directory,
      project: fixture.project,
      provider: fixture.provider,
      pageMessages: () => ({
        items: [
          userMessage([
            textPart("prt_prompt", "请核对这两张图。"),
            ...files.map((file, i) => ({ id: `prt_attachment_${i}`, type: "file" as const, ...file })),
          ]),
          assistantMessage([
            toolPart("prt_01_cmd", "bash", "completed", { command: "pwd" }, { output: "/workspace" }),
            ...reads,
            toolPart("prt_03_edit", "edit", "completed", { filePath: "report.md" }, { output: "Edited" }),
            toolPart("prt_04_failure", "read", "error", { path: "unavailable.png" }, { error: "Access denied" }),
            textPart("prt_05_result", "已核对。"),
          ]),
        ],
      }),
    })
    await page.addInitScript(() => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
    })
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const activities = page.locator('[data-component="web-image-activity"]')
    const toggle = (i: number) => activities.nth(i).getByRole("button", { name: "已查看 2 张图像" })
    await expect(activities).toHaveCount(2)
    await expect(page.locator(".assistant-process-header .assistant-process-title")).toHaveText([
      "已查看 2 张图像",
      /命令/,
      "已查看 2 张图像",
      /编辑|文件/,
    ])
    await expect(activities.locator("img")).toHaveCount(0)
    for (const i of [0, 1]) {
      await toggle(i).press("Enter")
      const thumbs = activities.nth(i).getByRole("img")
      await expect(thumbs).toHaveCount(2)
      for (const [j, file] of files.entries()) {
        await expect(thumbs.nth(j)).toHaveAttribute("src", file.url)
        await expect.poll(() => thumbs.nth(j).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0)
      }
      const first = (await thumbs.nth(0).boundingBox())!
      const next = (await thumbs.nth(1).boundingBox())!
      expect(next.y).toBe(first.y)
      expect(next.x).toBeGreaterThan(first.x + first.width)
      expect(first.width).toBeCloseTo(first.height, 0)
      await activities.nth(i).getByRole("button", { name: files[1].filename }).press("Enter")
      await expect(page.getByRole("dialog").getByRole("img")).toHaveAttribute("src", files[1].url)
      await page.keyboard.press("Escape")
      await expect(page.getByRole("dialog")).toHaveCount(0)
      if (i === 1) await page.screenshot({ path: info.outputPath(`images-expanded-${width}.png`) })
      await toggle(i).click()
      await expect(activities.nth(i).locator("img")).toHaveCount(0)
    }
    await page.reload()
    await expect(activities).toHaveCount(2)
    await expect(activities.locator("img")).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}

for (const format of ["legacy", "native", "resource"] as const)
  test(`${format} MCP image output opens a preview by mouse and keyboard after collapse and reload`, async ({
    page,
  }) => {
    const data = (
      await readFile(new URL("../../../ui/src/assets/favicon/favicon-96x96.png", import.meta.url))
    ).toString("base64")
    const uri = `data:image/png;base64,${data}`
    const name = format === "native" ? "image/png" : format === "resource" ? "resource://pdf/page-1.png" : "page.png"
    await mockStodexServer(page, {
      sessions: [session()],
      directory: session().directory,
      project: fixture.project,
      provider: fixture.provider,
      pageMessages: () => ({
        items:
          format !== "legacy"
            ? []
            : [
                userMessage(),
                assistantMessage([
                  toolPart(
                    "prt_image",
                    "pdf_render",
                    "completed",
                    {},
                    {
                      output: "Rendered one page",
                      metadata: { contentFiles: [{ mime: "image/png", url: uri, filename: "page.png" }] },
                    },
                  ),
                  textPart("prt_answer", "Page ready."),
                ]),
              ],
      }),
    })
    if (format !== "legacy")
      await page.route(
        (url) => url.pathname === `/api/session/${sessionID}/message`,
        (route) =>
          route.fulfill({
            json: {
              data: [
                {
                  type: "assistant",
                  id: "msg_native_image_reply",
                  agent: "general",
                  model: { providerID: "stodex", id: "claude-opus-4-6" },
                  time: { created: 2, completed: 3 },
                  content: [
                    {
                      type: "tool",
                      id: "prt_image",
                      name: "pdf_render",
                      time: { created: 2, completed: 3 },
                      state: {
                        status: "completed",
                        input: {},
                        content: [{ type: "file", mime: "image/png", uri, ...(format === "resource" ? { name } : {}) }],
                        structured: {
                          content: [
                            format === "resource"
                              ? { type: "resource", resource: { uri: name, blob: data, mimeType: "image/png" } }
                              : { type: "image", data, mimeType: "image/png" },
                          ],
                        },
                      },
                    },
                  ],
                },
                { type: "user", id: "msg_native_image_prompt", text: "Render the page", time: { created: 1 } },
              ],
              cursor: {},
            },
          }),
      )
    const started = performance.now()
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    for (const method of ["mouse", "keyboard"] as const) {
      await page.locator(".assistant-process-header").click()
      const row = page.locator('[data-tool-part-id="prt_image"]')
      const opened = performance.now()
      await row.locator(".web-tool-row").click()
      const image = row.getByRole("button", { name, exact: true })
      await expect(image.getByRole("img")).toBeVisible()
      console.log(
        "MCP_IMAGE_METRICS",
        JSON.stringify({
          format,
          method,
          readyMs: performance.now() - started,
          expandMs: performance.now() - opened,
          textCharacters: (await row.innerText()).length,
        }),
      )
      await expect(row).not.toContainText("base64")
      await expect(row).not.toContainText(data)
      if (method === "mouse") await image.click()
      if (method === "keyboard") await image.press("Enter")
      await expect(page.getByRole("dialog").getByRole("img", { name })).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(page.getByRole("dialog")).toHaveCount(0)
      await row.locator(".web-tool-row").click()
      await expect(image).toBeHidden()
      await page.reload()
    }
  })

test("Web MCP and skill expansion shows persisted results and keeps copy actions", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const mcp = JSON.stringify({ status: "OK", result: [{ handle: "tourist", rating: 3384 }] }, null, 2)
  const skill =
    "# Brainstorming\n\n" +
    Array.from(
      { length: 24 },
      () =>
        "Read the project context before discussing the design. " +
        "Keep long skill documentation readable. ".repeat(12),
    ).join("\n\n")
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
          toolPart("prt_skill_empty", "skill", "completed", { name: "empty-skill" }, { output: "" }),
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
    if (id === "prt_skill") {
      const frame = tool.locator(".web-skill-detail")
      const output = frame.locator('[data-component="tool-output"]')
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 900 })
        await expect(frame).toHaveCSS("border-top-width", "1px")
        await expect(output).toHaveCSS("white-space", "normal")
        await expect(output).toHaveCSS("overflow-y", "auto")
        const bounds = await output.boundingBox()
        expect(bounds!.height).toBeLessThanOrEqual(240)
        expect(await output.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
        expect(await output.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true)
        await output.focus()
        await output.press("Control+End")
        await expect.poll(() => output.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
        await expect(frame.getByRole("button", { name: "Copy result", exact: true })).toBeVisible()
      }
    }
    await expect(tool.getByRole("button", { name: "Copy parameters", exact: true })).toHaveCount(0)
    await expect(tool.locator(".web-tool-actions button")).toHaveCount(1)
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
  const empty = page.locator('[data-tool-part-id="prt_skill_empty"]')
  await empty.locator(".web-tool-row").click()
  await expect(empty.locator(".web-output-box")).toBeVisible()
  await expect(empty.locator(".web-skill-detail")).toHaveCount(0)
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
    await expect(row.locator('[data-component="tool-output-metadata"]')).toContainText("Offset 510")
    await expect(row.locator('[data-component="tool-output-metadata"]')).toContainText("More content available")
    await expect(row.locator('[data-component="tool-output-metadata"]')).toContainText("Next offset 570")
    await expect(row.getByRole("button", { name: "Copy parameters", exact: true })).toHaveCount(0)
    await expect(row.locator(".web-tool-actions button")).toHaveCount(1)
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
    await expect(reloaded.locator('[data-component="tool-output-metadata"]')).toContainText("Next offset 570")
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
  const row = page.locator('.web-context-steps [data-timeline-part-id="call_directory_read"]')
  await row.locator(".web-tool-row").click()
  await expect(row.locator("pre[data-scrollable]")).toHaveText(JSON.stringify(directory, null, 2))
})

test("Native async Task stays in the subagent panel with live status and child transcript after refresh", async ({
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
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/agent-tasks`,
    (route) =>
      route.fulfill({
        json: {
          data: [
            {
              taskID: asyncTaskTool.state.structured.taskID,
              childID,
              parentID: sessionID,
              name: "Review",
              description: asyncTaskTool.state.input.description,
              agent: "general",
              state: state.complete ? "settled" : "running",
              timeCreated: asyncTaskTool.time.created,
              timeUpdated: asyncTaskTool.time.completed,
              ...(state.complete
                ? { outcome: { status: "completed", reason: "result", resultMessageID: "msg_review_result" } }
                : {}),
            },
          ],
        },
      }),
  )
  const expand = async () => {
    await page.locator('[data-action="subagents-menu"]').click()
    await page.locator('[data-action="subagents-toggle"]').click()
    const row = page.locator(`[data-subagent-session-id="${childID}"]`)
    await expect(row).toBeVisible()
    return row
  }
  try {
    await page.goto(hostHref)
    await transport.waitForConnection()
    const row = await expand()
    await expect(row).toHaveAttribute("data-subagent-status", "running")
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
    await expect(page.locator(`[data-tool-part-id="${asyncTaskTool.id}"]`)).toHaveCount(0)
    await row.click()
    await expect(page.locator('[data-component="web-subagent-detail"]')).toContainText("Actual child review transcript")
    await page.locator('[data-action="subagent-back"]').click()
    childStatus.type = "idle"
    await transport.send({
      directory: session().directory,
      payload: {
        id: "evt_actual_child_idle",
        type: "session.status",
        properties: { sessionID: childID, status: { type: "idle" } },
      },
    })
    // An idle child runtime does not settle the durable task by itself.
    await expect(row).toHaveAttribute("data-subagent-status", "running")
    await expect(page).toHaveURL(new RegExp(`${sessionID}$`))
    state.complete = true
    state.hold = false
    gate.resolve()
    await expect(row).toHaveAttribute("data-subagent-status", "completed")
    await page.reload()
    const restored = await expand()
    await expect(restored).toHaveAttribute("data-subagent-status", "completed")
    await restored.click()
    await expect(page.locator('[data-component="web-subagent-detail"]')).toContainText("Actual child review transcript")
    await expect(page).toHaveURL(new RegExp(`${sessionID}$`))
    await page.locator('[data-action="subagent-back"]').click()
    await expect(restored).toBeVisible()
  } finally {
    gate.resolve()
    await page.unrouteAll({ behavior: "wait" })
  }
})
