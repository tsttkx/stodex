import { base64Encode } from "@stodex-ai/core/util/encode"
import { benchmark, expect } from "./benchmark"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "./timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

benchmark("notification disclosure on a production timeline", async ({ page, report }) => {
  await mockStodexServer(page, {
    sessions: [session()], directory: session().directory, project: fixture.project,
    provider: fixture.provider, pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: "idle" } },
  })
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  const result = "## Checks\n\n| Check | Result |\n| --- | --- |\n" +
    Array.from({ length: 80 }, (_, i) => `| Check ${i} | **Passed** |`).join("\n")
  const messages = [
    { type: "user", id: "msg_1000_user", text: "Review execution", time: { created: 1 } },
    ...Array.from({ length: 10 }, (_, i) => ({
      type: "user", id: `msg_monitor_${i}`, time: { created: i + 2 },
      text: `<task-notification><task-id>run_${i}</task-id><task-type>local_shell</task-type><status>completed</status><summary>Checks ${i} complete</summary><result>${result}</result></task-notification>`,
    })),
  ]
  await page.route((url) => url.pathname === `/api/session/${sessionID}/message`,
    (route) => route.fulfill({ json: { data: messages.toReversed(), cursor: {} } }))
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const notice = page.locator('[data-component="web-task-notification"]').last()
  const toggle = notice.locator('[data-action="notification-toggle"]')
  await expect(toggle).toBeVisible()
  const samples: number[] = []
  for (let i = 0; i < 5; i++) {
    const start = performance.now()
    await toggle.click()
    await expect(notice.locator('[data-slot="notification-detail"]')).toBeVisible()
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    samples.push(performance.now() - start)
    await toggle.click()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
  }
  report({ expandAndPaintMs: samples }, { notices: 10, tableRows: 80 })
})
