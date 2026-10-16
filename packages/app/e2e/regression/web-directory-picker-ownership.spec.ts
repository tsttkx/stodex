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
const otherServer = new URL(fixture.serverKey)
otherServer.hostname = "127.0.0.2"
const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`

for (const entry of ["Home rail", "Home project"] as const) {
  for (const action of [
    "switch project",
    "project round trip",
    "switch server",
    "server round trip",
    "cancel",
  ] as const) {
    test(`${entry} directory picker ignores ${action} results without creating a draft`, async ({ page }) => {
      const state = await setup(page)
      await page.locator(".web-brand").click()
      const project = (name: string) => page.locator('[data-component="home-project-row"]').filter({ hasText: name })
      const server = (url: string) =>
        page
          .getByRole("button")
          .filter({ has: page.locator('[data-action="home-server-collapse"]') })
          .filter({ hasText: new URL(url).host })
      await expect(project("Removed picker project").first()).toHaveAttribute("aria-current", "page")
      if (entry === "Home rail")
        await page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true }).click()
      if (entry === "Home project") {
        await project("Removed picker project").first().hover()
        await project("Removed picker project")
          .first()
          .locator("..")
          .locator('[data-action="home-project-new-session"]')
          .click()
      }
      try {
        await state.reached.promise
        if (action === "switch project" || action === "project round trip") {
          await project("Existing picker project").first().click()
          await expect(project("Existing picker project").first()).toHaveAttribute("aria-current", "page")
        }
        if (action === "project round trip") {
          await project("Removed picker project").first().click()
          await expect(project("Removed picker project").first()).toHaveAttribute("aria-current", "page")
        }
        if (action === "switch server" || action === "server round trip") {
          await server(otherServer.origin).click()
          await expect(page.locator('[data-component="home-project-row"][aria-current="page"]')).toHaveCount(0)
        }
        if (action === "server round trip") {
          await server(fixture.serverKey).click()
          await project("Removed picker project").first().click()
          await expect(project("Removed picker project").first()).toHaveAttribute("aria-current", "page")
        }
        const response = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === "/native/directory-picker" && response.request().method() === "POST",
        )
        state.gate.resolve(action === "cancel" ? null : [selected])
        await (await response).finished()
        await expectNoDraft(page, "/")
        expect(state.pickerCalls).toBe(1)
        expect(state.creates).toEqual([])
        expect(state.unavailableRuntimeRequests).toEqual([])
        if (action === "switch server") await server(fixture.serverKey).click()
        await expandHistorySession(page.locator(`[data-action="history-session-select"][href="${href(saved.id)}"]`))
        await page.locator(`[data-action="history-session-select"][href="${href(saved.id)}"]`).click()
        await expect(page.locator('[data-component="web-directory-unavailable"]')).toContainText(removed)
      } finally {
        state.gate.resolve(null)
      }
    })
  }
}

test("session directory picker ignores a response after navigating away and back to the same session", async ({
  page,
}) => {
  const state = await setup(page)
  await page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true }).click()
  try {
    await state.reached.promise
    await expandHistorySession(page.locator(`[data-action="history-session-select"][href="${href(available.id)}"]`))
    await page.locator(`[data-action="history-session-select"][href="${href(available.id)}"]`).click()
    await expect(page).toHaveURL(href(available.id))
    await expandHistorySession(page.locator(`[data-action="history-session-select"][href="${href(saved.id)}"]`))
    await page.locator(`[data-action="history-session-select"][href="${href(saved.id)}"]`).click()
    await expect(page.locator('[data-component="web-directory-unavailable"]')).toBeVisible()
    const response = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/native/directory-picker" && response.request().method() === "POST",
    )
    state.gate.resolve([selected])
    await (await response).finished()
    await expectNoDraft(page, href(saved.id))
    expect(state.creates).toEqual([])
    expect(state.unavailableRuntimeRequests).toEqual([])
  } finally {
    state.gate.resolve(null)
  }
})

async function expectNoDraft(page: Page, pathname: string) {
  const frames = await page.evaluate(async () => {
    const frames: { pathname: string; drafts: number }[] = []
    for (let index = 0; index < 12; index++) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      const tabs: { type: string }[] = JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]")
      frames.push({ pathname: location.pathname, drafts: tabs.filter((tab) => tab.type === "draft").length })
    }
    return frames
  })
  expect(frames).toEqual(Array.from({ length: 12 }, () => ({ pathname, drafts: 0 })))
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
        /^\/(provider|agent|mcp|lsp|file|find|pty|command|api\/reference)(\/|$)/.test(url.pathname))
    )
      state.unavailableRuntimeRequests.push(`${request.method()} ${url.pathname}`)
  })
  await page.addInitScript((other) => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [other] }))
  }, otherServer.origin)
  await page.goto(href(available.id))
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Saved history")
  await expandHistorySession(page.locator(`[data-action="history-session-select"][href="${href(available.id)}"]`))
  await page.locator(`[data-action="history-session-select"][href="${href(available.id)}"]`).click()
  await expandHistorySession(page.locator(`[data-action="history-session-select"][href="${href(saved.id)}"]`))
  await page.locator(`[data-action="history-session-select"][href="${href(saved.id)}"]`).click()
  await expect(page.locator('[data-component="web-directory-unavailable"]')).toBeVisible()
  return state
}
