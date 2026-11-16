import { expect, test } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { project, session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

for (const action of ["Send", "Enter"] as const) {
  test(`/branch ${action} refreshes copied history after an overlapping sidebar navigation without stealing navigation`, async ({
    page,
  }) => {
    const source = session()
    const child = session({ id: "ses_branch_overlapping_prefetch", title: "Branch being copied" })
    const sessions = [source]
    const gates = {
      allocated: Promise.withResolvers<void>(),
      copy: Promise.withResolvers<void>(),
      partial: Promise.withResolvers<void>(),
    }
    const state = { copied: false, partialRequested: false, copiedReads: 0, writes: [] as string[] }
    const marker = "COPIED_BRANCH_HISTORY_AFTER_PREFETCH"
    const messages: SessionMessage[] = [
      {
        id: "msg_branch_source_001",
        type: "user",
        text: "Remember the branch marker",
        time: { created: 1700000000000 },
      },
      {
        id: "msg_branch_source_002",
        type: "assistant",
        agent: "build",
        model: { providerID: "stodex", id: "claude-opus-4-6" },
        time: { created: 1700000001000, completed: 1700000002000 },
        finish: "stop",
        content: [{ id: "prt_branch_answer", type: "text", text: marker }],
      },
    ]
    const copiedMessages = messages.map((message) => ({ ...message, id: `${message.id}_${child.id}` }))
    const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
    await mockStodexServer(page, {
      sessions,
      directory: source.directory,
      project: { ...project(), icon: { color: "purple" } },
      provider: fixture.provider,
      pageMessages: () => ({ items: [] }),
      sessionStatus: { [sessionID]: { type: "idle" } },
    })
    await page.route(/\/api\/session\/[^/]+\/message(?:\?.*)?$/, async (route) => {
      const id = new URL(route.request().url()).pathname.split("/")[3]
      if (id === sessionID) return route.fulfill({ json: { data: messages.toReversed(), cursor: {} } })
      if (id !== child.id) return route.fallback()
      const copied = state.copied
      if (!copied) {
        state.partialRequested = true
        await gates.partial.promise
      }
      if (copied) state.copiedReads++
      return route.fulfill({
        json: { data: copied ? copiedMessages.toReversed() : copiedMessages.slice(0, 1), cursor: {} },
      })
    })
    await page.route(new RegExp(`/session/${sessionID}/fork(?:\\?.*)?$`), async (route) => {
      state.writes.push(new URL(route.request().url()).pathname)
      sessions.push(child)
      // The first copied user message makes the child a real history entry.
      // Home can prefetch this partial transcript while the copy is completing.
      gates.allocated.resolve()
      await transport.send({
        directory: source.directory,
        payload: { type: "session.created", properties: { info: child } },
      })
      await gates.copy.promise
      state.copied = true
      await route.fulfill({ json: child })
    })
    await page.route(new RegExp(`/session/${child.id}(?:\\?.*)?$`), async (route) => {
      if (route.request().method() === "GET") {
        await gates.allocated.promise
        return route.fulfill({ json: child })
      }
      if (route.request().method() !== "PATCH") return route.fallback()
      state.writes.push(new URL(route.request().url()).pathname)
      Object.assign(child, route.request().postDataJSON())
      await route.fulfill({ json: child })
    })
    await page.addInitScript(
      ({ server, directory, sourceID }) => {
        localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
        localStorage.setItem(
          "stodex.window.browser.dat:tabs",
          JSON.stringify([{ type: "session", server, sessionId: sourceID }]),
        )
        localStorage.setItem(
          "stodex.global.dat:server",
          JSON.stringify({
            list: [server],
            projects: {
              local: [{ worktree: directory, expanded: true }],
              [server]: [{ worktree: directory, expanded: true }],
            },
            lastProject: { local: directory, [server]: directory },
          }),
        )
      },
      { server: fixture.serverKey, directory: source.directory, sourceID: source.id },
    )
    try {
      const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
      await page.goto(href(sessionID))
      await transport.waitForConnection()
      await expect(page.locator('[data-component="session-timeline"]')).toContainText(marker)
      const editor = page.locator('[data-component="prompt-input"]')
      await editor.fill("/branch")
      await expect(page.locator('[data-action="prompt-submit"]')).toBeEnabled()
      if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
      if (action === "Enter") await editor.press("Enter")
      await gates.allocated.promise
      const childLink = page
        .locator(
          `[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(child.id)}"]`,
        )
        .first()
      await childLink.click()
      await expect.poll(() => state.partialRequested).toBe(true)
      await page.locator(".web-brand").click()
      await expect(page).toHaveURL(/\/new-session(?:\?|$)/)
      await expect.poll(() => state.partialRequested).toBe(true)
      const renamed = page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" && new URL(response.url()).pathname === `/session/${child.id}`,
      )
      gates.copy.resolve()
      expect((await renamed).ok()).toBe(true)
      await expect(page).toHaveURL(/\/new-session(?:\?|$)/)
      gates.partial.resolve()
      await expect(page).toHaveURL(/\/new-session(?:\?|$)/)
      await childLink.click()
      await expect(page).toHaveURL(href(child.id))
      await expect(page.locator('[data-component="session-timeline"]')).toContainText(marker)
      expect(state.copiedReads).toBeGreaterThan(0)
      expect(state.writes).toEqual([`/session/${sessionID}/fork`, `/session/${child.id}`])
    } finally {
      gates.allocated.resolve()
      gates.copy.resolve()
      gates.partial.resolve()
    }
  })
}
