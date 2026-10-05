import { expect, test } from "@playwright/test"
import { expectSessionTitle } from "../utils/waits"
import { fixture } from "./timeline/session-timeline-stress.fixture"
import {
  installStressSessionTabs,
  installTimelineSettings,
  mockStressTimeline,
  stressSessionHref,
} from "./timeline/timeline-test-helpers"

test.beforeEach(async ({ page }) => {
  await mockStressTimeline(page)
  await page.route(
    (url) => url.pathname === "/find/file",
    (route) => route.fulfill({ contentType: "application/json", body: "[]" }),
  )
  await installTimelineSettings(page)
  await installStressSessionTabs(page)
  await page.goto(stressSessionHref(fixture.sourceID))
  await expectSessionTitle(page, fixture.expected.sourceTitle)
  await page.keyboard.press("Control+Shift+P")
  await expect(page.getByRole("dialog")).toBeVisible()
})

test("command palette finds project sessions from the server session route", async ({ page }) => {
  const dialog = page.getByRole("dialog")
  await dialog.locator("input").first().fill(fixture.expected.targetTitle)
  const target = dialog.getByRole("option").filter({ hasText: fixture.expected.targetTitle })
  await expect(target).toBeVisible()
  await target.click()
  await expectSessionTitle(page, fixture.expected.targetTitle)
})

for (const key of ["Enter", "Escape", "ArrowDown", "ArrowUp"]) {
  test(`command palette preserves IME composition on ${key}`, async ({ page }) => {
    const dialog = page.getByRole("dialog")
    const active = dialog.locator('[role="option"][aria-selected="true"]')
    await expect(active).toHaveCount(1)
    const selected = await active.innerText()
    const url = page.url()
    await dialog
      .locator("input")
      .first()
      .dispatchEvent("keydown", { key, isComposing: true, bubbles: true, cancelable: true })
    await expect(dialog).toBeVisible()
    await expect(active).toHaveText(selected, { useInnerText: true })
    expect(page.url()).toBe(url)
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
  })
}
