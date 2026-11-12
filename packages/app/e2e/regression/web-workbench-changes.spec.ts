import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture, pageMessages } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

test("Changes only appears when opened and stays dismissed across browser tabs and reloads", async ({ page }) => {
  await mockStodexServer(page, { ...fixture, pageMessages })
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  }, fixture.serverKey)
  const url = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
  const bar = page.locator(".web-workbench-header")
  const changes = bar.locator('[role="tab"][data-value="review"]')
  const browser = bar.locator('[role="tab"][data-value^="browser:"]')
  await page.goto(url(fixture.sourceID))
  await page.locator('.web-session-header').getByRole("button", { name: "New tab", exact: true }).click()
  await expect(browser).toBeVisible()
  await expect(changes).toHaveCount(0)
  await browser.locator("..").getByRole("button", { name: "Close tab" }).click()
  await expect(bar).toBeHidden()
  await page.keyboard.press("Control+Shift+r")
  await expect(changes).toBeVisible()
  await page.locator('[data-action="workbench-add"]').click()
  await page.getByRole("menuitem", { name: /Browser/ }).click()
  await expect(browser).toHaveAttribute("aria-selected", "true")
  await expect(changes).toBeVisible()
  await changes.locator("..").getByRole("button", { name: "Close tab" }).click()
  await expect(browser).toHaveAttribute("aria-selected", "true")
  await expect(changes).toHaveCount(0)
  await page.reload()
  await expect(browser).toBeVisible()
  await expect(changes).toHaveCount(0)
  await page.goto(url(fixture.targetID))
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  await expect(bar).toBeHidden()
  await page.keyboard.press("Control+Shift+r")
  await expect(changes).toBeVisible()
  await changes.locator("..").getByRole("button", { name: "Close tab" }).click()
  await expect(bar).toBeHidden()
  await expect(page.locator('[data-action="open-workbench-tabs"]')).toHaveCount(0)
})
