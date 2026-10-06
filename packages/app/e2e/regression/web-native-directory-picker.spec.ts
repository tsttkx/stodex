import { expect, test, type Page } from "@playwright/test"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

async function setup(
  page: Page,
  input: { paths: string[] | null; gate?: Promise<void>; denied?: boolean; navigate?: boolean },
) {
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: input.navigate ? fixture.sessions : [],
    pageMessages: () => ({ items: [] }),
  })
  const calls: string[] = []
  const opened = Promise.withResolvers<void>()
  await page.route(
    (url) => url.pathname === "/native/directory-picker",
    async (route) => {
      calls.push(route.request().method())
      if (route.request().method() === "GET") {
        await route.fulfill({
          status: input.denied ? 403 : 200,
          json: input.denied ? { message: "System folder selection requires a local browser." } : { available: true },
        })
        return
      }
      opened.resolve()
      await input.gate
      await route.fulfill({ json: { paths: input.paths } })
    },
  )
  await page.addInitScript(
    ({ server, directory, sessionID }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([
          { type: "draft", draftID: "native_picker", server, directory },
          ...(sessionID ? [{ type: "session", server, sessionId: sessionID }] : []),
        ]),
      )
    },
    { server: fixture.serverKey, directory: fixture.directory, sessionID: input.navigate ? fixture.sourceID : undefined },
  )
  await page.goto("/new-session?draftId=native_picker")
  return { calls, opened: opened.promise }
}

async function currentDirectory(page: Page, targetID?: string) {
  return page.evaluate((targetID) => {
    const draftID = targetID ?? new URL(location.href).searchParams.get("draftId")
    return JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]").find(
      (tab: { draftID?: string }) => tab.draftID === draftID,
    )?.directory as string | undefined
  }, targetID)
}

test("Web applies the native selected absolute directory and does not show a browser picker", async ({ page }) => {
  const state = await setup(page, { paths: ["D:\\中文 空目录"] })
  await page.locator('[data-action="prompt-project"]').click()
  await expect.poll(() => currentDirectory(page)).toBe("D:\\中文 空目录")
  await expect(page.getByRole("dialog")).not.toBeVisible()
  expect(state.calls).toEqual(["GET", "POST"])
})

test("Web native cancellation preserves the draft directory without opening fallback", async ({ page }) => {
  const state = await setup(page, { paths: null })
  const response = page.waitForResponse(
    (response) => response.url().endsWith("/native/directory-picker") && response.request().method() === "POST",
  )
  await page.locator('[data-action="prompt-project"]').click()
  await response
  await expect.poll(() => currentDirectory(page)).toBe(fixture.directory)
  await expect(page.getByRole("dialog")).not.toBeVisible()
  expect(state.calls).toEqual(["GET", "POST"])
})

test("Web duplicate clicks share one pending native picker", async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  const state = await setup(page, { paths: ["D:\\chosen"], gate: gate.promise })
  await page.locator('[data-action="prompt-project"]').click()
  await state.opened
  await page.locator('[data-action="prompt-project"]').click()
  gate.resolve()
  await expect.poll(() => currentDirectory(page)).toBe("D:\\chosen")
  expect(state.calls).toEqual(["GET", "POST"])
})

test("Web ignores a native picker result after navigating to an existing session", async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  const state = await setup(page, { paths: ["D:\\old-draft-selection"], gate: gate.promise, navigate: true })
  await page.locator('[data-action="prompt-project"]').click()
  await state.opened
  await page.locator(`.web-session-sidebar a[data-titlebar-tab-link][href$="/session/${fixture.sourceID}"]`).click()
  await expect(page).not.toHaveURL(/draftId=native_picker/)
  const url = page.url()
  const response = page.waitForResponse(
    (response) => response.url().endsWith("/native/directory-picker") && response.request().method() === "POST",
  )
  gate.resolve()
  await response
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await expect.poll(() => currentDirectory(page, "native_picker")).toBe(fixture.directory)
  await expect(page).toHaveURL(url)
})

test("Web native refusal shows the error and preserves the current draft", async ({ page }) => {
  const state = await setup(page, { paths: null, denied: true })
  await page.locator('[data-action="prompt-project"]').click()
  await expect(page.getByText("System folder selection requires a local browser.", { exact: true })).toBeVisible()
  await expect.poll(() => currentDirectory(page)).toBe(fixture.directory)
  await expect(page.getByRole("dialog")).not.toBeVisible()
  expect(state.calls).toEqual(["GET"])
})
