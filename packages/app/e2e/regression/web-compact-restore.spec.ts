import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { session, sessionID } from "../performance/timeline-stability/fixture"

test("native compaction boundary survives refresh and a subsequent turn", async ({ page }) => {
  const messages = [
    { id: "msg_001", type: "user", text: "Remember ORCHID 372", time: { created: 1 } },
    {
      id: "msg_002",
      type: "assistant",
      agent: "general",
      model: { providerID: "local", id: "test" },
      time: { created: 2, completed: 3 },
      content: [{ id: "text_002", type: "text", text: "Remembered." }],
      finish: "stop",
    },
    { id: "msg_003", type: "compaction", reason: "manual", summary: "Remember ORCHID 372", time: { created: 4 } },
  ]
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
  })
  await page.route(`**/api/session/${sessionID}/message?*`, (route) =>
    route.fulfill({ json: { data: messages.toReversed(), cursor: {} } }),
  )
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const boundary = page.locator(".web-compaction-notice")
  await expect(boundary).toHaveCount(1)
  await expect(boundary).toBeVisible()
  await page.reload()
  await expect(boundary).toBeVisible()
  messages.push({ id: "msg_004", type: "user", text: "What was the marker?", time: { created: 5 } })
  await page.reload()
  await expect(boundary).toBeVisible()
  await expect(page.getByText("What was the marker?", { exact: true })).toBeVisible()
})
