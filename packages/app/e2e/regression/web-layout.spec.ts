import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const server = fixture.serverKey
const href = (id: string) => `/server/${base64Encode(server)}/session/${id}`
const menu = (page: Page) => page.locator('[data-slot="titlebar-v2"] button[aria-expanded]').first()

async function setup(page: Page, legacy = false) {
  await mockStodexServer(page, {
    sessions: fixture.sessions,
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
  })
  await page.addInitScript(
    ({ server, ids, directory, legacy }) => {
      if (legacy) localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: false } }))
      if (!localStorage.getItem("stodex.window.browser.dat:tabs")) {
        localStorage.setItem(
          "stodex.window.browser.dat:tabs",
          JSON.stringify(ids.map((sessionId) => ({ type: "session", server, sessionId }))),
        )
      }
      localStorage.setItem(
        "stodex.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      )
    },
    { server, ids: [fixture.sourceID, fixture.targetID], directory: fixture.directory, legacy },
  )
  await page.goto(href(fixture.sourceID))
}

test("sidebar drag previews without storage writes and saves the final width once", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await setup(page)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("DOMStorage.enable")
  const writes: string[] = []
  const record = (event: { key: string }) => {
    if (event.key.includes("web-navigation")) writes.push(event.key)
  }
  cdp.on("DOMStorage.domStorageItemAdded", record)
  cdp.on("DOMStorage.domStorageItemUpdated", record)
  const handle = page.locator('.web-navigation [role="separator"]')
  const before = Number(await handle.getAttribute("aria-valuenow"))
  const box = (await handle.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2, { steps: 40 })
  await expect(handle).toHaveAttribute("aria-valuenow", String(before + 80))
  expect(writes).toHaveLength(0)
  await page.mouse.up()
  await expect.poll(() => writes.length).toBe(1)
  await page.reload()
  await expect(handle).toHaveAttribute("aria-valuenow", String(before + 80))
  await handle.focus()
  await handle.press("ArrowLeft")
  await expect(handle).toHaveAttribute("aria-valuenow", String(before + 64))
  await page.reload()
  await expect(handle).toHaveAttribute("aria-valuenow", String(before + 64))
  await cdp.detach()
})

test("web uses a vertical session list and collapsing it preserves the mounted conversation", async ({ page }) => {
  await setup(page)
  await expect(page).toHaveTitle(fixture.sessions.find((session) => session.id === fixture.sourceID)!.title)
  const sidebar = page.locator(".web-session-sidebar")
  await expect(sidebar.locator('[data-component="web-session-history"]')).toBeVisible()
  await expect(page.locator(".web-rail button")).toHaveCount(2)
  await expect(page.locator(".web-brand")).toBeVisible()
  await expect(page.locator(".web-rail").getByRole("button", { name: "Settings", exact: true })).toBeVisible()
  await expect(
    sidebar.locator(`a[data-action="history-session-select"][href="${href(fixture.sourceID)}"]`),
  ).toBeVisible()
  const panel = page.locator('[data-component="session-panel"]').first()
  await expect(panel).toBeVisible()
  const node = await panel.elementHandle()
  await menu(page).click()
  await expect(sidebar).toBeHidden()
  expect(await node!.evaluate((element) => element.isConnected)).toBe(true)
  await menu(page).click()
  await expect(sidebar).toBeVisible()
  expect(
    await node!.evaluate((element) => element === document.querySelector('[data-component="session-panel"]')),
  ).toBe(true)
  await sidebar.locator(`a[data-action="history-session-select"][href="${href(fixture.targetID)}"]`).click()
  await expect(page).toHaveURL(href(fixture.targetID))
  await expect(page).toHaveTitle(fixture.sessions.find((session) => session.id === fixture.targetID)!.title)
  const title = sidebar.locator('a[aria-current="page"] > span').first()
  await expect(title).toHaveCSS("text-overflow", "ellipsis")
  expect(await title.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true)
})

test("brand and sidebar open the same local draft without a registered project", async ({ page }) => {
  await setup(page)
  await expect(page.locator(".web-conversation-heading")).toContainText("Uncommitted changes inquiry")
  await page.route(
    (url) => url.pathname === "/project",
    (route) => route.fulfill({ json: [] }),
  )
  await page.locator(".web-rail").getByRole("button", { name: "New session", exact: true }).last().click()
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await expect(page).toHaveTitle("New session")
  await page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true }).click()
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
})

test("Web drafts stay out of the session list until the first message is sent", async ({ page }) => {
  await setup(page)
  const created = { ...fixture.sessions[0], id: "ses_web_first_message", title: "First Web message" }
  const requests: unknown[] = []
  const sessions = [...fixture.sessions]
  const transport = await installSseTransport<unknown>(page, { server })
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) => route.fulfill({ json: sessions }),
  )
  await page.reload()
  await transport.waitForConnection()
  await page.route(
    (url) => url.pathname === "/session",
    (route) => {
      if (route.request().method() !== "POST") return route.fallback()
      requests.push(route.request().postDataJSON())
      sessions.push(created)
      return route.fulfill({ json: created })
    },
  )
  await page.route(
    (url) => url.pathname === `/session/${created.id}`,
    (route) => route.fulfill({ json: created }),
  )
  await page.route(
    (url) => url.pathname === `/api/session/${created.id}/prompt`,
    (route) => route.fulfill({ json: {} }),
  )
  const links = page.locator('.web-session-sidebar a[data-action="history-session-select"]')
  const create = page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true })
  await create.click()
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  const draft = page.url()
  await create.click()
  await create.click()
  await expect(page).toHaveURL(draft)
  await expect(links).toHaveCount(2)
  expect(requests).toHaveLength(0)
  await page.locator('[data-component="prompt-input"]').fill("Continue this task from the Web.")
  await links.first().click()
  await create.click()
  await expect(page).toHaveURL(draft)
  await expect(page.locator('[data-component="prompt-input"]')).toHaveText("Continue this task from the Web.")
  await expect(links).toHaveCount(2)
  expect(requests).toHaveLength(0)
  await page.locator('[data-action="prompt-submit"]').click()
  await expect(page).toHaveURL(href(created.id))
  await transport.send({
    directory: fixture.directory,
    payload: { type: "session.created", properties: { info: created } },
  })
  await expect(links).toHaveCount(3)
  await expect(links.filter({ hasText: created.title })).toHaveCount(1)
  expect(requests).toHaveLength(1)
})

test("mobile navigation traps focus, preserves IME Escape and restores the trigger", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setup(page)
  const drawer = page.locator(".web-navigation")
  await expect(drawer).toBeHidden()
  await menu(page).click()
  await expect(drawer).toBeVisible()
  await expect(drawer).toHaveAttribute("aria-modal", "true")
  const controls = drawer.locator("button, a[href]").filter({ visible: true })
  await controls.first().focus()
  await page.keyboard.press("Shift+Tab")
  await expect(controls.last()).toBeFocused()
  await page.keyboard.press("Tab")
  await expect(controls.first()).toBeFocused()
  await controls.first().dispatchEvent("keydown", { key: "Escape", isComposing: true, bubbles: true })
  await expect(drawer).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(drawer).toBeHidden()
  await expect(menu(page)).toBeFocused()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test("mobile session navigation closes the drawer and desktop resize restores the list", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setup(page)
  await menu(page).click()
  await page
    .locator(`.web-navigation a[data-action="history-session-select"][href="${href(fixture.targetID)}"]`)
    .click()
  await expect(page).toHaveURL(href(fixture.targetID))
  await expect(page.locator(".web-navigation")).toBeHidden()
  await page.setViewportSize({ width: 1440, height: 1000 })
  await expect(page.locator(".web-session-sidebar")).toBeVisible()
  await expect(
    page.locator(`.web-navigation a[data-action="history-session-select"][href="${href(fixture.targetID)}"]`),
  ).toBeVisible()
})

test("settings opened from the mobile rail close with one Escape", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setup(page)
  await menu(page).click()
  await page.locator(".web-rail button").last().click()
  await expect(page.locator(".web-navigation")).toBeHidden()
  await expect(page.getByRole("dialog")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await expect(page.locator(".web-navigation")).toBeHidden()
})

test("an explicit legacy layout preference is preserved on Web", async ({ page }) => {
  await setup(page, true)
  await expect(page.locator('[data-component="sidebar-nav-desktop"]')).toBeAttached()
  await expect(page.locator('[data-component="web-layout"]')).toHaveCount(0)
})

test("session history stays ordered by updated time across selection and reload", async ({ page }) => {
  await setup(page)
  const links = page.locator('.web-session-sidebar a[data-action="history-session-select"]')
  await expect(links).toHaveCount(2)
  await expect(links.first()).toHaveAttribute("href", href(fixture.targetID))
  await expect(links.last()).toHaveAttribute("href", href(fixture.sourceID))
  await links.last().click()
  await expect(page).toHaveURL(href(fixture.sourceID))
  await expect(links.first()).toHaveAttribute("href", href(fixture.targetID))
  await expect(links.last()).toHaveAttribute("aria-current", "page")
  await page.reload()
  await expect(links).toHaveCount(2)
  await expect(links.first()).toHaveAttribute("href", href(fixture.targetID))
  await expect(links.last()).toHaveAttribute("href", href(fixture.sourceID))
})

test("desktop workbench actions share one header row and open the existing panels", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await setup(page)
  const header = page.locator("#stodex-titlebar-right")
  const files = header.getByRole("button", { name: "All files", exact: true })
  const review = header.getByRole("button", { name: "Toggle review", exact: true })
  await expect(files).toBeVisible()
  await expect(review).toBeVisible()
  const rows = await header
    .locator("button")
    .evaluateAll((buttons) => buttons.map((button) => Math.round(button.getBoundingClientRect().y)))
  expect(new Set(rows).size).toBe(1)
  await files.click()
  await expect(page.locator("#review-panel")).toBeVisible()
  await header.getByRole("button", { name: "Open file", exact: true }).click()
  await expect(page.getByRole("textbox", { name: "Search files, commands, and sessions" })).toBeVisible()
  await page.keyboard.press("Escape")
  await page.route("**/pty", (route) =>
    route.fulfill({ json: route.request().method() === "POST" ? { id: "pty_header", title: "Shell" } : [] }),
  )
  await page.route("**/pty/pty_header", (route) => route.fulfill({ json: {} }))
  await page.route("**/pty/*/connect-token*", (route) => route.fulfill({ json: { ticket: "header-ticket" } }))
  await page.routeWebSocket(/\/pty\/pty_header\/connect/, (socket) => socket.send("Terminal ready\r\n"))
  await header.getByRole("button", { name: "Toggle terminal", exact: true }).click()
  await expect(page.locator(".web-workbench-header").getByRole("tab", { name: "Shell", exact: true })).toBeVisible()
  await expect(page.locator('[data-component="terminal"]')).toBeVisible()
})

test("workbench header observes first opening, viewport resizing and the replacement panel after reopening", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await setup(page)
  const header = page.locator(".web-workbench-header")
  const panel = page.locator('[data-component="session-workbench"]')
  const open = page.locator("#stodex-titlebar-right").getByRole("button", { name: "All files", exact: true })
  await expect(header).toHaveCount(0)
  await open.click()
  await expect(panel).toBeVisible()
  const original = await panel.elementHandle()
  for (const width of [1280, 800, 1600]) {
    await page.setViewportSize({ width, height: 900 })
    await expect(async () => {
      const body = await panel.boundingBox()
      const bounds = await header.boundingBox()
      expect(body).not.toBeNull()
      expect(bounds).not.toBeNull()
      expect(body!.width).toBeGreaterThanOrEqual(280)
      expect(Math.abs(bounds!.width - body!.width)).toBeLessThanOrEqual(1)
      expect(Math.abs(bounds!.x - body!.x)).toBeLessThanOrEqual(1)
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width)
      expect(await header.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
      for (const control of await header.getByRole("button").all()) {
        const button = await control.boundingBox()
        expect(button).not.toBeNull()
        expect(button!.x).toBeGreaterThanOrEqual(bounds!.x)
        expect(button!.x + button!.width).toBeLessThanOrEqual(bounds!.x + bounds!.width)
      }
    }).toPass()
  }
  await header.getByRole("button", { name: "Collapse workbench", exact: true }).click()
  await expect(header).toHaveCount(0)
  await expect(panel).toHaveCount(0)
  expect(await original!.evaluate((element) => element.isConnected)).toBe(false)
  await page.setViewportSize({ width: 1280, height: 900 })
  await open.click()
  await expect(panel).toBeVisible()
  await expect(async () => {
    const body = await panel.boundingBox()
    const bounds = await header.boundingBox()
    expect(body).not.toBeNull()
    expect(bounds).not.toBeNull()
    expect(Math.abs(bounds!.width - body!.width)).toBeLessThanOrEqual(1)
    expect(Math.abs(bounds!.x - body!.x)).toBeLessThanOrEqual(1)
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(1280)
    expect(await header.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  }).toPass()
  await expect(header.getByRole("button", { name: "Collapse workbench", exact: true })).toBeVisible()
})

test("Web session actions remain usable without a duplicate transcript header", async ({ page }) => {
  await setup(page)
  await expect(page.locator("[data-session-title]")).toHaveCount(0)
  const composer = page.locator('[data-component="session-composer"]')
  await expect(composer.locator(".web-composer-project")).toHaveCount(0)
  await composer.getByRole("button", { name: "Permissions", exact: true }).click()
  await expect(page.getByRole("menuitemradio", { name: "Default", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")

  const updates: string[] = []
  await page.route(`**/session/${fixture.sourceID}`, async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback()
    const title = route.request().postDataJSON().title as string
    updates.push(title)
    await route.fulfill({ json: { ...fixture.sessions.find((session) => session.id === fixture.sourceID), title } })
  })
  await page.locator("#stodex-titlebar-right").getByRole("button", { name: "More options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("textbox", { name: "Rename", exact: true }).fill("Web review renamed")
  await dialog.getByRole("button", { name: "Save", exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator(".web-conversation-heading")).toContainText("Web review renamed")
  await expect(page).toHaveTitle("Web review renamed")
  expect(updates).toEqual(["Web review renamed"])
})

test("a short Web window can scroll the welcome page to its composer", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 320 })
  await setup(page)
  await page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true }).click()
  const welcome = page.locator('[data-component="session-new-design"]')
  await expect(welcome).toBeVisible()
  const box = await welcome.boundingBox()
  if (!box) throw new Error("Welcome viewport is unavailable")
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.wheel(0, 800)
  await expect.poll(() => welcome.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  await expect(welcome.locator('[data-action="prompt-submit"]')).toBeInViewport()
  await expect(welcome.locator('[data-component="prompt-input"]')).toBeInViewport()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test("Web permission modes save real session payloads, restore after reload, and remain session scoped", async ({
  page,
}) => {
  await setup(page)
  const initial = fixture.sessions.find((session) => session.id === fixture.sourceID)!
  let saved = {
    ...initial,
    metadata: { retained: "complete" },
    permission: [{ permission: "edit", pattern: "private/**", action: "deny" }],
  }
  const updates: Array<{
    metadata: { permissionMode: string }
    permission: Array<{ permission: string; action: string; origin?: string }>
  }> = []
  await page.route(
    (url) => url.pathname === "/session",
    (route) => route.fulfill({ json: fixture.sessions.map((session) => (session.id === saved.id ? saved : session)) }),
  )
  await page.route(
    (url) => url.pathname === `/session/${fixture.sourceID}`,
    async (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: saved })
      if (route.request().method() !== "PATCH") return route.fallback()
      const payload = route.request().postDataJSON()
      updates.push(payload)
      saved = { ...saved, ...payload }
      return route.fulfill({ json: saved })
    },
  )
  const trigger = page.locator('[data-action="prompt-permission"]')
  const modes = [
    ["acceptEdits", "Accept edits"],
    ["plan", "Plan mode"],
    ["auto", "Auto"],
    ["default", "Default"],
  ] as const
  for (const [value, label] of modes) {
    await trigger.click()
    await expect(page.getByRole("menuitemradio")).toHaveCount(4)
    await expect(page.getByRole("menuitemradio", { name: "Full access", exact: true })).toHaveCount(0)
    await expect(page.getByRole("menuitemradio", { name: "Delegate", exact: true })).toHaveCount(0)
    await page.getByRole("menuitemradio", { name: label, exact: true }).click()
    await expect(page.getByRole("menuitemradio")).toHaveCount(0)
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(trigger).toContainText(label)
    await expect.poll(() => updates.at(-1)?.metadata.permissionMode).toBe(value)
    expect(updates.at(-1)?.metadata).toMatchObject({ retained: "complete" })
    expect(updates.at(-1)?.permission).toContainEqual({ permission: "edit", pattern: "private/**", action: "deny" })
    await page.reload()
    await expect(trigger).toContainText(label)
  }
  expect(updates.find((update) => update.metadata.permissionMode === "auto")?.permission).toContainEqual({
    permission: "bash",
    pattern: "*",
    action: "ask",
    origin: "mode",
  })
  await trigger.click()
  await page.getByRole("menuitemradio", { name: "Plan mode", exact: true }).click()
  await expect(trigger).toContainText("Plan mode")
  await page
    .locator(`.web-navigation a[data-action="history-session-select"][href="${href(fixture.targetID)}"]`)
    .click()
  await expect(trigger).toContainText("Default")
})

test("a failed Web mode save leaves the confirmed mode selected", async ({ page }) => {
  await setup(page)
  await page.route(
    (url) => url.pathname === `/session/${fixture.sourceID}`,
    async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback()
      await route.fulfill({ status: 503, json: { message: "Permission service unavailable" } })
    },
  )
  const trigger = page.locator('[data-action="prompt-permission"]')
  await trigger.click()
  await page.getByRole("menuitemradio", { name: "Plan mode", exact: true }).click()
  await expect(page.getByRole("menuitemradio")).toHaveCount(0)
  await expect(page.getByText("Could not save permission mode", { exact: true })).toBeVisible()
  await expect(trigger).toBeEnabled()
  await expect(trigger).toContainText("Default")
  await trigger.click()
  await expect(page.getByRole("menuitemradio", { name: "Default", exact: true })).toHaveAttribute(
    "aria-checked",
    "true",
  )
})

test("Web permission menu dismisses unchanged selections with pointer and keyboard", async ({ page }) => {
  await setup(page)
  const updates: string[] = []
  page.on("request", (request) => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname === `/session/${fixture.sourceID}`)
      updates.push(request.postData() ?? "")
  })
  const trigger = page.locator('[data-action="prompt-permission"]')
  for (const key of [undefined, "Enter", "Space"]) {
    await trigger.click()
    const selected = page.getByRole("menuitemradio", { name: "Default", exact: true })
    await expect(selected).toHaveAttribute("aria-checked", "true")
    if (key) await selected.press(key)
    if (!key) await selected.click()
    await expect(page.getByRole("menuitemradio")).toHaveCount(0)
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(trigger).toBeFocused()
  }
  expect(updates).toHaveLength(0)
})

test("Web permission menu closes before a pending save completes", async ({ page }) => {
  await setup(page)
  const pending = Promise.withResolvers<void>()
  const requested = Promise.withResolvers<void>()
  await page.route(
    (url) => url.pathname === `/session/${fixture.sourceID}`,
    async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback()
      requested.resolve()
      await pending.promise
      await route.fulfill({
        json: {
          ...fixture.sessions.find((session) => session.id === fixture.sourceID),
          ...route.request().postDataJSON(),
        },
      })
    },
  )
  const trigger = page.locator('[data-action="prompt-permission"]')
  await trigger.click()
  await page.getByRole("menuitemradio", { name: "Plan mode", exact: true }).press("Enter")
  await requested.promise
  try {
    await expect(page.getByRole("menuitemradio")).toHaveCount(0)
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(trigger).toBeDisabled()
    await expect(trigger).toContainText("Default")
  } finally {
    pending.resolve()
  }
  await expect(trigger).toBeEnabled()
  await expect(trigger).toContainText("Plan mode")
  await trigger.click()
  await expect(page.getByRole("menuitemradio", { name: "Plan mode", exact: true })).toHaveAttribute(
    "aria-checked",
    "true",
  )
})

for (const width of [768, 800, 1024, 1279]) {
  test(`compact navigation preserves the file workbench at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await setup(page)
    if (width < 1024) await expect(page.locator(".web-navigation")).toBeHidden()
    if (width >= 1024) await expect(page.locator(".web-navigation")).toBeVisible()
    await page.locator("#stodex-titlebar-right").getByRole("button", { name: "All files", exact: true }).click()
    const panel = page.locator("#review-panel")
    await expect(panel).toBeVisible()
    const bounds = await panel.boundingBox()
    expect(bounds!.width).toBeGreaterThanOrEqual(280)
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width)
    const filter = panel.getByRole("combobox", { name: "Filter files", exact: true })
    await filter.click()
    await expect(filter).toBeFocused()
    await menu(page).click()
    if (width < 1024) {
      await expect(page.locator(".web-navigation")).toHaveAttribute("aria-modal", "true")
      await page.keyboard.press("Escape")
      await expect(page.locator(".web-navigation")).toBeHidden()
    }
    if (width >= 1024) await expect(page.locator(".web-session-sidebar")).toBeHidden()
    await expect(panel).toBeVisible()
  })
}
