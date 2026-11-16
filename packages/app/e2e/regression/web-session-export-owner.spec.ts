import { readFile } from "node:fs/promises"
import { expect, test, type Page } from "@playwright/test"
import type { Session } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  assistantMessage,
  session,
  sessionID,
  textPart,
  userMessage,
  userText,
} from "../performance/timeline-stability/fixture"

const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
const boundary = "msg_export_owner_boundary"
const removed = "prt_export_owner_002_removed"

test("export excludes frozen and legacy partial-revert parts from preview and downloaded history", async ({ page }) => {
  const saved = session()
  const state = await setup(page, saved)
  for (const revert of [
    { messageID: boundary, messageIDs: [], partIDs: [removed] },
    { messageID: boundary, partID: removed },
  ]) {
    saved.revert = revert
    await page.goto(href(saved.id))
    const dialog = await command(page, "/export partial.txt", "web-export")
    const expected = "User:\nVisible user\n\nAssistant:\nRetained answer"
    await expect(dialog.locator("pre")).toHaveText(expected)
    const downloading = page.waitForEvent("download")
    await dialog.getByRole("button", { name: "Download text file", exact: true }).click()
    const path = await (await downloading).path()
    expect(path).not.toBeNull()
    expect(await readFile(path!, "utf8")).toBe(expected)
    await page.keyboard.press("Escape")
    await expect(dialog).not.toBeVisible()
  }
  expect(state.writes).toEqual([])
})

test("add-dir pending grant cannot write project permissions or close another session's dialog", async ({ page }) => {
  const saved = session({ metadata: { permissionMode: "plan" } })
  const other = session({ id: "ses_export_owner_other", title: "Other session" })
  const state = await setup(page, saved, other)
  const gate = Promise.withResolvers<void>()
  const grants: Partial<Session>[] = []
  const projectRequests: string[] = []
  await page.route(
    (url) => url.pathname === `/session/${saved.id}`,
    async (route) => {
      if (route.request().method() !== "PATCH") return route.fulfill({ json: saved })
      const update: Partial<Session> = route.request().postDataJSON()
      grants.push(update)
      await gate.promise
      Object.assign(saved, update)
      return route.fulfill({ json: saved })
    },
  )
  await page.route(
    (url) => url.pathname === "/config/permission-source/projectSettings",
    (route) => {
      projectRequests.push(route.request().method())
      return route.fulfill({ json: { permission: {} } })
    },
  )
  await page.goto(href(other.id))
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  await page
    .locator(`[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(saved.id)}"]`)
    .click()
  await expect(page).toHaveURL(href(saved.id))
  const dialog = await command(page, "/add-dir D:/Allowed-owner", "web-add-directory")
  await dialog.getByRole("checkbox", { name: "Also remember for this project" }).check()
  await dialog.getByRole("button", { name: "Allow for this session" }).click()
  await expect.poll(() => grants.length).toBe(1)
  try {
    // Browser Back changes the live route without destroying the pending request's JS context.
    await page.goBack()
    await expect(page).toHaveURL(href(other.id))
    await expect(dialog).not.toBeVisible()
    const current = await command(page, "/export", "web-export")
    const completed = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/session/${saved.id}` && response.request().method() === "PATCH",
    )
    gate.resolve()
    await (await completed).finished()
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    await expect(current).toBeVisible()
    await expect(page).toHaveURL(href(other.id))
    expect(projectRequests).toEqual([])
    expect(grants).toHaveLength(1)
    expect(saved.permission).toContainEqual({
      permission: "external_directory",
      pattern: "D:/Allowed-owner/*",
      action: "allow",
    })
    expect(other.permission ?? []).not.toContainEqual({
      permission: "external_directory",
      pattern: "D:/Allowed-owner/*",
      action: "allow",
    })
    expect(state.writes).toEqual([`PATCH /session/${saved.id}`])
  } finally {
    gate.resolve()
  }
})

async function setup(page: Page, saved: Session, other?: Session) {
  const sessions = other ? [saved, other] : [saved]
  const writes: string[] = []
  await mockStodexServer(page, {
    directory: saved.directory,
    project: { ...fixture.project, icon: { color: "purple" } },
    provider: fixture.provider,
    sessions,
    pageMessages: (id) => ({
      items:
        id !== sessionID
          ? []
          : [
              userMessage([userText("Visible user")]),
              assistantMessage(
                [textPart("prt_export_owner_001_retained", "Retained answer"), textPart(removed, "Rolled back secret")],
                { id: boundary },
              ),
            ],
    }),
    fileList: () => [],
  })
  page.on("request", (request) => {
    if (!["POST", "PATCH", "PUT", "DELETE"].includes(request.method())) return
    const path = new URL(request.url()).pathname
    if (path.endsWith("/runtime/open") || /^\/web\/session\/[^/]+\/connect$/.test(path)) return
    writes.push(`${request.method()} ${path}`)
  })
  await page.addInitScript(
    ({ server, ids }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify(ids.map((id) => ({ type: "session", server, sessionId: id }))),
      )
    },
    { server: fixture.serverKey, ids: sessions.map((item) => item.id) },
  )
  return { writes }
}

async function command(page: Page, value: string, panel: string) {
  const editor = page.locator('[data-component="prompt-input"]')
  await expect(editor).toBeVisible()
  await editor.fill(value)
  await editor.press("Enter")
  const dialog = page.locator(`[data-component="${panel}"]`)
  await expect(dialog).toBeVisible()
  return dialog
}
