import { expandHistorySession } from "../utils/history-navigation"
import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { session, userMessage } from "../performance/timeline-stability/fixture"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

const removed = "C:/Stodex/Removed picker project"
const existing = "C:/Stodex/Existing picker project"
const selected = "C:/Stodex/Selected picker project"
const saved = session({ id: "ses_picker_removed", projectID: "global", directory: removed, title: "Removed history" })
const available = session({
  id: "ses_picker_existing",
  projectID: "global",
  directory: existing,
  title: "Existing history",
})
const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`

// The Web start page uses the shared sidebar, not the desktop Home project grid.
for (const entry of ["saved session", "start page"] as const) {
  for (const action of ["switch session", "session round trip", "cancel"] as const) {
    test(`${entry} project picker ignores ${action} results without creating a draft`, async ({ page }) => {
      const state = await setup(page)
      if (entry === "start page") await page.goto("/")
      if (entry === "start page") await expect(page).toHaveURL(/\/new-session(?:\?|$)/)
      const start = new URL(page.url()).pathname
      const drafts = await page.evaluate(() =>
        (JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]") as { type: string }[])
          .filter(tab => tab.type === "draft").length)
      const projects = page.getByRole("button", { name: "Projects", exact: true })
      if (await projects.getAttribute("aria-expanded") !== "true") await projects.click()
      const project = page.locator('[data-component="web-history-directory"]').filter({ hasText: "Removed picker project" })
      await expect(project).toHaveCount(1)
      await project.hover()
      await project.locator('[data-action="history-directory-new"]').click()
      try {
        await state.reached.promise
        if (action !== "cancel") {
          const row = page.locator(`[data-action="history-session-select"][href="${href(available.id)}"]`)
          await expandHistorySession(row)
          await row.click()
          await expect(page).toHaveURL(href(available.id))
        }
        if (action === "session round trip") {
          const row = page.locator(`[data-action="history-session-select"][href="${href(saved.id)}"]`)
          await expandHistorySession(row)
          await row.click()
          await expectSavedChat(page)
        }
        const response = page.waitForResponse(response =>
          new URL(response.url()).pathname === "/native/directory-picker" && response.request().method() === "POST",
        )
        state.gate.resolve(action === "cancel" ? null : [selected])
        await (await response).finished()
        await expectNoDraft(page, action === "cancel" ? start : href(action === "switch session" ? available.id : saved.id), drafts)
        expect(state.pickerCalls).toBe(1)
        expect(state.creates).toEqual([])
        expect(state.unavailableRuntimeRequests).toEqual([])
      } finally {
        state.gate.resolve(null)
      }
    })
  }
}

async function expectNoDraft(page: Page, pathname: string, drafts: number) {
  const frames = await page.evaluate(async () => {
    const frames: { pathname: string; drafts: number }[] = []
    for (let index = 0; index < 12; index++) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      const tabs: { type: string }[] = JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]")
      frames.push({ pathname: location.pathname, drafts: tabs.filter((tab) => tab.type === "draft").length })
    }
    return frames
  })
  expect(frames).toEqual(Array.from({ length: 12 }, () => ({ pathname, drafts })))
}

async function expectSavedChat(page: Page) {
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Saved history")
  await expect(page.locator('[data-component="web-directory-unavailable"]')).toHaveCount(0)
  await expect(page.locator('[data-component="prompt-input"]')).toHaveAttribute("contenteditable", "true")
}

async function setup(page: Page) {
  await page.setViewportSize({ width: 1280, height: 900 })
  await mockStodexServer(page, {
    directory: existing,
    project: { id: "global", worktree: "/", sandboxes: [], time: { created: 1 } },
    provider: fixture.provider,
    sessions: [saved, available],
    sessionStatus: {},
    pageMessages: (id) => ({
      items: [
        userMessage([{ type: "text", id: `prt_${id}`, text: "Saved history" }], { id: `msg_${id}`, created: 1 }),
      ].map((message) => ({
        info: { ...message.info, sessionID: id },
        parts: message.parts.map((part) => ({ ...part, sessionID: id })),
      })),
    }),
  })
  await page.route(
    (url) => url.pathname === "/path",
    (route) => {
      const target =
        new URL(route.request().url()).searchParams.get("directory") ??
        (route.request().headers()["x-stodex-directory"]
          ? decodeURIComponent(route.request().headers()["x-stodex-directory"]!)
          : undefined) ??
        existing
      return route.fulfill({
        json: {
          home: "C:/Stodex",
          config: "C:/Stodex/config",
          state: "C:/Stodex/state",
          worktree: target,
          directory: target,
          directoryStatus: target === removed ? "missing" : "available",
        },
      })
    },
  )
  const state = {
    gate: Promise.withResolvers<string[] | null>(),
    reached: Promise.withResolvers<void>(),
    pickerCalls: 0,
    creates: [] as string[],
    unavailableRuntimeRequests: [] as string[],
  }
  await page.route(
    (url) => url.pathname === "/native/directory-picker",
    async (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: { available: true } })
      state.pickerCalls++
      state.reached.resolve()
      return route.fulfill({ json: { paths: await state.gate.promise } })
    },
  )
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (request.method() === "POST" && ["/session", "/api/session"].includes(url.pathname))
      state.creates.push(url.pathname)
    const directory =
      url.searchParams.get("directory") ?? decodeURIComponent(request.headers()["x-stodex-directory"] ?? "")
    if (
      url.pathname === `/api/session/${saved.id}/runtime/open` ||
      (directory === removed &&
        /^\/(mcp|lsp|file|find|pty|command|api\/reference)(\/|$)/.test(url.pathname))
    )
      state.unavailableRuntimeRequests.push(`${request.method()} ${url.pathname}`)
  })
  await page.addInitScript(() => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  })
  await page.goto(href(available.id))
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Saved history")
  await expandHistorySession(page.locator(`[data-action="history-session-select"][href="${href(available.id)}"]`))
  await page.locator(`[data-action="history-session-select"][href="${href(available.id)}"]`).click()
  await expandHistorySession(page.locator(`[data-action="history-session-select"][href="${href(saved.id)}"]`))
  await page.locator(`[data-action="history-session-select"][href="${href(saved.id)}"]`).click()
  await expectSavedChat(page)
  return state
}
