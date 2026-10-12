import { expect, test } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { session } from "../performance/timeline-stability/fixture"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

for (const input of [
  { message: "Provider turn interrupted", stopped: true },
  { message: "Provider connection interrupted by timeout", stopped: false },
]) {
  test(`native ${input.stopped ? "Stop remains Interrupted" : "provider failure remains an error"} through SSE and reload`, async ({
    page,
  }) => {
    const saved = session({
      id: "ses_stream_interruption",
      directory: fixture.directory,
      title: "Stream interruption regression",
    })
    const user: SessionMessage = {
      id: "msg_1000_interruption_user",
      type: "user",
      text: "Explain the partial result",
      time: { created: 1 },
    }
    const assistant: SessionMessage = {
      id: "msg_1001_interruption_reply",
      type: "assistant",
      agent: "general",
      model: { providerID: "stodex", id: "claude-opus-4-6" },
      time: { created: 2 },
      content: [{ id: "txt-0", type: "text", text: "Partial result preserved." }],
    }
    const state = { finished: false, interrupts: 0 }
    const refresh = Promise.withResolvers<void>()
    await mockStodexServer(page, {
      directory: fixture.directory,
      project: { id: saved.projectID, worktree: fixture.directory, sandboxes: [], time: { created: 1 } },
      provider: fixture.provider,
      sessions: [saved],
      pageMessages: () => ({ items: [] }),
      sessionStatus: {},
    })
    await page.route(
      (url) => url.pathname === `/api/session/${saved.id}/message`,
      async (route) => {
        if (state.finished) await refresh.promise
        return route.fulfill({
          json: {
            data: [
              state.finished
                ? {
                    ...assistant,
                    time: { created: 2, completed: 4 },
                    finish: "error",
                    error: { type: "unknown", message: input.message },
                  }
                : assistant,
              user,
            ],
            cursor: {},
          },
        })
      },
    )
    await page.route(
      (url) => url.pathname === `/api/session/${saved.id}/interrupt`,
      (route) => {
        state.interrupts++
        return route.fulfill({ json: {} })
      },
    )
    await page.addInitScript(() => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    })
    const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${saved.id}`)
    const timeline = page.locator('[data-component="session-timeline"]')
    await expect(timeline).toContainText("Partial result preserved.")
    await transport.waitForConnection()
    await transport.send({
      directory: fixture.directory,
      payload: { type: "session.status", properties: { sessionID: saved.id, status: { type: "busy" } } },
    })
    if (input.stopped) {
      await page.getByRole("button", { name: "Stop", exact: true }).click()
      await expect.poll(() => state.interrupts).toBe(1)
    }
    state.finished = true
    try {
      await transport.send({
        directory: fixture.directory,
        payload: {
          type: "session.next.step.failed",
          properties: {
            sessionID: saved.id,
            assistantMessageID: assistant.id,
            timestamp: 4,
            error: { type: "unknown", message: input.message },
          },
        },
      })
      await transport.send({
        directory: fixture.directory,
        payload: { type: "session.status", properties: { sessionID: saved.id, status: { type: "idle" } } },
      })
      const inspect = async () => {
        await expect(timeline).toContainText("Partial result preserved.")
        await expect(timeline.locator('[data-timeline-row="Error"]')).toHaveCount(input.stopped ? 0 : 1)
        if (input.stopped)
          await expect(timeline.locator('[data-timeline-row="TurnDivider"]')).toHaveText("Interrupted")
        if (!input.stopped) {
          await expect(timeline.locator('[data-timeline-row="Error"]')).toContainText(input.message)
          await expect(timeline.locator('[data-timeline-row="TurnDivider"]')).toHaveCount(0)
        }
      }
      // Hold the refresh response until the streamed event itself is verified.
      await inspect()
      refresh.resolve()
      await page.reload()
      await inspect()
      expect(state.interrupts).toBe(input.stopped ? 1 : 0)
    } finally {
      refresh.resolve()
    }
  })
}
