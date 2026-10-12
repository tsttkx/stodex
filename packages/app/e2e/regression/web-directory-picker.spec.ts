import { expect, test, type Page } from "@playwright/test"
import { mockStodexServer } from "../utils/mock-server"
import { fixture } from "../smoke/session-timeline.fixture"

async function openPicker(page: Page, many = false) {
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [],
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.pathname === "/file",
    async (route) => {
      const base = new URL(route.request().url()).searchParams.get("directory")?.replaceAll("\\", "/") ?? ""
      const names =
        base === "C:/"
          ? ["Stodex"]
          : base === "C:/Stodex"
            ? ["SmokeProject", "another project"]
            : base === fixture.directory
              ? [
                  "空目录 Project",
                  "nested",
                  ...(many ? Array.from({ length: 120 }, (_, i) => `folder-${String(i).padStart(3, "0")}`) : []),
                ]
              : base === `${fixture.directory}/nested`
                ? ["deep folder"]
                : []
      await route.fulfill({
        json: names.map((name) => ({
          name,
          path: name,
          absolute: `${base.replace(/\/$/, "")}/${name}`,
          type: "directory",
          ignored: false,
        })),
      })
    },
  )
  await page.addInitScript(
    ({ server, directory }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([{ type: "draft", draftID: "web_picker", server, directory }]),
      )
    },
    { server: fixture.serverKey, directory: fixture.directory },
  )
  await page.goto("/new-session?draftId=web_picker")
  await page.locator('[data-action="prompt-project"]').click()
  await page.getByRole("menuitem", { name: /New project|新建项目/ }).click()
  await page
    .locator('[data-component="web-create-project"]')
    .getByRole("button", { name: /^(Add|添加)$/ })
    .click()
  const dialog = page.locator('[role="dialog"].directory-picker-v2')
  await expect(dialog).toHaveClass(/directory-picker-v2/)
  await expect(dialog.getByRole("combobox")).toHaveValue(fixture.directory.replaceAll("/", "\\"))
  await expect(dialog.getByRole("button", { name: /Select folder|选择文件夹/ })).toBeEnabled()
  return dialog
}

async function draftDirectory(page: Page) {
  return page.evaluate(
    () =>
      JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]").find(
        (tab: { draftID?: string }) => tab.draftID === "web_picker",
      )?.directory as string | undefined,
  )
}

test("Web selects a Chinese empty folder by clicking the browser without entering a path", async ({ page }) => {
  const dialog = await openPicker(page)
  await dialog.getByRole("treeitem", { name: "空目录 Project", exact: true }).click()
  await expect(dialog.locator(".directory-picker-v2-selection")).toHaveText(
    `${fixture.directory}/空目录 Project`.replaceAll("/", "\\"),
  )
  await dialog.getByRole("button", { name: /Select folder|选择文件夹/ }).click()
  await expect(dialog).not.toBeVisible()
  await page.getByRole("button", { name: /Create project|创建项目/ }).click()
  await expect.poll(() => draftDirectory(page)).toBe(`${fixture.directory}/空目录 Project`.replaceAll("/", "\\"))
})

test("Web expands a nested folder and selects the clicked child", async ({ page }) => {
  const dialog = await openPicker(page)
  await dialog.getByRole("treeitem", { name: "nested", exact: true }).click()
  const child = dialog.getByRole("treeitem", { name: "deep folder", exact: true })
  await expect(child).toBeVisible()
  await child.click()
  await dialog.getByRole("button", { name: /Select folder|选择文件夹/ }).click()
  await page.getByRole("button", { name: /Create project|创建项目/ }).click()
  await expect.poll(() => draftDirectory(page)).toBe(`${fixture.directory}/nested/deep folder`.replaceAll("/", "\\"))
})

test("Web browses parent and drive root and can select the root", async ({ page }) => {
  const dialog = await openPicker(page)
  await dialog.getByRole("button", { name: /^(Parent|上级目录)$/ }).click()
  await expect(dialog.getByRole("combobox")).toHaveValue("C:\\Stodex")
  await expect(dialog.getByRole("treeitem", { name: "another project", exact: true })).toBeVisible()
  await dialog.getByRole("button", { name: /^(Root|根目录)$/ }).click()
  await expect(dialog.getByRole("combobox")).toHaveValue("C:\\")
  await dialog.getByRole("button", { name: /Select folder|选择文件夹/ }).click()
  await page.getByRole("button", { name: /Create project|创建项目/ }).click()
  await expect.poll(() => draftDirectory(page)).toBe("C:\\")
})

test("Web directory browser stays within a short mobile viewport and scrolls its folders", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 420 })
  const dialog = await openPicker(page, true)
  const box = await dialog.boundingBox()
  expect(box).not.toBeNull()
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.y).toBeGreaterThanOrEqual(0)
  expect(box!.x + box!.width).toBeLessThanOrEqual(390)
  expect(box!.y + box!.height).toBeLessThanOrEqual(420)
  const scroller = dialog.locator("[data-file-tree-virtualized-scroll]")
  await expect(scroller).toBeVisible()
  await scroller.hover()
  await page.mouse.wheel(0, 500)
  await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(0)
  await expect(dialog.getByRole("button", { name: /Select folder|选择文件夹/ })).toBeInViewport()
  await dialog.getByRole("button", { name: /Cancel|取消/ }).click()
  await expect.poll(() => draftDirectory(page)).toBe(fixture.directory)
})
