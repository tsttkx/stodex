import { expect, test } from "@playwright/test"
import { expectSessionTitle } from "../utils/waits"
import { mockOpenCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./timeline/session-timeline-stress.fixture"
import {
  installStressSessionTabs,
  installTimelineSettings,
  mockStressTimeline,
  stressSessionHref,
} from "./timeline/timeline-test-helpers"

for (const key of ["Enter", "Escape", "ArrowUp", "ArrowDown"]) {
  test(`home session search preserves IME ${key}`, async ({ page }) => {
    await mockStressTimeline(page)
    await installTimelineSettings(page)
    await installStressSessionTabs(page)
    await page.goto("/")
    const input = page.locator('[data-component="home-session-search"] input')
    await input.fill("sample")
    const selected = page.getByRole("option", { selected: true })
    await expect(selected).toBeVisible()
    const title = await selected.innerText()
    expect(
      await input.evaluate(
        (element, key) =>
          element.dispatchEvent(
            new KeyboardEvent("keydown", {
              key,
              isComposing: true,
              bubbles: true,
              cancelable: true,
            }),
          ),
        key,
      ),
    ).toBe(true)
    await expect(input).toHaveValue("sample")
    await expect(selected).toHaveText(title, { useInnerText: true })
    await expect(page).toHaveURL(/\/$/)
    if (key === "Enter") {
      await input.press("Enter")
      await expectSessionTitle(page, fixture.expected.targetTitle)
      return
    }
    await input.press("Escape")
    await expect(input).toHaveValue("")
    await expect(page.getByRole("option")).toHaveCount(0)
  })
}

for (const key of ["Enter", "Escape"]) {
  test(`session heading rename preserves IME ${key}`, async ({ page }) => {
    await mockStressTimeline(page)
    const updates: unknown[] = []
    await page.route(
      (url) => url.pathname === `/session/${fixture.sourceID}`,
      (route) => {
        if (route.request().method() !== "PATCH") return route.fallback()
        updates.push(route.request().postDataJSON())
        return route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({
            ...fixture.sessions.find((session) => session.id === fixture.sourceID),
            title: "中文标题",
          }),
        })
      },
    )
    await installTimelineSettings(page)
    await installStressSessionTabs(page)
    await page.goto(stressSessionHref(fixture.sourceID))
    await expectSessionTitle(page, fixture.expected.sourceTitle)
    await page.locator('h1[data-slot="session-title-child"]').click()
    const input = page.locator('input[data-slot="session-title-child"]')
    await input.fill("中文标题")
    await input.dispatchEvent("keydown", { key, isComposing: true, bubbles: true, cancelable: true })
    await expect(input).toBeVisible()
    await expect(input).toHaveValue("中文标题")
    expect(updates).toEqual([])
    await input.press(key)
    await expect(input).toHaveCount(0)
    if (key === "Escape") {
      await expectSessionTitle(page, fixture.expected.sourceTitle)
      expect(updates).toEqual([])
      return
    }
    await expect.poll(() => updates).toEqual([{ title: "中文标题" }])
    await expectSessionTitle(page, "中文标题")
  })
}

test("legacy header displays its directory actions on the server session route", async ({ page, context }) => {
  await mockStressTimeline(page)
  await installStressSessionTabs(page)
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: false } })),
  )
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(stressSessionHref(fixture.sourceID))
  await expectSessionTitle(page, fixture.expected.sourceTitle)
  const copy = page.getByRole("button", { name: "Copy path", exact: true })
  await expect(copy).toBeVisible()
  await copy.click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(fixture.directory)
  await expect(page.getByRole("button", { name: "Toggle terminal", exact: true })).toBeVisible()
})

test("legacy home still opens the latest project session without an explicit target", async ({ page }) => {
  await mockStressTimeline(page)
  await installStressSessionTabs(page)
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: false } })),
  )
  await page.goto("/")
  await expectSessionTitle(page, fixture.expected.targetTitle)
})

for (const directory of ["C:\\work\\example", '/home/example "quoted"']) {
  test(`home search keyboard navigation supports ${directory}`, async ({ page }) => {
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await mockOpenCodeServer(page, {
      directory,
      project: { ...fixture.project, worktree: directory },
      provider: fixture.provider,
      sessions: fixture.sessions.map((session) => ({ ...session, directory })),
      pageMessages,
    })
    await installTimelineSettings(page)
    await page.addInitScript(
      (directory) =>
        localStorage.setItem(
          "opencode.global.dat:server",
          JSON.stringify({
            projects: { local: [{ worktree: directory, expanded: true }] },
            lastProject: { local: directory },
          }),
        ),
      directory,
    )
    await page.goto("/")
    const input = page.locator('[data-component="home-session-search"] input')
    await input.fill("sample")
    await expect(page.getByRole("option", { selected: true })).toBeVisible()
    await input.press("ArrowDown")
    await input.press("ArrowUp")
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
    expect(errors).toEqual([])
    await input.press("Enter")
    await expectSessionTitle(page, fixture.expected.targetTitle)
  })
}

for (const outcome of ["success", "failure"]) {
  test(`pending title update ${outcome} preserves a newer session editor`, async ({ page }) => {
    await mockStressTimeline(page)
    await installTimelineSettings(page)
    await installStressSessionTabs(page)
    const gate = Promise.withResolvers<void>()
    const requests: unknown[] = []
    await page.route(
      (url) => url.pathname === `/session/${fixture.sourceID}`,
      async (route) => {
        if (route.request().method() !== "PATCH") return route.fallback()
        requests.push(route.request().postDataJSON())
        await gate.promise
        if (outcome === "failure") return route.fulfill({ status: 500, body: "Title service unavailable" })
        return route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({ ...fixture.sessions[0], title: "Updated original title" }),
        })
      },
    )
    await page.goto(stressSessionHref(fixture.sourceID))
    await expectSessionTitle(page, fixture.expected.sourceTitle)
    await page.locator('h1[data-slot="session-title-child"]').click()
    const editor = page.locator('input[data-slot="session-title-child"]')
    await editor.fill("Updated original title")
    try {
      await editor.press("Enter")
      await expect.poll(() => requests.length).toBe(1)
      await page
        .locator(`[data-slot="titlebar-tabs"] a[href="${stressSessionHref(fixture.targetID)}"]`)
        .first()
        .click()
      await expectSessionTitle(page, fixture.expected.targetTitle)
      await page.locator('h1[data-slot="session-title-child"]').click()
      gate.resolve()
      await expect(editor).toBeEnabled()
      await editor.fill("Keep this unfinished title")
      if (outcome === "failure")
        await expect(page.getByText("Title service unavailable", { exact: true })).toBeVisible()
      await expect(editor).toHaveValue("Keep this unfinished title")
      await editor.press("Escape")
      await expectSessionTitle(page, fixture.expected.targetTitle)
      await page
        .locator(`[data-slot="titlebar-tabs"] a[href="${stressSessionHref(fixture.sourceID)}"]`)
        .first()
        .click()
      await expectSessionTitle(page, outcome === "success" ? "Updated original title" : fixture.expected.sourceTitle)
    } finally {
      gate.resolve()
    }
  })
}
