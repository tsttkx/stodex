import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const otherID = "ses_pending_stop_other"
const childID = "ses_pending_stop_child"
const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
const stopButton = (page: Page) => page.locator('[data-action="pending-request-stop"]')
const dock = (page: Page, kind: "permission" | "question") =>
  page.locator(`[data-component="dock-prompt"][data-kind="${kind}"]`)

async function setup(page: Page, kind: "permission" | "question", child = false) {
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  const requests = [child ? childID : sessionID, otherID].map((id) =>
    kind === "permission"
      ? { id: `per_stop_${id}`, sessionID: id, action: "bash", resources: [`git status ${id}`], save: [], metadata: {} }
      : {
          id: `que_stop_${id}`,
          sessionID: id,
          questions: [
            {
              header: "Implementation",
              question: `Choose an implementation for ${id}`,
              options: [{ label: "Existing", description: "Keep the existing behavior" }],
            },
          ],
        },
  )
  const state = {
    pending: requests,
    status: {
      [sessionID]: { type: child ? "idle" : "busy" },
      [otherID]: { type: "busy" },
      [childID]: { type: "busy" },
    } as Record<string, { type: string }>,
    writes: [] as {
      path: string
      origin: string
      method: string
      directory: string
      body: unknown
      inputIDs: string[]
    }[],
  }
  await mockStodexServer(page, {
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [
      session(),
      { ...session(), id: otherID, title: "Other pending request" },
      { ...session(), id: childID, parentID: sessionID, title: "Active child" },
    ],
    pageMessages: () => ({ items: [] }),
    sessionStatus: state.status,
  })
  await page.route(
    (url) => url.pathname === `/api/${kind}/request`,
    (route) => route.fulfill({ json: { data: state.pending } }),
  )
  page.on("request", (request) => {
    if (request.method() !== "POST") return
    const url = new URL(request.url())
    if (url.pathname.endsWith("/runtime/open")) return
    if (/^\/web\/session\/[^/]+\/connect$/.test(url.pathname)) return
    state.writes.push({
      path: url.pathname,
      origin: url.origin,
      method: request.method(),
      directory: decodeURIComponent(request.headers()["x-stodex-directory"] ?? ""),
      body: request.postDataJSON(),
      inputIDs: url.searchParams.getAll("inputIDs"),
    })
  })
  await page.addInitScript(
    ({ server, ids }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify(ids.map((sessionId) => ({ type: "session", server, sessionId }))),
      )
    },
    { server: fixture.serverKey, ids: [sessionID, otherID] },
  )
  await page.goto(href(sessionID))
  await transport.waitForConnection()
  await expect(dock(page, kind)).toBeVisible()
  return {
    state,
    withdraw: async (id = requests[0]!.sessionID) => {
      const request = requests.find((item) => item.sessionID === id)!
      state.pending = state.pending.filter((item) => item.id !== request.id)
      await transport.send({
        directory: session().directory,
        payload: {
          id: `evt_stop_${request.id}`,
          type: kind === "permission" ? "permission.v2.replied" : "question.v2.rejected",
          properties: { sessionID: id, requestID: request.id, ...(kind === "permission" ? { reply: "reject" } : {}) },
        },
      })
      const host = id === childID ? sessionID : id
      state.status[host] = { type: "idle" }
      await transport.send({
        directory: session().directory,
        payload: {
          id: `evt_stop_idle_${id}`,
          type: "session.status",
          properties: { sessionID: host, status: { type: "idle" } },
        },
      })
    },
  }
}

for (const kind of ["permission", "question"] as const) {
  for (const child of [false, true]) {
    test(`Stop interrupts the host while ${child ? "its child awaits" : "awaiting"} ${kind}, without answering the request`, async ({
      page,
    }) => {
      const gate = Promise.withResolvers<void>()
      const remote = await setup(page, kind, child)
      await page.route(/\/api\/session\/[^/]+\/interrupt(?:\?.*)?$/, async (route) => {
        await gate.promise
        await route.fulfill({ json: { cancelled: [] } })
      })
      await expect(page.locator('[data-component="prompt-input"]')).toHaveCount(0)
      await expect(stopButton(page)).toBeVisible()
      await stopButton(page).click()
      await expect.poll(() => remote.state.writes.length).toBe(1)
      expect(remote.state.writes).toEqual([
        {
          path: `/api/session/${sessionID}/interrupt`,
          origin: new URL(fixture.serverKey).origin,
          method: "POST",
          directory: session().directory,
          body: null,
          inputIDs: [],
        },
      ])
      await expect(stopButton(page)).toBeDisabled()
      await expect(dock(page, kind)).toBeVisible()
      gate.resolve()
      await expect(stopButton(page)).toBeEnabled()
      // HTTP confirmation alone is not a fabricated permission reply. The real
      // backend withdrawal event is what removes the pending request.
      await expect(dock(page, kind)).toBeVisible()
      await remote.withdraw()
      await expect(dock(page, kind)).toHaveCount(0)
      await expect(stopButton(page)).toHaveCount(0)
      await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
      await page.reload()
      await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
      await expect(dock(page, kind)).toHaveCount(0)
      expect(remote.state.writes).toHaveLength(1)
    })
  }

  test(`a failed Stop keeps the pending ${kind} visible and can be retried`, async ({ page }) => {
    const remote = await setup(page, kind)
    await page.route(/\/api\/session\/[^/]+\/interrupt(?:\?.*)?$/, (route) =>
      route.fulfill({ status: 503, json: { message: "Pending request interruption failed" } }),
    )
    await stopButton(page).click()
    await expect(page.getByText("Pending request interruption failed", { exact: true })).toBeVisible()
    await expect(dock(page, kind)).toBeVisible()
    await expect(stopButton(page)).toBeEnabled()
    await page.route(/\/api\/session\/[^/]+\/interrupt(?:\?.*)?$/, (route) =>
      route.fulfill({ json: { cancelled: [] } }),
    )
    await stopButton(page).click()
    await expect.poll(() => remote.state.writes.length).toBe(2)
    await remote.withdraw()
    await expect(dock(page, kind)).toHaveCount(0)
    expect(remote.state.writes.every((request) => request.path === `/api/session/${sessionID}/interrupt`)).toBe(true)
  })

  test(`a pending ${kind} Stop keeps its original session ownership after switching tabs`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    const remote = await setup(page, kind)
    const gate = Promise.withResolvers<void>()
    await page.route(/\/api\/session\/[^/]+\/interrupt(?:\?.*)?$/, async (route) => {
      if (new URL(route.request().url()).pathname === `/api/session/${sessionID}/interrupt`) {
        await gate.promise
        return route.fulfill({ status: 503, json: { message: "Old session stop failed after navigation" } })
      }
      await route.fulfill({ json: { cancelled: [] } })
    })
    await stopButton(page).click()
    await expect.poll(() => remote.state.writes.length).toBe(1)
    await page
      .locator(
        `[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(otherID)}"]`,
      )
      .click()
    await expect(page).toHaveURL(href(otherID))
    await expect(dock(page, kind)).toContainText(otherID)
    await expect(stopButton(page)).toBeEnabled()
    const finished = page.waitForResponse(
      (response) => new URL(response.url()).pathname === `/api/session/${sessionID}/interrupt`,
    )
    gate.resolve()
    await finished
    await expect(stopButton(page)).toBeEnabled()
    await expect(dock(page, kind)).toContainText(otherID)
    await expect(page.getByText("Old session stop failed after navigation", { exact: true })).toHaveCount(0)
    await stopButton(page).click()
    await expect.poll(() => remote.state.writes.length).toBe(2)
    expect(remote.state.writes.map((request) => request.path)).toEqual([
      `/api/session/${sessionID}/interrupt`,
      `/api/session/${otherID}/interrupt`,
    ])
    expect(
      remote.state.writes.every(
        (request) => request.origin === new URL(fixture.serverKey).origin && request.directory === session().directory,
      ),
    ).toBe(true)
    await remote.withdraw(otherID)
    await expect(dock(page, kind)).toHaveCount(0)
    await expect(page.getByText("Old session stop failed after navigation", { exact: true })).toHaveCount(0)
    await page
      .locator(
        `[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(sessionID)}"]`,
      )
      .click()
    await expect(dock(page, kind)).toContainText(sessionID)
    await expect(stopButton(page)).toBeEnabled()
  })
}
