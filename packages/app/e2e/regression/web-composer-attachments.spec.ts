import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

for (const width of [1440, 390]) {
  test(`composer attachment cards preserve pasted files and keyboard removal at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await mockStodexServer(page, {
      sessions: [session()],
      directory: session().directory,
      project: fixture.project,
      provider: fixture.provider,
      pageMessages: () => ({ items: [] }),
    })
    await page.addInitScript(() => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    })
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const composer = page.locator('[data-component="prompt-input"]')
    await composer.fill("Keep this draft")
    // Exercise the browser clipboard event consumed by the real attachment handler.
    await composer.evaluate((element) => {
      const clipboard = new DataTransfer()
      clipboard.items.add(new File(["# Markdown\nPASTE-CONTENT-OK"], "test.md", { type: "text/markdown" }))
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }))
    })
    const card = page.locator('[data-component="prompt-attachment"]')
    await expect(card).toHaveCount(1)
    await expect(card).toContainText("test.md")
    await expect(composer).toHaveText("Keep this draft")
    const box = await card.boundingBox()
    expect(box?.width).toBe(160)
    expect(box?.height).toBe(122)
    await expect.poll(() => page.locator("body").evaluate((element) => element.scrollWidth <= innerWidth)).toBe(true)
    await page.reload()
    await expect(card).toHaveCount(1)
    await expect(card).toContainText("test.md")
    await expect(composer).toHaveText("Keep this draft")
    const remove = card.getByRole("button", { name: "Remove attachment: test.md", exact: true })
    await remove.focus()
    await expect(remove).toBeFocused()
    await expect(remove).toHaveCSS("opacity", "1")
    await remove.press("Enter")
    await expect(card).toHaveCount(0)
    await expect(composer).toHaveText("Keep this draft")
  })
}
