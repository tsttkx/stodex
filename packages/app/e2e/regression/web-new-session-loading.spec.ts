import { expandHistorySession } from "../utils/history-navigation"
import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

const session = fixture.sessions.find((item) => item.id === fixture.sourceID)!
const href = `/server/${base64Encode(fixture.serverKey)}/session/${session.id}`
const otherDirectory = "C:/Stodex/UnrelatedProject"
const create = (page: Page) => page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true })
const drafts = (page: Page) =>
  page.evaluate(() => {
    const tabs: { type: string; server: string; directory?: string }[] = JSON.parse(
      localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]",
    )
    return tabs.filter((tab) => tab.type === "draft")
  })

async function setup(page: Page, input: { otherProject?: boolean; failure?: number; warm?: boolean } = {}) {
  const gate = Promise.withResolvers<void>()
  const state = { started: 0, finished: 0, picker: [] as string[], creates: [] as unknown[] }
  const other = { ...fixture.project, id: "proj_unrelated", worktree: otherDirectory }
  const previous = { ...fixture.sessions.find((item) => item.id === fixture.targetID)!, directory: otherDirectory }
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [session, previous],
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.pathname === "/project",
    (route) => route.fulfill({ json: input.otherProject ? [other] : [] }),
  )
  await page.route(
    (url) => url.pathname === `/session/${session.id}`,
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback()
      state.started++
      await gate.promise
      await route.fulfill(
        input.failure
          ? { status: input.failure, json: { name: "NotFoundError", data: { message: "Session unavailable" } } }
          : { json: session },
      )
      state.finished++
    },
  )
  await page.route(
    (url) => url.pathname === "/native/directory-picker",
    (route) => {
      state.picker.push(route.request().method())
      return route.fulfill({ json: route.request().method() === "GET" ? { available: true } : { paths: null } })
    },
  )
  await page.route(
    (url) => url.pathname === "/session",
    (route) => {
      if (route.request().method() !== "POST") return route.fallback()
      state.creates.push(route.request().postDataJSON())
      return route.fulfill({ json: { ...session, id: "ses_unexpected_loading_create" } })
    },
  )
  await page.addInitScript(
    ({ otherProject, directory, warm, server, ids }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      if (warm)
        localStorage.setItem(
          "stodex.window.browser.dat:tabs",
          JSON.stringify(ids.map((sessionId) => ({ type: "session", server, sessionId }))),
        )
      if (otherProject)
        localStorage.setItem(
          "stodex.global.dat:server",
          JSON.stringify({
            list: [server],
            projects: { local: [{ worktree: directory, expanded: true }] },
            lastProject: { local: directory },
          }),
        )
    },
    {
      otherProject: input.otherProject,
      directory: otherDirectory,
      warm: input.warm,
      server: fixture.serverKey,
      ids: [previous.id, session.id],
    },
  )
  await page.goto(input.warm ? `/server/${base64Encode(fixture.serverKey)}/session/${previous.id}` : href)
  if (input.warm) {
    await expect(page).toHaveTitle(previous.title)
    const historySessionLink = page.locator(
      `[data-component="web-session-history"] a[data-action="history-session-select"][href="${href}"]`,
    )
    await expandHistorySession(historySessionLink)
    await historySessionLink.click()
    await expect(page).toHaveURL(href)
  }
  await expect(create(page)).toBeVisible()
  await expect.poll(() => state.started).toBeGreaterThan(0)
  return { state, release: () => gate.resolve() }
}

test("New session cannot inherit the previous session directory while the selected session is still loading", async ({
  page,
}) => {
  const loading = await setup(page, { warm: true, otherProject: true })
  try {
    await create(page).click()
    await expect(page).toHaveURL(href)
    expect(await drafts(page)).toEqual([])
    loading.release()
    await expect(page).toHaveURL(/\/new-session\?draftId=/)
    await expect
      .poll(() => drafts(page))
      .toEqual([expect.objectContaining({ server: fixture.serverKey, directory: session.directory })])
    expect(loading.state.picker).toEqual([])
    expect(loading.state.creates).toEqual([])
  } finally {
    loading.release()
  }
})

for (const otherProject of [false, true]) {
  test(`New session waits for the current directory with ${otherProject ? "another project" : "no projects"} available`, async ({
    page,
  }) => {
    const loading = await setup(page, { otherProject })
    try {
      await create(page).dblclick()
      await expect(page).toHaveURL(href)
      expect(await drafts(page)).toEqual([])
      loading.release()
      await expect(page).toHaveURL(/\/new-session\?draftId=/)
      await expect
        .poll(() => drafts(page))
        .toEqual([expect.objectContaining({ type: "draft", server: fixture.serverKey, directory: session.directory })])
      expect(loading.state.picker).toEqual([])
      expect(loading.state.creates).toEqual([])
    } finally {
      loading.release()
    }
  })
}

test("leaving a loading session cancels its pending New session action", async ({ page }) => {
  const loading = await setup(page)
  try {
    await create(page).click()
    await page.locator(".web-rail").getByRole("button", { name: "Home", exact: true }).last().click()
    await expect(page).toHaveURL("/")
    loading.release()
    await expect.poll(() => loading.state.finished).toBeGreaterThan(0)
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    await expect(page).toHaveURL("/")
    expect(await drafts(page)).toEqual([])
    expect(loading.state.picker).toEqual([])
    expect(loading.state.creates).toEqual([])
  } finally {
    loading.release()
  }
})

for (const failure of [404, 500]) {
  test(`a ${failure} session load cannot create a draft from an unrelated project`, async ({ page }) => {
    const loading = await setup(page, { otherProject: true, failure })
    try {
      await create(page).click()
      loading.release()
      await expect.poll(() => loading.state.finished).toBeGreaterThan(0)
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      )
      expect(await drafts(page)).toEqual([])
      expect(loading.state.picker).toEqual([])
      expect(loading.state.creates).toEqual([])
    } finally {
      loading.release()
    }
  })
}
