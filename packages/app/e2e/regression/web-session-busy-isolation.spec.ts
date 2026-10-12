import { expandHistorySession } from "../utils/history-navigation"
import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { project, session } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const projects = ["ledger-summary", "stock-reducer", "csv-records"].map((name) => ({
  ...project(),
  id: `project_busy_${name}`,
  name,
  worktree: `D:/Stodex/busy-isolation/${name}`,
}))
const sessions = projects.map((item, index) =>
  session({ id: `ses_busy_isolation_${index}`, projectID: item.id, directory: item.worktree, title: item.name }),
)
const href = (index: number) => `/server/${base64Encode(fixture.serverKey)}/session/${sessions[index].id}`
const button = (page: Page) => page.locator('[data-action="prompt-submit"]:visible')
type StateEvent = {
  directory: string
  payload: { type: string; properties: Record<string, unknown> }
}

test.use({ viewport: { width: 1440, height: 960 } })

test("a missed CLI idle event is repaired without refreshing or clearing another running session", async ({ page }) => {
  const state = await setup(page, [sessions[0].id, sessions[1].id])
  await state.select(0, "Stop")
  state.busy.delete(sessions[0].id)
  // The runner finished, but no session.status event reaches the Web client.
  await expect(button(page)).toHaveAttribute("aria-label", "Send", { timeout: 10000 })
  await expect(page.locator('[data-slot="session-turn-thinking"]')).toHaveCount(0)
  await state.select(1, "Stop")
  expect(state.writes).toEqual([])
  expect(state.errors).toEqual([])
})

test("directory snapshots keep two busy sessions and the third idle composer isolated through normal navigation", async ({
  page,
}) => {
  const state = await setup(page, [sessions[0].id, sessions[1].id])
  await state.verifySnapshots()
  for (const index of [2, 0, 2, 1, 2, 0, 1, 2]) await state.select(index, index === 2 ? "Send" : "Stop")
  expect(state.writes).toEqual([])
  expect(state.errors).toEqual([])
  await state.attach()
})

test("live native busy and legacy idle events remain owned by their session across three project tabs", async ({
  page,
}) => {
  const state = await setup(page, [])
  await state.select(2, "Send")
  for (const index of [0, 1]) {
    state.busy.add(sessions[index].id)
    await state.emit({
      directory: projects[index].worktree,
      payload: {
        type: "session.next.step.started",
        properties: {
          sessionID: sessions[index].id,
          assistantMessageID: `msg_busy_isolation_assistant_${index}`,
          timestamp: 1700000000100 + index,
          agent: "general",
          model: { providerID: "stodex", id: "claude-opus-4-6" },
        },
      },
    })
  }
  await state.verifySnapshots()
  for (const index of [0, 2, 1, 2]) await state.select(index, index === 2 ? "Send" : "Stop")

  state.busy.delete(sessions[0].id)
  await state.emit({
    directory: projects[0].worktree,
    payload: { type: "session.status", properties: { sessionID: sessions[0].id, status: { type: "idle" } } },
  })
  await state.select(0, "Send")
  await state.select(1, "Stop")
  await state.select(2, "Send")
  expect(state.writes).toEqual([])
  expect(state.errors).toEqual([])
  await state.attach()
})

async function setup(page: Page, initiallyBusy: string[]) {
  const busy = new Set(initiallyBusy)
  const reads: { path: string; directory: string | null; busy: string[] }[] = []
  const events: StateEvent[] = []
  const writes: string[] = []
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("request", (request) => {
    if (request.method() === "GET" || request.method() === "OPTIONS") return
    if (/\/api\/session\/[^/]+\/(?:prompt|interrupt)$/.test(new URL(request.url()).pathname))
      writes.push(new URL(request.url()).pathname)
  })
  await mockStodexServer(page, {
    directory: projects[2].worktree,
    project: projects[2],
    provider: fixture.provider,
    sessions,
    pageMessages: () => ({ items: [] }),
  })
  const sse = await installSseTransport<StateEvent>(page, { server: fixture.serverKey })
  await page.route(/\/(?:project(?:\/current)?|path|session\/status|api\/session\/active)(?:\?.*)?$/, async (route) => {
    const url = new URL(route.request().url())
    const directory =
      (route.request().headers()["x-stodex-directory"] ?? url.searchParams.get("directory"))?.replaceAll("\\", "/") ??
      null
    if (url.pathname === "/session/status" || url.pathname === "/api/session/active") {
      reads.push({ path: url.pathname, directory, busy: [...busy] })
      // Native foreground activity is process-wide. Legacy status merges this
      // activity with directory-local legacy state (empty in this fixture).
      const active = Object.fromEntries([...busy].map((id) => [id, { type: "running" }]))
      const status = Object.fromEntries([...busy].map((id) => [id, { type: "busy" }]))
      return route.fulfill({ json: url.pathname === "/session/status" ? status : { data: active } })
    }
    const current = projects.find((item) => item.worktree === directory) ?? projects[2]
    if (url.pathname === "/project") return route.fulfill({ json: projects })
    if (url.pathname === "/project/current") return route.fulfill({ json: current })
    return route.fulfill({
      json: {
        home: "C:/Users/Stodex",
        state: current.worktree,
        config: current.worktree,
        worktree: current.worktree,
        directory: current.worktree,
      },
    })
  })
  await page.route(/\/api\/session\/[^/]+\/message(?:\?.*)?$/, async (route) => {
    const id = new URL(route.request().url()).pathname.split("/")[3]
    const index = sessions.findIndex((item) => item.id === id)
    if (index < 0) return route.fallback()
    const messages: SessionMessage[] = [
      {
        id: `msg_busy_isolation_user_${index}`,
        type: "user",
        text: `Transcript ${projects[index].name}`,
        time: { created: 1700000000000 },
      },
    ]
    return route.fulfill({ json: { data: messages, cursor: {} } })
  })
  await page.addInitScript(
    ({ server, entries, sessions }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify(sessions.map((item) => ({ type: "session", server, sessionId: item.id }))),
      )
      localStorage.setItem(
        "stodex.global.dat:server",
        JSON.stringify({
          list: [server],
          projects: { local: entries, [server]: entries },
          lastProject: { local: entries[2].worktree, [server]: entries[2].worktree },
        }),
      )
    },
    {
      server: fixture.serverKey,
      entries: projects.map((item) => ({ worktree: item.worktree, expanded: true })),
      sessions,
    },
  )
  await page.goto(href(2))
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Transcript csv-records")
  await sse.waitForConnection()

  return {
    busy,
    writes,
    errors,
    async emit(event: StateEvent) {
      events.push(event)
      await sse.send(event)
    },
    async verifySnapshots() {
      for (const item of projects) {
        const snapshots = await page.evaluate(
          async ({ server, directory }) => {
            const read = async (path: string) => {
              const response = await fetch(`${server}${path}?directory=${encodeURIComponent(directory)}`)
              if (!response.ok) throw new Error(`Snapshot ${path}: ${response.status}`)
              return response.json()
            }
            return { legacy: await read("/session/status"), native: await read("/api/session/active") }
          },
          { server: fixture.serverKey, directory: item.worktree },
        )
        expect(snapshots.legacy).toEqual(Object.fromEntries([...busy].map((id) => [id, { type: "busy" }])))
        expect(snapshots.native).toEqual({ data: Object.fromEntries([...busy].map((id) => [id, { type: "running" }])) })
      }
    },
    async select(index: number, action: "Stop" | "Send") {
      // Use real hit testing and normal navigation; never force a covered link.
      const historySessionLink = page.locator(
        `[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(index)}"]`,
      )
      await expandHistorySession(historySessionLink)
      await historySessionLink.click()
      await expect(page).toHaveURL(href(index))
      await expect(page.locator('[data-component="session-timeline"]')).toContainText(
        `Transcript ${projects[index].name}`,
      )
      await expect(page.locator('[data-component="prompt-input"]:visible')).toHaveText("")
      await expect(button(page)).toHaveCount(1)
      await expect(button(page)).toHaveAttribute("aria-label", action)
      await expect(button(page).locator("svg use")).toHaveCount(1)
      await expect(button(page).locator("svg use")).toHaveAttribute(
        "href",
        action === "Stop" ? "#stodex-icon-stop" : "#stodex-icon-arrow-up",
      )
      if (action === "Send") await expect(button(page)).toBeDisabled()
      if (action === "Stop") await expect(button(page)).toBeEnabled()
    },
    async attach() {
      await test.info().attach("session-state-sources", {
        body: JSON.stringify({
          sessions: sessions.map((item) => ({ id: item.id, directory: item.directory })),
          reads,
          events,
          writes,
          errors,
          acknowledgements: await sse.acknowledgements(),
        }),
        contentType: "application/json",
      })
    },
  }
}
