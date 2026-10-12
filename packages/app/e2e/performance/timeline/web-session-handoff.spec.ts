import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { mockStodexServer } from "../../utils/mock-server"
import { fixture } from "../../smoke/session-timeline.fixture"
import { session, project, userMessage, assistantMessage } from "../timeline-stability/fixture"

test("measures history loading during a delayed session connection", async ({ page }, info) => {
  await mockStodexServer(page, {
    provider: fixture.provider,
    directory: session().directory,
    project: project(),
    sessions: [session()],
    pageMessages: () => ({ items: [userMessage(), assistantMessage()] }),
  })
  let connecting = 0
  let history = 0
  page.on("request", (request) => {
    if (request.url().includes(`/session/${session().id}/message`) && !history) history = Date.now()
  })
  await page.route("**/web/session/*/connect", async (route) => {
    connecting = Date.now()
    await new Promise((resolve) => setTimeout(resolve, 1200))
    await route.fulfill({ json: { connection: null } })
  })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${session().id}`)
  await expect(page.locator('[data-component="session-timeline"]')).toBeVisible()
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  expect(history).toBeGreaterThan(0)
  const result = { connectionDelayMs: 1200, historyRequestAfterConnectionStartMs: history - connecting }
  console.log(JSON.stringify(result))
  await info.attach("handoff-timing", { body: JSON.stringify(result), contentType: "application/json" })
  if (process.env.STODEX_HANDOFF_PARALLEL === "1")
    expect(result.historyRequestAfterConnectionStartMs).toBeLessThan(1000)
})
