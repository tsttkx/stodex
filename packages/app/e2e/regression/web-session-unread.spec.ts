import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { project, session } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

test("new assistant messages mark inactive sessions and projects unread until opened, preserving busy indicators", async ({
  page,
}) => {
  const first = session()
  const second = session({ id: "ses_unread_second", title: "Background conversation" })
  await page.setViewportSize({ width: 1440, height: 960 })
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  await mockStodexServer(page, {
    provider: fixture.provider,
    directory: first.directory,
    project: project(),
    sessions: [first, second],
    pageMessages: () => ({ items: [] }),
  })
  const stream = await installSseTransport<{
    directory: string
    payload: { type: string; properties: Record<string, unknown> }
  }>(page, { server: fixture.serverKey })
  const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
  await page.goto(href(first.id))
  await stream.waitForConnection()
  const row = (id: string) =>
    page
      .locator(".web-history-row")
      .filter({ has: page.locator(`a[href$="/session/${id}"]`) })
      .first()
  const message = (id: string, messageID: string) =>
    stream.send({
      directory: first.directory,
      payload: {
        type: "session.next.text.delta",
        properties: {
          sessionID: id,
          assistantMessageID: messageID,
          partID: `${messageID}_text`,
          delta: "New answer",
          timestamp: Date.now(),
        },
      },
    })
  await expect(row(second.id)).toBeVisible()
  await message(second.id, "msg_unread_1")
  await expect(row(second.id).locator(".web-unread-dot")).toBeVisible()
  await expect(page.locator(".web-projects-toggle .web-unread-dot")).toBeVisible()
  await stream.send({
    directory: first.directory,
    payload: { type: "session.status", properties: { sessionID: second.id, status: { type: "busy" } } },
  })
  await expect(row(second.id).locator(".web-running-ring")).toBeVisible()
  await expect(row(second.id).locator(".web-unread-dot")).toBeVisible()
  await page.locator(".web-projects-toggle").click()
  await expect(page.locator('[data-action="history-directory-toggle"] .web-unread-dot').first()).toBeVisible()
  await page.locator(".web-projects-toggle").click()
  await page.screenshot({ path: ".tmp/session-unread-running.png" })
  await message(first.id, "msg_read_current")
  await expect(row(first.id).locator(".web-unread-dot")).toHaveCount(0)
  await page.reload()
  await stream.waitForConnection()
  await expect(row(second.id).locator(".web-unread-dot")).toBeVisible()
  await row(second.id).locator("a").click()
  await expect(page).toHaveURL(href(second.id))
  await expect(row(second.id).locator(".web-unread-dot")).toHaveCount(0)
  await expect(page.locator(".web-projects-toggle .web-unread-dot")).toHaveCount(0)
  await row(first.id).locator("a").click()
  await message(second.id, "msg_unread_1")
  await expect(row(second.id).locator(".web-unread-dot")).toHaveCount(0)
  await message(second.id, "msg_unread_2")
  await expect(row(second.id).locator(".web-unread-dot")).toBeVisible()
  await page.screenshot({ path: ".tmp/session-unread-dots.png" })
})
