import { expect, test, type Page } from "@playwright/test"
import { mockStodexServer } from "../utils/mock-server"

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: false } })),
  )
})

async function mockDirectoryPath(page: Page) {
  await page.route(
    (url) => url.pathname === "/path",
    (route) => {
      const directory = new URL(route.request().url()).searchParams.get("directory") ?? "C:/Stodex"
      return route.fulfill({
        json: { directory, worktree: directory, home: "C:/Stodex", state: "C:/Stodex", config: "C:/Stodex" },
      })
    },
  )
}

for (const input of [
  "C:/Stodex/示例 Project",
  "C:\\Stodex\\示例 Project",
  "//server/share/示例 Project",
  "\\\\server\\share\\示例 Project",
  "C:/Stodex/示例 Project/",
  "C:\\Stodex\\示例 Project\\",
  "\\\\server\\share\\示例 Project\\",
]) {
  test(`project picker accepts Windows path ${input}`, async ({ page }) => {
    await mockStodexServer(page, {
      directory: "C:/Stodex",
      project: { id: "proj_picker", worktree: "C:/Stodex", time: { created: 1 }, sandboxes: [] },
      provider: { all: [], connected: [], default: {} },
      sessions: [],
      pageMessages: () => ({ items: [] }),
    })
    await mockDirectoryPath(page)
    await page.route(
      (url) => url.pathname === "/file",
      async (route) => {
        const directory = new URL(route.request().url()).searchParams.get("directory")?.replaceAll("\\", "/")
        const names =
          directory === "C:/"
            ? ["Stodex"]
            : directory === "C:/Stodex" || directory === "//server/share"
              ? ["示例 Project"]
              : []
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify(
            names.map((name) => ({
              name,
              path: name,
              absolute: `${directory?.replace(/\/$/, "")}/${name}`,
              type: "directory",
              ignored: false,
            })),
          ),
        })
      },
    )
    await page.goto("/")
    await page
      .getByRole("button", { name: /^(Open project|Add project|添加项目)$/ })
      .last()
      .click()
    const dialog = page.getByRole("dialog")
    await expect(dialog).toBeVisible()
    await dialog.getByRole("textbox").fill(input)
    const row = dialog.locator('[data-slot="list-item"]').filter({ hasText: "示例 Project" })
    await expect(row).toBeVisible()
    await row.click()
    await expect(dialog).not.toBeVisible()
  })
}

for (const action of ["Enter", "Tab", "click"] as const) {
  test(`project picker ignores stale results during a new search (${action})`, async ({ page }) => {
    const gate = Promise.withResolvers<void>()
    const requested = Promise.withResolvers<void>()
    await mockStodexServer(page, {
      directory: "C:/Stodex",
      project: { id: "proj_picker", worktree: "C:/Stodex", time: { created: 1 }, sandboxes: [] },
      provider: { all: [], connected: [], default: {} },
      sessions: [],
      pageMessages: () => ({ items: [] }),
    })
    await mockDirectoryPath(page)
    await page.route(
      (url) => url.pathname === "/file",
      async (route) => {
        const base = new URL(route.request().url()).searchParams.get("directory")?.replaceAll("\\", "/")
        if (base === "C:/Stodex/next-project") {
          requested.resolve()
          await gate.promise
        }
        const names = base === "C:/" ? ["Stodex"] : base === "C:/Stodex" ? ["old-project", "next-project"] : []
        await route.fulfill({
          json: names.map((name) => ({
            name,
            path: name,
            absolute: `${base}/${name}`,
            type: "directory",
            ignored: false,
          })),
        })
      },
    )
    await page.goto("/")
    await page
      .getByRole("button", { name: /^(Open project|Add project|添加项目)$/ })
      .last()
      .click()
    const dialog = page.getByRole("dialog")
    const input = dialog.getByRole("textbox")
    await input.fill("C:\\Stodex\\old-project")
    await expect(dialog.locator('[data-slot="list-item"]').first()).toHaveAttribute(
      "data-key",
      "C:\\Stodex\\old-project",
    )
    await input.fill("C:\\Stodex\\next-project")
    await requested.promise
    try {
      if (action === "click") await dialog.locator('[data-slot="list-item"]').first().click()
      if (action !== "click") await input.press(action)
      await expect(dialog).toBeVisible()
      await expect(input).toHaveValue("C:\\Stodex\\next-project")
    } finally {
      gate.resolve()
    }
    await expect(dialog.locator('[data-slot="list-item"]').first()).toHaveAttribute(
      "data-key",
      "C:\\Stodex\\next-project",
    )
    await input.press("Enter")
    await expect(dialog).not.toBeVisible()
    await expect(page.getByRole("button", { name: "next-project", exact: true })).toBeVisible()
    await expect(page).toHaveURL(`/${Buffer.from("C:/Stodex/next-project").toString("base64url")}/session`)
  })
}

for (const recentChild of [false, true]) {
  test(`project picker selects the exact path before ${recentChild ? "recent" : "nested"} children`, async ({
    page,
  }) => {
    const directory = "C:/Stodex/python-reports"
    await mockStodexServer(page, {
      directory: "C:/Stodex",
      project: {
        id: "proj_picker",
        worktree: recentChild ? `${directory}/src` : "C:/Stodex",
        time: { created: 1 },
        sandboxes: [],
      },
      provider: { all: [], connected: [], default: {} },
      sessions: [],
      pageMessages: () => ({ items: [] }),
    })
    await mockDirectoryPath(page)
    await page.route(
      (url) => url.pathname === "/file",
      async (route) => {
        const base = new URL(route.request().url()).searchParams.get("directory")?.replaceAll("\\", "/")
        const names =
          base === "C:/"
            ? ["Stodex"]
            : base === "C:/Stodex"
              ? ["python-reports"]
              : base === directory
                ? ["src", "tests"]
                : []
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify(
            names.map((name) => ({ name, path: name, absolute: `${base}/${name}`, type: "directory", ignored: false })),
          ),
        })
      },
    )
    await page.goto("/")
    await page
      .getByRole("button", { name: /^(Open project|Add project|添加项目)$/ })
      .last()
      .click()
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("textbox").fill(directory.replaceAll("/", "\\"))
    const exact = dialog.locator('[data-slot="list-item"]').filter({ hasText: /python-reports\/$/ })
    await expect(exact).toBeVisible()
    await expect(dialog.locator('[data-slot="list-item"]').first()).toHaveAttribute(
      "data-key",
      directory.replaceAll("/", "\\"),
    )
    await dialog.getByRole("textbox").press("Enter")
    await expect(dialog).not.toBeVisible()
    await expect(page.getByRole("button", { name: "python-reports", exact: true })).toBeVisible()
    await expect(page).toHaveURL(`/${Buffer.from(directory).toString("base64url")}/session`)
  })
}
