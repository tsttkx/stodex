import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const href = `/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`

async function setup(page: Page, options: { busy?: boolean; fail?: boolean; delayed?: boolean } = {}) {
  const config = {
    compaction: { auto: true, prune: false },
    snapshot: true,
    autoMemoryEnabled: true,
    model: "stodex/claude-opus-4-6",
  }
  const patches: Record<string, unknown>[] = []
  const prompts: Record<string, unknown>[] = []
  const gate = Promise.withResolvers<void>()
  const transport = await installSseTransport(page, { server: fixture.serverKey })
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: [] }),
    sessionStatus: options.busy ? { [fixture.sourceID]: { type: "busy" } } : {},
  })
  await page.route(
    (url) => url.pathname === "/global/config",
    async (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: config })
      const patch = route.request().postDataJSON()
      patches.push(patch)
      if (options.delayed) await gate.promise
      if (options.fail) return route.fulfill({ status: 503, json: { message: "Settings unavailable" } })
      const compaction = { ...config.compaction, ...patch.compaction }
      Object.assign(config, patch, { compaction })
      return route.fulfill({ json: config })
    },
  )
  await page.route(
    (url) => /^\/api\/session\/[^/]+\/(model|agent|prompt)$/.test(url.pathname),
    async (route) => {
      if (new URL(route.request().url()).pathname.endsWith("/prompt")) prompts.push(route.request().postDataJSON())
      return route.fulfill({ json: { data: true } })
    },
  )
  await page.addInitScript(
    ({ server, id }) => {
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      if (!localStorage.getItem("settings.v3"))
        localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([{ type: "session", server, sessionId: id }]),
      )
    },
    { server: fixture.serverKey, id: fixture.sourceID },
  )
  await page.goto(href)
  await transport.waitForConnection()
  return { config, patches, prompts, gate, transport }
}

async function openSettings(page: Page) {
  await page.locator(".web-rail").getByRole("button", { name: "Settings", exact: true }).click()
  await expect(page.locator(".web-runtime-settings")).toBeVisible()
}

test("general switches have accessible names and preserve local choices after reload", async ({ page }) => {
  await setup(page)
  await openSettings(page)
  for (const control of await page.locator(".settings-v2-dialog, .settings-v2-page").getByRole("switch").all())
    await expect(control).toHaveAccessibleName(/\S/)
  const toggle = page.locator('[data-action="settings-feed-reasoning-summaries"]').getByRole("switch")
  const before = await toggle.isChecked()
  await toggle.press("Space")
  await page.reload()
  await openSettings(page)
  await expect(page.locator('[data-action="settings-feed-reasoning-summaries"]').getByRole("switch")).toBeChecked({
    checked: !before,
  })
})

test("Web settings save real configuration patches and restore after reload without replacing unrelated configuration", async ({
  page,
}) => {
  const state = await setup(page)
  await openSettings(page)
  for (const label of ["Auto Compact Context", "File Checkpointing", "Auto Memory"]) {
    const toggle = page.getByRole("switch", { name: label, exact: true })
    await expect(toggle).toBeChecked()
    await page
      .locator('[data-component="switch"]')
      .filter({ has: toggle })
      .locator('[data-slot="switch-control"]')
      .click()
    await expect(toggle).not.toBeChecked()
  }
  expect(state.patches).toEqual([{ compaction: { auto: false } }, { snapshot: false }, { autoMemoryEnabled: false }])
  expect(state.config.compaction.prune).toBe(false)
  expect(state.config.model).toBe("stodex/claude-opus-4-6")
  await page.reload()
  await openSettings(page)
  for (const label of ["Auto Compact Context", "File Checkpointing", "Auto Memory"]) {
    await expect(page.getByRole("switch", { name: label, exact: true })).not.toBeChecked()
  }
})

test("failed configuration writes retain confirmed values and report failure", async ({ page }) => {
  const state = await setup(page, { fail: true })
  await openSettings(page)
  const toggle = page.getByRole("switch", { name: "Auto Compact Context", exact: true })
  await toggle.press("Space")
  await expect(
    page
      .locator('[data-component="settings-v2-row"]')
      .filter({ has: page.locator('[data-web-setting="autoCompact"]') }),
  ).toContainText("Save failed")
  await expect(toggle).toBeChecked()
  await expect(toggle).toBeEnabled()
  expect(state.config.compaction.auto).toBe(true)
})

test("writes to different settings are serialized and do not show unconfirmed values", async ({ page }) => {
  const state = await setup(page, { delayed: true })
  await openSettings(page)
  const compact = page.getByRole("switch", { name: "Auto Compact Context", exact: true })
  const memory = page.getByRole("switch", { name: "Auto Memory", exact: true })
  await compact.press("Space")
  await memory.press("Space")
  await expect(compact).toBeDisabled()
  await expect(memory).toBeDisabled()
  expect(state.patches).toEqual([{ compaction: { auto: false } }])
  await expect(compact).toBeChecked()
  state.gate.resolve()
  await expect(compact).not.toBeChecked()
  await expect(memory).not.toBeChecked()
  expect(state.patches).toEqual([{ compaction: { auto: false } }, { autoMemoryEnabled: false }])
})

test("busy queue preference survives reload, defers provider admission, and Steer releases the chosen prompt", async ({
  page,
}) => {
  const state = await setup(page, { busy: true })
  await openSettings(page)
  await page.locator('[data-web-setting="busySend"]').getByRole("button").click()
  await page.getByRole("option", { name: "Queue", exact: true }).click()
  await expect(page.locator('[data-web-setting="busySend"]').getByRole("button")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(page.locator(".settings-v2-page")).toHaveCount(0)
  await page.reload()
  await openSettings(page)
  await expect(page.locator('[data-web-setting="busySend"]').getByRole("button")).toContainText("Queue")
  await page.keyboard.press("Escape")
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Queue this follow-up while the current task is running.")
  await editor.press("Enter")
  const dock = page.locator('[data-component="session-followup-dock"]')
  await expect(dock).toContainText("Queue this follow-up")
  expect(state.prompts).toEqual([])
  await dock.getByRole("button", { name: "Steer", exact: true }).click()
  await expect.poll(() => state.prompts.length).toBe(1)
  expect(state.prompts[0].delivery).toBe("steer")
  await expect(dock).toHaveCount(0)
})

test("busy queue drains at idle and immediate mode admits a follow-up while busy", async ({ page }) => {
  const state = await setup(page, { busy: true })
  await openSettings(page)
  await page.locator('[data-web-setting="busySend"]').getByRole("button").click()
  await page.getByRole("option", { name: "Queue", exact: true }).click()
  await expect(page.locator('[data-web-setting="busySend"]').getByRole("button")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(page.locator(".settings-v2-page")).toHaveCount(0)
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Wait until idle.")
  await editor.press("Enter")
  await expect(page.locator('[data-component="session-followup-dock"]')).toContainText("Wait until idle.")
  expect(state.prompts).toEqual([])
  await state.transport.send({
    directory: fixture.directory,
    payload: { type: "session.status", properties: { sessionID: fixture.sourceID, status: { type: "idle" } } },
  })
  await expect.poll(() => state.prompts.length).toBe(1)
  expect(state.prompts[0].delivery).toBe("queue")
  await openSettings(page)
  await page.locator('[data-web-setting="busySend"]').getByRole("button").click()
  await page.getByRole("option", { name: "Inject into current turn", exact: true }).click()
  await expect(page.locator('[data-web-setting="busySend"]').getByRole("button")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(page.locator(".settings-v2-page")).toHaveCount(0)
  await state.transport.send({
    directory: fixture.directory,
    payload: { type: "session.status", properties: { sessionID: fixture.sourceID, status: { type: "busy" } } },
  })
  await editor.fill("Steer the current task now.")
  await editor.press("Enter")
  await expect.poll(() => state.prompts.length).toBe(2)
  expect(state.prompts[1].delivery).toBe("steer")
  await expect(page.locator('[data-component="session-followup-dock"]')).toHaveCount(0)
})

test("default queue steers an attached row once, preserves the active run on error and drains the rest in order", async ({
  page,
}, info) => {
  const state = await setup(page, { busy: true })
  const editor = page.locator('[data-component="prompt-input"]')
  const dock = page.locator('[data-component="session-followup-dock"]')
  const row = (text: string) => dock.getByRole("listitem").filter({ hasText: text })
  const send = (text: string) => row(text).getByRole("button", { name: "Steer", exact: true })
  const requests: { id: string; delivery: string; prompt: { text: string; files: { name: string }[] } }[] = []
  const interrupts: string[] = []
  page.on("request", (request) => {
    if (/\/(interrupt|abort|stop)$/.test(new URL(request.url()).pathname)) interrupts.push(request.url())
  })
  await page.route(`**/api/session/${fixture.sourceID}/prompt*`, async (route) => {
    requests.push(route.request().postDataJSON())
    if (requests.length === 1) return route.fulfill({ status: 503, json: { message: "Try again" } })
    if (requests.length === 2) await state.gate.promise
    await route.fulfill({ json: { data: true } })
  })
  for (const text of ["First queued", "Second with screenshot", "Third queued", "Remove me"]) {
    await editor.fill(text)
    if (text.startsWith("Second")) {
      await page
        .locator('input[type="file"][multiple]')
        .first()
        .setInputFiles({
          name: "layout.png",
          mimeType: "image/png",
          buffer: Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2iV8AAAAASUVORK5CYII=",
            "base64",
          ),
        })
      await expect(page.locator('[data-component="prompt-attachment"]').first()).toBeVisible()
    }
    await editor.press("Enter")
    await expect(row(text)).toBeVisible()
  }
  await expect(row("Second").locator("img")).toBeVisible()
  await page.reload()
  await expect(dock.getByRole("listitem")).toHaveCount(4)
  await expect(row("Second").locator("img")).toBeVisible()
  await dock.screenshot({ path: info.outputPath("queue.png") })
  expect(requests).toHaveLength(0)
  await row("Remove me").getByRole("button", { name: "Delete" }).click()
  await send("Second").click()
  await expect.poll(() => requests.length).toBe(1)
  await expect(send("Second")).toBeEnabled()
  await expect(page.locator('[data-action="prompt-submit"]')).toHaveAttribute("data-stopping", "true")
  await send("Second").click()
  await expect(send("Second")).toBeDisabled()
  state.gate.resolve()
  await expect(row("Second")).toHaveCount(0)
  expect(requests[1].id).toBe(requests[0].id)
  expect(requests[1]).toMatchObject({
    delivery: "steer",
    prompt: { text: "Second with screenshot", files: [{ name: "layout.png" }] },
  })
  await expect(dock.locator(".queue-text")).toHaveText(["First queued", "Third queued"])
  for (const [index, text] of ["First queued", "Third queued"].entries()) {
    await state.transport.send({
      directory: fixture.directory,
      payload: { type: "session.status", properties: { sessionID: fixture.sourceID, status: { type: "idle" } } },
    })
    await expect(row(text)).toHaveCount(0)
    expect(requests[index + 2]).toMatchObject({ delivery: "queue", prompt: { text } })
  }
  await expect(dock).toHaveCount(0)
  expect(requests).toHaveLength(4)
  expect(interrupts).toEqual([])
})

test.describe("Chinese message queue", () => {
  test.use({ locale: "zh-CN" })

  test("compact tray stays attached to the composer and its actions work at narrow widths", async ({ page }, info) => {
    const state = await setup(page, { busy: true })
    const editor = page.locator('[data-component="prompt-input"]')
    const dock = page.locator('[data-component="session-followup-dock"]')
    const composer = page.locator("form").filter({ has: editor })
    const sidebar = (await page.locator(".web-sidebar-actions").boundingBox())!
    const screenshot = await page.screenshot({ clip: { x: sidebar.x, y: sidebar.y, width: 240, height: 240 } })
    const messages = [
      "按照第一张图调整输入栏上面的留白",
      "看看主消息区可以直接展示哪些格式",
      "返回会话后，确认正在运行的任务还在继续",
      "把历史消息也加进左侧的索引",
    ]
    for (const [index, message] of messages.entries()) {
      await editor.fill(message)
      if (index !== 1) {
        await composer
          .locator("input[type=file]")
          .setInputFiles({ name: "界面截图.png", mimeType: "image/png", buffer: screenshot })
        await expect(composer.locator('[data-component="prompt-attachment"]')).toBeVisible()
      }
      await editor.press("Enter")
      await expect(dock.getByRole("listitem")).toHaveCount(index + 1)
    }
    const tray = (await dock.boundingBox())!
    const form = (await composer.boundingBox())!
    expect(tray.x - form.x).toBeCloseTo(14, 0)
    expect(form.y - (tray.y + tray.height)).toBeCloseTo(-15, 0)
    await page.screenshot({
      path: info.outputPath("消息队列.png"),
      clip: {
        x: form.x - 3,
        y: tray.y - 5,
        width: form.width + 6,
        height: form.y + form.height - tray.y + 10,
      },
    })
    const attached = dock.getByRole("listitem").filter({ hasText: messages[3]! })
    const more = attached.getByRole("button", { name: "更多选项" })
    await more.click()
    const menu = page.getByRole("menu")
    await expect(menu.getByRole("menuitem")).toHaveText(["编辑消息", "折叠队列"])
    const triggerBox = (await more.boundingBox())!
    const menuBox = (await menu.boundingBox())!
    expect(menuBox.y).toBeGreaterThanOrEqual(triggerBox.y + triggerBox.height)
    expect(menuBox.x + menuBox.width).toBeCloseTo(triggerBox.x + triggerBox.width, 0)
    await page.screenshot({
      path: info.outputPath("消息队列菜单.png"),
      animations: "disabled",
      clip: {
        x: form.x - 3,
        y: tray.y - 5,
        width: form.width + 6,
        height: form.y + form.height - tray.y + 10,
      },
    })
    await page.keyboard.press("Escape")
    await expect(more).toBeFocused()
    await page.setViewportSize({ width: 420, height: 740 })
    const right = (await dock.boundingBox())!
    expect(right.x + right.width).toBeLessThanOrEqual(420)
    await more.press("Enter")
    await menu.getByRole("menuitem", { name: "折叠队列" }).click()
    await expect(dock.getByRole("button", { name: "4 条排队消息" })).toBeFocused()
    await editor.fill("折叠时追加的消息")
    await editor.press("Enter")
    const summary = dock.getByRole("button", { name: "5 条排队消息" })
    await expect(summary).toBeVisible()
    await state.transport.send({
      directory: fixture.directory,
      payload: { type: "session.status", properties: { sessionID: fixture.sourceID, status: { type: "idle" } } },
    })
    await expect.poll(() => state.prompts).toHaveLength(1)
    expect(state.prompts[0]).toMatchObject({ delivery: "queue", prompt: { text: messages[0] } })
    await dock.getByRole("button", { name: "4 条排队消息" }).press("Enter")
    await expect(more).toBeFocused()
    await more.press("Enter")
    await menu.getByRole("menuitem", { name: "编辑消息", exact: true }).click()
    await expect(editor).toHaveText(messages[3]!)
    await expect(editor).toBeFocused()
    await expect(composer.locator('[data-component="prompt-attachment"]')).toBeVisible()
    await expect(dock.getByRole("listitem")).toHaveCount(3)
    await editor.press("End")
    await page.keyboard.insertText("，带上附件")
    await editor.press("Enter")
    await expect(attached.locator("img")).toBeVisible()
    await attached.getByRole("button", { name: "引导", exact: true }).click()
    await expect.poll(() => state.prompts).toHaveLength(2)
    expect(state.prompts[1]).toMatchObject({
      delivery: "steer",
      prompt: { text: messages[3] + "，带上附件", files: [{ name: "界面截图.png" }] },
    })
    await expect(dock.locator(".queue-text")).toHaveText([messages[1]!, messages[2]!, "折叠时追加的消息"])
  })
})

test("failed MCP connection exposes a recovery action and keeps diagnostic details collapsible", async ({ page }) => {
  await setup(page)
  await page.route(
    (url) => url.pathname === "/mcp",
    (route) =>
      route.fulfill({
        json: {
          "example-server": { status: "failed", error: "MCP error -32000: Connection closed" },
        },
      }),
  )
  await openSettings(page)
  await page.getByRole("tab", { name: "MCP", exact: true }).click()
  const row = page.locator('[data-component="settings-v2-row"]').filter({ hasText: "example-server" })
  await expect(row).toContainText("Connection failed. Retry")
  await expect(row.getByRole("button", { name: "Retry", exact: true })).toBeEnabled()
  await expect(row.locator("details p")).toBeHidden()
  await row.locator("summary").click()
  await expect(row.locator("details p")).toHaveText("MCP error -32000: Connection closed")
})
