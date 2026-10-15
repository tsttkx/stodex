import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { assistantMessage, session, sessionID, textPart, userMessage } from "../performance/timeline-stability/fixture"

const previousID = "ses_previous_basic_commands"
const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`

async function setup(page: Page) {
  const writes: string[] = []
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname
    if (
      request.method() === "DELETE" ||
      (request.method() === "POST" && (path === "/session" || /\/(prompt|prompt_async|command|fork)$/.test(path)))
    )
      writes.push(`${request.method()} ${path}`)
  })
  await mockStodexServer(page, {
    sessions: [
      session({ title: "Current saved conversation" }),
      session({ id: previousID, title: "Earlier saved conversation" }),
    ],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: (id) => ({
      items: [
        userMessage(),
        assistantMessage([
          textPart("prt_answer", id === previousID ? "Earlier durable answer" : "Current durable answer"),
        ]),
      ].map((message) => ({
        ...message,
        info: { ...message.info, sessionID: id },
        parts: message.parts.map((part) => ({ ...part, sessionID: id })),
      })),
    }),
    sessionStatus: { [sessionID]: { type: "idle" }, [previousID]: { type: "idle" } },
  })
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  await page.goto(href(sessionID))
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Current durable answer")
  return writes
}

async function submit(page: Page, command: string, action: "Send" | "Enter") {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill(`/${command}`)
  await expect(editor).toHaveText(`/${command}`)
  if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
  if (action === "Enter") await editor.press("Enter")
}

for (const action of ["Send", "Enter"] as const) {
  for (const command of ["clear", "reset", "new"]) {
    test(`/${command} through ${action} opens only a draft and preserves old history`, async ({ page }) => {
      const writes = await setup(page)
      await submit(page, command, action)
      await expect(page).toHaveURL(/\/new-session\?draftId=/)
      expect(writes).toEqual([])
      await page.goto(href(sessionID))
      await expect(page.locator('[data-component="session-timeline"]')).toContainText("Current durable answer")
      expect(writes).toEqual([])
    })
  }
  for (const command of ["config", "settings"]) {
    test(`/${command} through ${action} opens existing settings without model admission`, async ({ page }) => {
      const writes = await setup(page)
      await submit(page, command, action)
      await expect(page.getByRole("dialog").getByRole("tab", { name: "General", exact: true })).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(page.locator('[data-component="prompt-input"]')).toHaveText("")
      await expect(page.locator('[data-component="session-timeline"]')).toContainText("Current durable answer")
      expect(writes).toEqual([])
    })
  }
  for (const command of ["resume", "sessions", "continue"]) {
    test(`/${command} through ${action} lists and restores an existing session ID`, async ({ page }) => {
      const writes = await setup(page)
      await submit(page, command, action)
      const dialog = page.getByRole("dialog")
      const option = dialog.getByRole("option", { name: /Earlier saved conversation/ })
      await expect(option).toBeVisible()
      const search = dialog.getByPlaceholder("Search sessions", { exact: true })
      await search.fill("Earlier saved")
      await expect(dialog.getByRole("option")).toHaveCount(1)
      if (action === "Send") await option.click()
      if (action === "Enter") await search.press("Enter")
      await expect(page).toHaveURL(new RegExp(`/session/${previousID}$`))
      await expect(page.locator('[data-component="session-timeline"]')).toContainText("Earlier durable answer")
      expect(writes).toEqual([])
    })
  }
  test(`/help through ${action} exposes actual supported commands without inserting a model message`, async ({
    page,
  }) => {
    const writes = await setup(page)
    await submit(page, "help", action)
    const search = page.getByRole("textbox", { name: "Commands", exact: true })
    await expect(search).toBeVisible()
    await expect(search).toBeFocused()
    await expect(page.locator('[data-slash-id="web.skills"]')).toHaveCount(1)
    await expect(page.locator('[data-slash-id="mcp.toggle"]')).toHaveCount(1)
    await expect(page.locator('[data-slash-id="session.resume.resume"]')).toHaveCount(1)
    await search.fill("settings")
    // /settings is an alias of the canonical /config entry in the Web catalog.
    const settings = page.locator('[data-slash-id="settings.slash.config"]')
    await expect(settings).toBeVisible()
    await settings.click()
    await expect(page.getByRole("dialog").getByRole("tab", { name: "General", exact: true })).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(page.locator('[data-component="prompt-input"]')).toHaveText("")
    expect(writes).toEqual([])
  })
}
