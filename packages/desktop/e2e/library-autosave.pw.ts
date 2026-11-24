import { _electron, expect, test } from "@playwright/test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { captureLibraryWindow } from "./library-screenshot"

const require = createRequire(import.meta.url)

test("Library creates and filters Markdown, retains focus during autosave and flushes the final edit on close", async ({ request }, info) => {
  test.setTimeout(150_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  await mkdir(desktop, { recursive: true })
  await writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }))
  const launch = () => _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")],
    env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1" },
    timeout: 60_000,
  })
  let app = await launch()
  try {
    const page = await app.firstWindow()
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = "Basic " + Buffer.from(server.username + ":" + server.password).toString("base64")
    const init = await request.post(server.url + "/web/workbench/library/initialize", { headers: { authorization }, data: {} })
    expect(init.ok()).toBe(true)
    const { directory } = await init.json()
    const headers = { authorization, "x-stodex-directory": directory }
    const seed = await request.put(server.url + "/web/workbench/item", { headers, data: { title: "测试资料空间", description: "", data: { kind: "space" } } })
    expect(seed.ok(), await seed.text()).toBe(true)
    const space = await seed.json()
    await page.locator('[data-action="activity-library"]').click()
    const nav = page.locator(".wb-navigation")
    const main = page.locator(".wb-main")
    await expect(nav.getByRole("button", { name: "文件夹", exact: true })).toHaveCount(0)
    await nav.getByRole("button", { name: "测试资料空间", exact: true }).click()
    const about = main.locator(".wb-space-description")
    await about.fill("自动保存的概览")
    const read = async (id: string) => {
      const response = await request.get(server.url + "/web/workbench/item", { headers, params: { id } })
      expect(response.ok()).toBe(true)
      return await response.json()
    }
    await expect.poll(async () => (await read(space.id)).description).toBe("自动保存的概览")
    await main.locator(".wb-space-heading-actions").getByRole("button", { name: "新建", exact: true }).click()
    await page.getByRole("menuitem", { name: "Markdown 文件", exact: true }).click()
    const editor = main.getByRole("textbox", { name: "正文", exact: true })
    await expect(editor).toBeEditable()
    const listing = await request.get(server.url + "/web/workbench", { headers })
    const id = (await listing.json()).items.find((item: { title: string }) => item.title === "无标题.md").id
    const bytes = async () => readFile(resolve(directory, (await read(id)).data.path), "utf8")
    expect((await read(id)).parentID).toBe(space.id)
    expect(await bytes()).toBe("")
    await editor.fill("第一版")
    await expect.poll(bytes).toBe("第一版")
    await expect(editor).toBeFocused()
    await page.keyboard.press("End")
    await page.keyboard.insertText("。第二版")
    await nav.getByRole("button", { name: "你的条目", exact: true }).click()
    await main.getByRole("tab", { name: "Markdown 文件", exact: true }).click()
    await expect(main.locator("[data-item-id]")).toHaveCount(1)
    expect(await bytes()).toBe("第一版。第二版")
    const recent = nav.getByRole("button", { name: "最近", exact: true })
    await recent.click()
    await expect(recent).toHaveAttribute("aria-expanded", "false")
    await expect(nav.getByRole("button", { name: "无标题.md", exact: true })).toBeHidden()
    const search = main.getByRole("searchbox")
    await search.click()
    const mouseBounds = await search.boundingBox()
    await page.keyboard.press("Tab")
    await page.keyboard.press("Shift+Tab")
    await expect(search).toBeFocused()
    expect(await search.boundingBox()).toEqual(mouseBounds)
    expect(await search.evaluate((field) => getComputedStyle(field).outlineStyle)).toBe("none")
    expect(await search.evaluate((field) => getComputedStyle(field.parentElement!).borderColor)).not.toBe("transparent")
    await captureLibraryWindow(app, info.outputPath("markdown-filter.png"))
    await nav.getByRole("button", { name: "创建", exact: true }).click()
    await page.getByRole("menuitem", { name: "创建页面", exact: true }).click()
    const body = main.locator(".wb-page-content")
    await body.fill("图像上面的文字")
    await main.getByRole("textbox", { name: "标题", exact: true }).fill("编辑器验收")
    await main.getByRole("button", { name: "插入图片", exact: true }).click()
    const block = body.locator("[data-page-image-block]")
    await expect(block).toHaveCount(1)
    await expect(block.getByRole("button", { name: "生成", exact: true })).toBeDisabled()
    await captureLibraryWindow(app, info.outputPath("image-block.png"))
    await block.getByRole("button", { name: "添加图片", exact: true }).click()
    await page.getByRole("dialog", { name: "插入图片", exact: true }).locator('input[type="file"]').setInputFiles(
      fileURLToPath(new URL("./fixtures/library/预览插图.png", import.meta.url)))
    await expect(body.getByRole("img", { name: "预览插图.png", exact: true })).toHaveAttribute("src", /^data:image/)
    await expect(block).toHaveCount(0)
    await main.getByRole("button", { name: "已打开的标签页", exact: true }).click()
    await page.locator(".wb-new-tab-action").click()
    const right = page.locator(".wb-reference-pane")
    await right.getByRole("button", { name: /无标题.md/ }).click()
    await expect(right).toContainText("第一版。第二版")
    await expect(body).toContainText("图像上面的文字")
    await captureLibraryWindow(app, info.outputPath("right-pane.png"))
    await right.getByRole("button", { name: "收起右侧栏" }).click()
    await expect(right).toBeHidden()
    await main.getByRole("button", { name: "已打开的标签页", exact: true }).click()
    await captureLibraryWindow(app, info.outputPath("open-tabs.png"))
    await page.getByRole("menuitem", { name: "无标题.md", exact: true }).click()
    await expect(right).toContainText("第一版。第二版")
    await nav.getByRole("button", { name: "你的条目", exact: true }).click()
    await main.getByRole("tab", { name: "Markdown 文件", exact: true }).click()
    await main.getByRole("button", { name: "无标题.md", exact: true }).click()
    await expect(editor).toHaveText("第一版。第二版")
    let rejectNextWrite = true
    await page.route("**/web/workbench/library/files*", async (route) => {
      if (rejectNextWrite && route.request().method() === "POST") {
        rejectNextWrite = false
        return route.fulfill({ status: 503, contentType: "text/plain", body: "Save temporarily unavailable" })
      }
      await route.continue()
    })
    await editor.fill("失败后重试")
    await expect(main.getByRole("alert").first()).toBeVisible()
    expect(await bytes()).toBe("第一版。第二版")
    await main.locator(".wb-library-filename").click()
    await page.getByRole("menuitem", { name: "保存", exact: true }).click()
    await expect.poll(bytes).toBe("失败后重试")
    await editor.fill("立即关闭也保存")
    const closed = page.waitForEvent("close")
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].close() })
    await closed
    await app.close()
    app = await launch()
    const reopened = await app.firstWindow()
    await reopened.locator('[data-action="activity-library"]').click()
    const navigation = reopened.locator(".wb-navigation")
    await expect(navigation.getByRole("button", { name: "最近", exact: true })).toHaveAttribute("aria-expanded", "false")
    await navigation.getByRole("button", { name: "你的条目", exact: true }).click()
    await reopened.getByRole("tab", { name: "Markdown 文件", exact: true }).click()
    await reopened.locator(".wb-main").getByRole("button", { name: "无标题.md", exact: true }).click()
    await expect(reopened.getByRole("textbox", { name: "正文", exact: true })).toHaveText("立即关闭也保存")
  } finally {
    await app.evaluate(({ app }) => app.exit(0)).catch(() => undefined)
  }
})
