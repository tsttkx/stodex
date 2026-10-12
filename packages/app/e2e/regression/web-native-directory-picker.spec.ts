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
    {
      server: fixture.serverKey,
      directory: fixture.directory,
      sessionID: input.navigate ? fixture.sourceID : undefined,
    },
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

async function chooseDirectory(page: Page) {
  await page.locator('[data-action="prompt-project"]').click()
  await page.getByRole("menuitem", { name: "Add project", exact: true }).click()
}

test("Web applies the native selected absolute directory and does not show a browser picker", async ({ page }) => {
  const state = await setup(page, { paths: ["D:\\中文 空目录"] })
  await chooseDirectory(page)
  await expect.poll(() => currentDirectory(page)).toBe("D:\\中文 空目录")
  await expect(page.getByRole("dialog")).not.toBeVisible()
  expect(state.calls).toEqual(["GET", "POST"])
})

test("Web native cancellation preserves the draft directory without opening fallback", async ({ page }) => {
  const state = await setup(page, { paths: null })
  const response = page.waitForResponse(
    (response) => response.url().endsWith("/native/directory-picker") && response.request().method() === "POST",
  )
  await chooseDirectory(page)
  await response
  await expect.poll(() => currentDirectory(page)).toBe(fixture.directory)
  await expect(page.getByRole("dialog")).not.toBeVisible()
  expect(state.calls).toEqual(["GET", "POST"])
})

test("Web duplicate clicks share one pending native picker", async ({ page }, testInfo) => {
  const gate = Promise.withResolvers<void>()
  const state = await setup(page, { paths: ["D:\\chosen"], gate: gate.promise })
  await chooseDirectory(page)
  await state.opened
  await chooseDirectory(page)
  // Project actions run after the menu unmounts and its two-frame close callback.
  // Keep the first host response pending until that actual callback has run.
  await expect(page.getByRole("menu")).toHaveCount(0)
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      ),
  )
  await testInfo.attach("native-picker-before-first-response", {
    body: JSON.stringify({ firstResponseStillGated: true, calls: state.calls }),
    contentType: "application/json",
  })
  try {
    expect(state.calls).toEqual(["GET", "POST"])
  } finally {
    gate.resolve()
  }
  await expect.poll(() => currentDirectory(page)).toBe("D:\\chosen")
  expect(state.calls).toEqual(["GET", "POST"])
})

test("Web ignores a native picker result after navigating to an existing session", async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  const state = await setup(page, { paths: ["D:\\old-draft-selection"], gate: gate.promise, navigate: true })
  await chooseDirectory(page)
  await state.opened
  await page
    .locator(`.web-session-sidebar a[data-action="history-session-select"][href$="/session/${fixture.sourceID}"]`)
    .click()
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
  await chooseDirectory(page)
  await expect(page.getByText("System folder selection requires a local browser.", { exact: true })).toBeVisible()
  await expect.poll(() => currentDirectory(page)).toBe(fixture.directory)
  await expect(page.getByRole("dialog")).not.toBeVisible()
  expect(state.calls).toEqual(["GET"])
})
