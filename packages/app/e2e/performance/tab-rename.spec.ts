import { expect, test } from "@playwright/test"
import { expectSessionTitle } from "../utils/waits"
import { fixture } from "./timeline/session-timeline-stress.fixture"
import {
  installStressSessionTabs,
  installTimelineSettings,
  mockStressTimeline,
  stressSessionHref,
} from "./timeline/timeline-test-helpers"

for (const key of ["Enter", "Escape"]) {
  test(`session tab rename preserves IME ${key}`, async ({ page }) => {
    await mockStressTimeline(page)
    const updates: unknown[] = []
    await page.route(
      (url) => url.pathname === `/session/${fixture.sourceID}`,
      (route) => {
        if (route.request().method() !== "PATCH") return route.fallback()
        updates.push(route.request().postDataJSON())
        return route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({
            ...fixture.sessions.find((session) => session.id === fixture.sourceID),
            title: "中文标题",
          }),
        })
      },
    )
    await installTimelineSettings(page)
    await installStressSessionTabs(page)
    await page.goto(stressSessionHref(fixture.sourceID))
    await expectSessionTitle(page, fixture.expected.sourceTitle)
    const tab = page.locator('[data-titlebar-tab][data-active="true"]')
    const title = tab.locator("[data-titlebar-tab-title]")
    await title.dblclick()
    await expect(title).toHaveAttribute("contenteditable", "true")
    await title.fill("中文标题")
    await title.dispatchEvent("keydown", { key, isComposing: true, bubbles: true, cancelable: true })
    await expect(title).toHaveAttribute("contenteditable", "true")
    await expect(title).toHaveText("中文标题")
    expect(updates).toEqual([])
    await title.press(key)
    await expect(title).not.toHaveAttribute("contenteditable", "true")
    if (key === "Escape") {
      await expect(title).toHaveText(fixture.expected.sourceTitle)
      expect(updates).toEqual([])
      return
    }
    await expect.poll(() => updates).toEqual([{ title: "中文标题" }])
    await expect(title).toHaveText("中文标题")
  })
}
