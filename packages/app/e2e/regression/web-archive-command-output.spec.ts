import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID, userMessage, assistantMessage, textPart } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

test("archived search opens a chat, rename retains its transcript and restore refreshes history", async ({ page }) => {
  const archived = { ...session(), title: "Archived proof", time: { ...session().time, archived: 123 } }
  const transport = await installSseTransport(page, { server: fixture.serverKey })
  await mockStodexServer(page, {
    sessions: [archived],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({
      items: [userMessage(), assistantMessage([textPart("prt_proof", "Archive transcript proof")])],
    }),
  })
  const updates: unknown[] = []
  await page.route(
    (url) => url.pathname === `/session/${sessionID}`,
    async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback()
      const body = route.request().postDataJSON()
      updates.push(body)
      if (body.time) archived.time.archived = body.time.archived
      if (body.title) archived.title = body.title
      await route.fulfill({ json: archived })
      await transport.send({
        directory: session().directory,
        payload: { type: "session.updated", properties: { info: archived } },
      })
    },
  )
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(page.getByText("Archive transcript proof", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Search sessions", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("link", { name: /Archived proof/ })).toHaveCount(0)
  await dialog.getByRole("tab", { name: "Chats", exact: true }).click()
  await dialog.getByRole("checkbox", { name: "Archived chats", exact: true }).check()
  await dialog.getByRole("link", { name: /Archived proof/ }).click()
  await page
    .locator('[data-component="web-session-header"]')
    .getByRole("button", { name: "More options", exact: true })
    .click()
  await page.getByRole("menuitem", { name: /^Rename/ }).click()
  const rename = page.getByRole("dialog")
  await rename.locator("input").fill("Archived renamed proof")
  await rename.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByText("Archive transcript proof", { exact: true })).toBeVisible()
  await expect(page).toHaveTitle("Archived renamed proof")
  await page
    .locator('[data-component="web-session-header"]')
    .getByRole("button", { name: "More options", exact: true })
    .click()
  await page.getByRole("menuitem", { name: /^Restore chat/ }).click()
  await expect.poll(() => updates).toContainEqual({ time: { archived: 0 } })
  await expect(page.getByText("Archive transcript proof", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Search sessions", exact: true }).click()
  await expect(page.getByRole("dialog").getByRole("link", { name: /Archived renamed proof/ })).toBeVisible()
})

test("local command output retains line breaks and exact clipboard content", async ({ page }) => {
  const output =
    "Total cost: $0.0000\nTotal duration (API): 0s\nTotal duration (wall): 15s\nUsage: No model usage recorded"
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({
      items: [
        userMessage(),
        assistantMessage([{ ...textPart("prt_command", output), metadata: { localCommandOutput: true } }]),
      ],
    }),
  })
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const part = page.locator('[data-timeline-part-id="prt_command"]')
  const paragraph = part.locator("p")
  await expect(paragraph).toHaveCSS("white-space", "pre-wrap")
  await expect(paragraph).toHaveText(output)
  const dimensions = await paragraph.evaluate((node) => ({
    height: node.getBoundingClientRect().height,
    line: parseFloat(getComputedStyle(node).lineHeight),
  }))
  expect(dimensions.height).toBeGreaterThanOrEqual(dimensions.line * 4 - 1)
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  const footer = page.locator(".web-response-footer").last()
  await footer.hover()
  await footer.getByRole("button", { name: "Copy response", exact: true }).click()
  // Windows clipboard converts LF to CRLF; the logical text must be unchanged.
  await expect
    .poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replaceAll("\r\n", "\n")))
    .toBe(output)
})
