import { expect, test } from "@playwright/test"
import { startChromeTrace } from "../chrome-trace"
import { setupTimeline, session, sessionID } from "../timeline-stability/fixture"

test("Web sidebar drag and project expansion retain the conversation", async ({ page }, info) => {
  await setupTimeline(page, {
    viewport: { width: 1920, height: 1000 },
    seedHistory: true,
    sessions: [
      session(),
      ...Array.from({ length: 63 }, (_, index) =>
        session({
          id: `ses_resize_${index}`,
          title: `Sidebar project task ${index}`,
          directory: `D:/SidebarPerformance/project-${index % 8}`,
        }),
      ),
    ],
  })
  const timeline = page.locator('[data-component="session-timeline"]').first()
  await expect(timeline).toBeVisible()
  const mounted = await timeline.elementHandle()
  const stop = await startChromeTrace(page, info.title)
  const handle = page.locator('.web-navigation [role="separator"]')
  for (const width of [470, 250, 450, 280]) {
    const box = await handle.boundingBox()
    if (!box) throw new Error("Sidebar resize separator is unavailable")
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(width, box.y + box.height / 2, { steps: 60 })
    await page.mouse.up()
  }
  await page.locator('[data-action="history-projects"]').click()
  const directories = page.locator('[data-action="history-directory-toggle"]')
  await expect(directories).toHaveCount(9)
  for (let index = 0; index < 8; index++) {
    await directories.nth(index).click()
    await directories.nth(index).hover()
    await directories.nth(index).click()
  }
  expect(await mounted!.evaluate((element) => element.isConnected)).toBe(true)
  await expect(page).toHaveURL(new RegExp(sessionID))
  const trace = await stop?.()
  if (trace) await info.attach("Chrome trace", { path: trace, contentType: "application/json" })
})
