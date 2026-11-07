import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, project } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

for (const failure of ["none", "connection", "prompt"] as const) {
  test(`first draft message waits for its owner, survives handoff and handles ${failure} failure`, async ({ page }) => {
    test.setTimeout(90_000)
    const previous = session()
    const created = session({ id: "ses_first_handoff", title: "New session", directory: "D:/new-task" })
    const target = `http://localhost:${new URL(fixture.serverKey).port}`
    const records = [previous]
    const gate = Promise.withResolvers<void>()
    const toolsReady = Promise.withResolvers<void>()
    let toolConnections = 0
    const writes: { origin: string; path: string; body: Record<string, unknown> }[] = []
    page.on("pageerror", (error) => console.log("FIRST SEND PAGE ERROR", error.message))
    let message: { id: string; type: "user"; text: string; time: { created: number } } | undefined
    let connectionFailed = failure === "connection"
    await mockStodexServer(page, {
      provider: {
        ...fixture.provider,
        all: fixture.provider.all.map((provider) => ({
          ...provider,
          models: Object.fromEntries(
            Object.entries(provider.models).map(([id, model]) => [
              id,
              {
                ...model,
                variants: { high: {} },
              },
            ]),
          ),
        })),
      },
      directory: previous.directory,
      project: project(),
      sessions: records,
      pageMessages: () => ({ items: [] }),
    })
    const stream = await installSseTransport(page, { server: fixture.serverKey })
    await page.route(
      (url) => url.origin === target && url.pathname === "/mcp",
      async (route) => {
        toolConnections++
        await toolsReady.promise
        await route.fulfill({ json: {} })
      },
    )
    await page.route("**/session/status**", (route) =>
      route.fulfill({ json: message ? { [created.id]: { type: "busy" } } : {} }),
    )
    await page.route("**/session", (route) => {
      if (route.request().method() !== "POST") return route.fallback()
      const directory =
        new URL(route.request().url()).searchParams.get("directory") ?? route.request().headers()["x-stodex-directory"]
      created.directory = directory ? decodeURIComponent(directory) : previous.directory
      records.push(created)
      return route.fulfill({ json: created })
    })
    await page.route(
      (url) => url.pathname === `/session/${created.id}`,
      (route) => route.fulfill({ json: created }),
    )
    await page.route(`**/web/session/${created.id}/connect`, async (route) => {
      await gate.promise
      return route.fulfill({
        status: connectionFailed ? 503 : 200,
        json: connectionFailed
          ? { message: "Host unavailable" }
          : {
              connection: {
                url: target,
                authorization: `Basic ${Buffer.from("stodex:test-first-send").toString("base64")}`,
              },
            },
      })
    })
    await page.route(`**/api/session/${created.id}/**`, async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (request.method() === "GET" && url.pathname.endsWith("/message"))
        return route.fulfill({ json: { data: message ? [message] : [], cursor: {} } })
      if (request.method() !== "POST") return route.fallback()
      const body = request.postDataJSON() ?? {}
      writes.push({ origin: url.origin, path: url.pathname, body })
      if (url.pathname.endsWith("/runtime/open")) await new Promise((resolve) => setTimeout(resolve, 750))
      if (url.pathname.endsWith("/prompt")) {
        if (failure === "prompt") return route.fulfill({ status: 503, json: { message: "Admission unavailable" } })
        message = { id: body.id, type: "user", text: body.prompt.text, time: { created: Date.now() } }
        return route.fulfill({ json: { data: { id: body.id } } })
      }
      return route.fulfill({ json: { data: true } })
    })
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${previous.id}`)
    await stream.waitForConnection()
    await page.locator('[data-component="prompt-input"]').waitFor()
    await page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true }).click()
    await expect(page).toHaveURL(/\/new-session\?draftId=/)
    const text = "FIRST_DRAFT_MESSAGE_MUST_SURVIVE"
    const editor = page.locator('[data-component="prompt-input"]')
    await page.mouse.click(5, 5)
    await page.mouse.move(0, 0)
    await expect(page.locator('[data-action="prompt-model-variant"]')).toBeVisible()
    await editor.fill(text)
    await editor.press("Enter")
    const continuity = await page.evaluateHandle((text) => {
      const state = {
        stopped: false,
        seen: false,
        missingFrames: 0,
        thinkingSeen: false,
        missingThinkingFrames: 0,
        sidebarRemoved: false,
        titleSeen: false,
        titleRegressions: 0,
      }
      const sidebar = document.querySelector(".web-rail")
      const check = () => {
        if (state.stopped) return
        const visible = document.querySelector('[data-component="session-timeline"]')?.textContent?.includes(text)
        if (visible) state.seen = true
        if (document.title === text) state.titleSeen = true
        if (state.titleSeen && document.title !== text) state.titleRegressions++
        if (state.seen && !visible) state.missingFrames++
        const thinking = !!document.querySelector('[data-slot="session-turn-thinking"]')
        if (thinking) state.thinkingSeen = true
        if (state.thinkingSeen && !thinking) {
          state.missingThinkingFrames++
        }
        if (!sidebar?.isConnected) state.sidebarRemoved = true
        requestAnimationFrame(check)
      }
      requestAnimationFrame(check)
      return state
    }, text)
    try {
      await expect(page.locator('[data-component="session-timeline"]')).toContainText(text)
      await expect(
        page.locator(`[data-action="history-session-select"][data-session-id="${created.id}"]`),
      ).toBeVisible()
      await expect(page).toHaveTitle(text)
      expect(writes).toEqual([])
    } finally {
      gate.resolve()
    }
    if (failure === "connection") {
      await expect(page.getByRole("alert")).toContainText("Connection failed")
      expect(writes).toEqual([])
      connectionFailed = false
      await page.getByRole("button", { name: "Retry", exact: true }).click()
      await expect(page).toHaveURL(new RegExp(`/server/${base64Encode(fixture.serverKey)}/session/${created.id}$`))
      await expect(editor).toHaveText(text)
      return
    }
    await expect(page).toHaveURL(new RegExp(`/server/${base64Encode(fixture.serverKey)}/session/${created.id}$`))
    await expect.poll(() => writes.filter((item) => item.path.endsWith("/prompt")).length).toBe(1)
    expect(toolConnections).toBe(1)
    toolsReady.resolve()
    expect(writes.every((item) => item.origin === target)).toBe(true)
    expect(writes.find((item) => item.path.endsWith("/prompt"))?.body).toMatchObject({ prompt: { text } })
    if (failure === "prompt") {
      await expect(editor).toHaveText(text)
      return
    }
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(text)
    expect(
      await continuity.evaluate((state) => {
        state.stopped = true
        return {
          seen: state.seen,
          missingFrames: state.missingFrames,
          thinkingSeen: state.thinkingSeen,
          missingThinkingFrames: state.missingThinkingFrames,
          sidebarRemoved: state.sidebarRemoved,
          titleSeen: state.titleSeen,
          titleRegressions: state.titleRegressions,
        }
      }),
    ).toEqual({
      seen: true,
      missingFrames: 0,
      thinkingSeen: true,
      missingThinkingFrames: 0,
      sidebarRemoved: false,
      titleSeen: true,
      titleRegressions: 0,
    })
    // Create again from the execution owner while the navigation shell remains
    // anchored to the original server. Its events must still reach the sidebar.
    const next = session({ id: "ses_second_handoff", title: "New session", directory: created.directory })
    const secondGate = Promise.withResolvers<void>()
    const nextText = "SECOND_DRAFT_FROM_EXECUTION_OWNER"
    let nextMessage: typeof message
    await page.route("**/session", (route) => {
      if (route.request().method() !== "POST") return route.fallback()
      return route.fulfill({ json: next })
    })
    await page.route(
      (url) => url.pathname === `/session/${next.id}`,
      (route) => route.fulfill({ json: next }),
    )
    await page.route(`**/web/session/${next.id}/connect`, async (route) => {
      await secondGate.promise
      records.push(next)
      return route.fulfill({
        json: {
          connection: {
            url: target,
            authorization: `Basic ${Buffer.from("stodex:test-first-send").toString("base64")}`,
          },
        },
      })
    })
    await page.route(`**/api/session/${next.id}/**`, (route) => {
      if (route.request().method() === "GET")
        return route.fulfill({ json: { data: nextMessage ? [nextMessage] : [], cursor: {} } })
      if (new URL(route.request().url()).pathname.endsWith("/prompt")) {
        const body = route.request().postDataJSON()
        nextMessage = { id: body.id, type: "user", text: body.prompt.text, time: { created: Date.now() } }
      }
      return route.fulfill({ json: { data: true } })
    })
    const sidebar = await page.locator(".web-rail").elementHandle()
    await page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true }).click()
    await editor.fill(nextText)
    await editor.press("Enter")
    try {
      await expect(page.locator(`[data-action="history-session-select"][data-session-id="${next.id}"]`)).toHaveText(
        nextText,
      )
      expect(await sidebar!.evaluate((node) => node.isConnected)).toBe(true)
    } finally {
      secondGate.resolve()
    }
    await expect.poll(() => nextMessage?.text).toBe(nextText)
    await page.reload()
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(nextText)
  })
}
