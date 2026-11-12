import { benchmark, expect } from "../benchmark"
import { session, setupTimeline } from "../timeline-stability/fixture"

benchmark("expands projects and their sessions in a populated sidebar", async ({ page, report }) => {
  const projects = 24
  const sessions = [session(), ...Array.from({ length: projects * 12 }, (_, index) =>
    session({ id: `ses_expand_${index}`, directory: `D:/projects/folder-${index % projects}`, title: `Saved conversation ${index}` }),
  )]
  await setupTimeline(page, { sessions, viewport: { width: 1305, height: 780 } })
  await expect(page.locator(".web-history-recent .web-history-row")).toHaveCount(sessions.length)
  const projectsButton = page.locator('[data-action="history-projects"]')
  const folder = page.locator('[data-directory="d:/projects/folder-0"]')
  const folderButton = folder.locator('[data-action="history-directory-toggle"]')
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Performance.enable")
  const results = []
  for (const [name, button] of [
    ["first project list", projectsButton], ["first folder", folderButton], ["collapse folder", folderButton],
    ["reopen folder", folderButton], ["collapse project list", projectsButton], ["reopen project list", projectsButton],
  ] as const) {
    await expect(button).toBeVisible()
    const before = (await cdp.send("Performance.getMetrics")).metrics
    const timing = await button.evaluate((element) => new Promise<{ firstFrameMs: number; maxMs: number; over33Ms: number }>((resolve) => {
      requestAnimationFrame((start) => {
        const times: number[] = []
        let previous = start
        ;(element as HTMLButtonElement).click()
        const tick = (now: number) => {
          times.push(now - previous)
          previous = now
          if (now - start < 320) return void requestAnimationFrame(tick)
          resolve({ firstFrameMs: times[0], maxMs: Math.max(...times), over33Ms: times.filter((ms) => ms > 33.5).length })
        }
        requestAnimationFrame(tick)
      })
    }))
    const after = (await cdp.send("Performance.getMetrics")).metrics
    const layouts = (metrics: typeof after) => metrics.find((m) => m.name === "LayoutCount")!.value
    results.push({ name, ...timing, layouts: layouts(after) - layouts(before) })
  }
  await expect(folderButton).toHaveAttribute("aria-expanded", "true")
  await expect(folder.locator(".web-history-row")).toHaveCount(5)
  report({ results }, { sessions: sessions.length, projects })
})
