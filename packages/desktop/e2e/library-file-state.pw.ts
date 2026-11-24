import { _electron, expect, test } from "@playwright/test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { captureLibraryWindow } from "./library-screenshot"

const require = createRequire(import.meta.url)

test("native library saves file edits, guards unsaved Office changes, and preserves favorites and project recents", async ({ request }, info) => {
  test.setTimeout(220_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  const projects = ["project-one", "project-two"].map((name) => ({ worktree: info.outputPath(name), expanded: false }))
  await Promise.all([mkdir(desktop, { recursive: true }), ...projects.map((project) => mkdir(project.worktree, { recursive: true }))])
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: ["library-file-state"] })),
    writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({
      language: JSON.stringify({ locale: "zh" }),
      server: JSON.stringify({ projects: { local: projects } }),
    })),
    writeFile(resolve(projects[0].worktree, "README.md"), "# 甲项目说明\n"),
    writeFile(resolve(projects[1].worktree, "README.md"), "# 乙项目说明\n"),
  ])
  const launch = () => _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])],
    env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1" },
    timeout: 60_000,
  })
  let app = await launch()
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1460, 940))
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const init = await request.post(`${server.url}/web/workbench/library/initialize`, {
      headers: { authorization }, data: {},
    })
    expect(init.ok(), await init.text()).toBe(true)
    const { directory } = await init.json() as { directory: string }
    const headers = { authorization, "x-stodex-directory": directory }
    const upload = async (filename: string, base64: string) => {
      const response = await request.post(`${server.url}/web/workbench/library/files`, {
        headers, data: { filename, base64 },
      })
      expect(response.ok(), await response.text()).toBe(true)
      return await response.json() as { id: string; data: { path: string } }
    }
    const read = async (id: string) => {
      const response = await request.get(`${server.url}/web/workbench/item?id=${id}`, { headers })
      expect(response.ok(), await response.text()).toBe(true)
      return await response.json() as { title: string; data: { path: string } }
    }
    const txt = await upload("改名前.txt", Buffer.from("文件正文保留。").toString("base64"))
    const workbookName = "进度表.xlsx"
    const workbook = await upload(workbookName, await readFile(new URL(`./fixtures/library/${workbookName}`, import.meta.url), "base64"))

    await page.locator('[data-action="activity-library"]').click()
    const library = page.locator('.wb-page[data-page="library"]')
    const main = library.locator(".wb-main")
    const navigation = library.locator(".wb-navigation")
    const viewer = main.locator(".wb-library-file")
    const openFile = async (title: string) => {
      await navigation.getByRole("button", { name: "全部", exact: true }).click()
      await main.getByRole("button", { name: title, exact: true }).click()
      await expect(viewer).toBeVisible()
    }
    const rename = async (from: string, to: string) => {
      await viewer.getByRole("button", { name: from, exact: true }).click()
      await page.getByRole("menuitem", { name: "重命名资料", exact: true }).click()
      await viewer.getByRole("textbox", { name: "标题", exact: true }).fill(to)
      await viewer.getByRole("button", { name: "完成", exact: true }).click()
    }
    await test.step("save the changed title of a text file through File actions", async () => {
      await openFile("改名前.txt")
      await rename("改名前.txt", "已改名.txt")
      await viewer.getByRole("button", { name: "文件操作", exact: true }).click()
      await page.getByRole("menuitem", { name: "保存", exact: true }).click()
      await expect.poll(async () => (await read(txt.id)).title).toBe("已改名.txt")
      await openFile("已改名.txt")
      await expect(viewer.getByText("文件正文保留。", { exact: true })).toBeVisible()
    })

    await test.step("autosave workbook edits, including the last cell before leaving and the pending title", async () => {
      await openFile(workbookName)
      const cell = viewer.getByRole("textbox", { name: "A1", exact: true })
      await cell.fill("组合保存验收")
      await expect.poll(async () => (await read(workbook.id)).data.path).not.toBe(workbook.data.path)
      await expect(cell).toBeFocused()
      await rename(workbookName, "已改名进度表.xlsx")
      await cell.fill("合并标题和单元格")
      await expect.poll(async () => (await read(workbook.id)).title).toBe("已改名进度表.xlsx")
      expect((await read(workbook.id)).data.path).not.toBe(workbook.data.path)
      await openFile("已改名进度表.xlsx")
      await expect(cell).toHaveValue("合并标题和单元格")

      await cell.fill("立即切换时保存")
      await navigation.getByRole("button", { name: "全部", exact: true }).click()
      await expect(viewer).toHaveCount(0)
      await openFile("已改名进度表.xlsx")
      await expect(cell).toHaveValue("立即切换时保存")
    })

    await test.step("keep the saved identity of a favorited page with unsaved changes", async () => {
      await navigation.getByRole("button", { name: "创建", exact: true }).click()
      await page.getByRole("menuitem", { name: "创建页面", exact: true }).click()
      const title = "收藏草稿验收"
      const editor = main.getByRole("textbox", { name: "正文", exact: true })
      await main.getByRole("textbox", { name: "标题", exact: true }).fill(title)
      await editor.fill("已保存正文")
      await expect(main.locator(".wb-detail-toolbar [role=status]")).toHaveText("已保存")
      await main.getByRole("button", { name: "资料操作", exact: true }).click()
      await page.getByRole("menuitem", { name: "添加到收藏夹", exact: true }).click()
      await editor.fill("暂未保存的收藏正文")
      await navigation.getByRole("button", { name: "收藏", exact: true }).click()
      await main.locator("button.wb-item").filter({ has: page.getByRole("heading", { name: title, exact: true }) }).click()
      await expect(editor).toHaveText("暂未保存的收藏正文")
    })

    await test.step("opening a recent document changes its highlight in place", async () => {
      const rows = navigation.locator("button.wb-nav-file")
      const order = await rows.allTextContents()
      const doc = navigation.getByRole("button", { name: "已改名.txt", exact: true })
      const position = await doc.boundingBox()
      const captureSidebar = async (filename: string) => {
        const bounds = await navigation.boundingBox()
        if (!bounds) throw new Error("The library sidebar must be visible")
        const png = await app.evaluate(async ({ BrowserWindow }, rect) => {
          const contents = BrowserWindow.getAllWindows()[0].webContents
          await contents.capturePage()
          return (await contents.capturePage({ x: Math.round(rect.x), y: Math.round(rect.y),
            width: Math.round(rect.width), height: Math.round(rect.height) })).toPNG().toString("base64")
        }, bounds)
        await writeFile(info.outputPath(filename), Buffer.from(png, "base64"))
      }
      await captureSidebar("Recents-before-open.png")
      await doc.click()
      await expect(viewer.getByText("文件正文保留。", { exact: true })).toBeVisible()
      await expect(doc).toHaveAttribute("aria-current", "true")
      await expect(rows).toHaveText(order)
      expect((await doc.boundingBox())?.y).toBe(position?.y)
      await captureSidebar("Recents-after-open.png")
      await rename("已改名.txt", "原位改名.txt")
      await viewer.getByRole("button", { name: "文件操作", exact: true }).click()
      await page.getByRole("menuitem", { name: "保存", exact: true }).click()
      await expect(rows).toHaveText(order.map((name) => name === "已改名.txt" ? "原位改名.txt" : name))
    })

    await test.step("reopen each same-named project preview from Recents", async () => {
      for (const [index, project] of projects.entries()) {
        await navigation.getByRole("button", { name: "创建", exact: true }).click()
        await page.getByRole("menuitem", { name: "添加项目文件", exact: true }).click()
        const picker = page.getByRole("dialog", { name: "添加项目文件", exact: true })
        const normalize = (path: string) => path.replaceAll("\\", "/").toLowerCase()
        const matching = async () => (await picker.locator("select option").evaluateAll((entries) =>
          entries.map((entry) => (entry as HTMLOptionElement).value)))
          .find((directory) => normalize(directory) === normalize(project.worktree))
        await expect.poll(matching).toBeTruthy()
        await picker.getByRole("combobox").selectOption({ value: (await matching())! })
        await picker.getByRole("searchbox").fill("README.md")
        await picker.getByRole("button", { name: "README.md", exact: true }).click()
        await expect(viewer.getByRole("heading", { name: index === 0 ? "甲项目说明" : "乙项目说明", exact: true })).toBeVisible()
      }
      const previews = navigation.locator("button.wb-nav-file").getByText("README.md", { exact: true })
      await expect(previews).toHaveCount(2)
      await expect(navigation.locator('button.wb-nav-file[aria-current="true"]').getByText("README.md", { exact: true })).toHaveCount(1)
      await previews.nth(1).click()
      await expect(viewer.getByRole("heading", { name: "甲项目说明", exact: true })).toBeVisible()
      await previews.nth(0).click()
      await expect(viewer.getByRole("heading", { name: "乙项目说明", exact: true })).toBeVisible()
    })
    await test.step("keep recent items in the same order after restarting the desktop client", async () => {
      const order = await navigation.locator("button.wb-nav-file").allTextContents()
      await app.close()
      app = await launch()
      const next = await app.firstWindow()
      await expect(next.locator('[data-component="web-layout"]')).toBeVisible()
      const sidebar = next.locator('.wb-page[data-page="library"] .wb-navigation')
      if (!await sidebar.isVisible()) await next.locator('[data-action="activity-library"]').click()
      await expect(sidebar.locator("button.wb-nav-file")).toHaveText(order)
    })
  } finally {
    await app.close()
  }
})
