import { _electron, expect, test } from "@playwright/test"
import { captureLibraryWindow } from "./library-screenshot"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"

const require = createRequire(import.meta.url)

test("native library edits uploaded Markdown in place and preserves its source bytes and history", async ({ request }, info) => {
  test.setTimeout(210_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  const project = info.outputPath("project")
  const name = "含中文 已校对.markdown"
  const projectFile = resolve(project, name)
  const original = "\uFEFF# 检查 Markdown\r\n\r\n最初的文字。\n\n[保留链接](https://example.com/path \"保留标题\")\r\n\r\n| 编号 | 结论 |\r\n| :--- | ---: |\r\n| 42 | **已核验** |\r\n" +
    Array.from({ length: 32 }, (_, index) => `\r\n待核查的正文段落 ${index + 1}。\r\n`).join("")
  const updated = original.replace("最初", "原地修改")
  await Promise.all([mkdir(desktop, { recursive: true }), mkdir(project, { recursive: true })])
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: ["library-markdown-edit"] })),
    writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({
      language: JSON.stringify({ locale: "zh" }),
      server: JSON.stringify({ projects: { local: [{ worktree: project, expanded: false }] } }),
    })),
    writeFile(projectFile, original),
  ])
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])],
    env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1" },
    timeout: 60_000,
  })
  try {
    const page = await app.firstWindow()
    const nativeDialogs: string[] = []
    page.on("dialog", async (dialog) => {
      nativeDialogs.push(dialog.type())
      await dialog.dismiss()
    })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1360, 910))
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const init = await request.post(`${server.url}/web/workbench/library/initialize`, { headers: { authorization }, data: {} })
    expect(init.ok(), await init.text()).toBe(true)
    const { directory } = await init.json() as { directory: string }
    const headers = { authorization, "x-stodex-directory": directory }
    await page.locator('[data-action="activity-library"]').click()
    const library = page.locator('.wb-page[data-page="library"]')
    const main = library.locator(".wb-main")
    const viewer = main.locator(".wb-library-file")
    await library.locator(".wb-navigation").getByRole("button", { name: "创建", exact: true }).click()
    const chooser = page.waitForEvent("filechooser")
    await page.getByRole("menuitem", { name: "上传本地文件", exact: true }).click()
    await (await chooser).setFiles(projectFile)
    const entry = main.getByRole("button", { name, exact: true })
    const id = await entry.getAttribute("data-item-id")
    expect(id).toMatch(/^wsi_/)
    await entry.click()
    const history = async () => {
      const response = await request.get(`${server.url}/web/workbench/library/history`, { headers, params: { id: id! } })
      expect(response.ok(), await response.text()).toBe(true)
      return await response.json() as { id: string; revision: string; versionPath?: string; data: { path: string } }[]
    }
    const [before] = await history()
    const content = viewer.getByRole("textbox", { name: "正文", exact: true })
    await expect(content.getByRole("heading", { name: "检查 Markdown", exact: true })).toBeVisible()
    await expect(viewer.getByRole("link", { name: "保留链接", exact: true })).toHaveAttribute("href", "https://example.com/path")
    await expect(viewer.getByRole("cell", { name: "已核验", exact: true })).toBeVisible()
    const paragraph = viewer.getByText("最初的文字。", { exact: true })
    const position = await paragraph.boundingBox()
    const table = viewer.getByRole("table")
    const tablePosition = await table.boundingBox()
    await paragraph.click({ position: { x: 2, y: 8 } })
    await expect(content).toBeFocused()
    expect(await paragraph.boundingBox()).toEqual(position)
    expect(await table.boundingBox()).toEqual(tablePosition)
    await page.keyboard.press("Home")
    await page.keyboard.press("Shift+ArrowRight")
    await page.keyboard.press("Shift+ArrowRight")
    await page.keyboard.insertText("原地修改")
    await expect(content).toContainText("原地修改的文字。")
    await page.keyboard.press("Escape")
    await expect(content).toBeFocused()
    const stay = page.getByRole("dialog", { name: "放弃未保存的修改？", exact: true })
    await expect.poll(async () => (await history())[0].revision).not.toBe(before.revision)
    await expect(viewer.getByText("原地修改的文字。", { exact: true })).toBeVisible()
    await expect(content).toBeEditable()
    const [saved, archived] = await history()
    expect(saved.id).toBe(id)
    expect(saved.revision).not.toBe(before.revision)
    expect(saved.data.path).not.toBe(before.data.path)
    expect(resolve(directory, saved.data.path)).toContain(name)
    expect(archived.revision).toBe(before.revision)
    expect(await readFile(resolve(directory, archived.versionPath!))).toEqual(Buffer.from(original))
    expect(await readFile(resolve(directory, saved.data.path))).toEqual(Buffer.from(updated))
    expect(await readFile(projectFile)).toEqual(Buffer.from(original))

    const download = info.outputPath(name)
    await app.evaluate(({ BrowserWindow }, destination) => {
      BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_event, item) => item.setSavePath(destination))
    }, download)
    await viewer.getByRole("button", { name: "下载文件", exact: true }).click()
    await expect.poll(() => readFile(download).then((bytes) => bytes.equals(Buffer.from(updated)), () => false)).toBe(true)

    const fileMenu = viewer.getByRole("button", { name, exact: true })
    await fileMenu.click()
    await page.getByRole("menuitem", { name: "版本历史记录", exact: true }).click()
    const revisions = library.getByRole("complementary", { name: "版本历史记录", exact: true })
    await revisions.getByRole("button", { name: /初始版本|已保存版本/ }).click()
    await expect(library.getByRole("region", { name: "历史版本预览", exact: true })).toContainText("最初的文字。")
    await revisions.getByRole("button", { name: "关闭", exact: true }).click()

    await content.getByText("原地修改的文字。", { exact: true }).click()
    await page.keyboard.press("End")
    await page.keyboard.press("Enter")
    await page.keyboard.insertText("新的一段。")
    await page.keyboard.press("Shift+Enter")
    await page.keyboard.insertText("换行后继续写。")
    await expect.poll(async () => (await history())[0].revision).not.toBe(saved.revision)
    await expect(content.locator("p", { hasText: "新的一段。" }).locator("br")).toHaveCount(1)
    await expect(content.getByText("换行后继续写。", { exact: false })).toBeVisible()
    await expect(viewer.getByRole("link", { name: "保留链接", exact: true })).toHaveAttribute("href", "https://example.com/path")
    await expect(viewer.getByRole("cell", { name: "已核验", exact: true })).toBeVisible()
    const tail = content.getByText("待核查的正文段落 32。", { exact: true })
    await tail.scrollIntoViewIfNeeded()
    const scrolling = viewer.locator(".web-file-preview-text")
    const scrolled = await scrolling.evaluate((element) => element.scrollTop)
    expect(scrolled).toBeGreaterThan(0)
    const tailPosition = await tail.boundingBox()
    await tail.click()
    await expect(content).toBeFocused()
    expect(await tail.boundingBox()).toEqual(tailPosition)
    expect(await scrolling.evaluate((element) => element.scrollTop)).toBe(scrolled)

    const [withParagraphs] = await history()
    await page.keyboard.press("Control+a")
    await page.keyboard.insertText("保留未保存的文本。")
    await expect(content).toContainText("保留未保存的文本。")
    await fileMenu.click()
    await expect(page.getByRole("menuitem", { name: "保存", exact: true })).toBeDisabled()
    await page.getByRole("menuitem", { name: "源码", exact: true }).click()
    await expect(viewer.getByRole("textbox", { name: "尚未保存的编辑文字", exact: true })).toHaveValue("保留未保存的文本。")
    await fileMenu.click()
    await page.getByRole("menuitem", { name: "取消", exact: true }).click()
    await expect(stay).toHaveCount(1)
    await expect(page.getByRole("dialog")).toHaveCount(1)
    expect(nativeDialogs).toEqual([])
    await captureLibraryWindow(app, info.outputPath("Markdown-放弃修改确认.png"))
    await stay.getByRole("button", { name: "继续编辑", exact: true }).click()
    await expect(stay).toBeHidden()
    const sourceLine = viewer.locator(".monaco-editor .view-line").first()
    await expect(sourceLine).toBeVisible()
    await sourceLine.click()
    await page.keyboard.press("Control+End")
    await page.keyboard.press("Enter")
    await page.keyboard.insertText("保留未保存的文本。")
    await expect.poll(async () => {
      const [version] = await history()
      return readFile(resolve(directory, version.data.path), "utf8")
    }).toContain("保留未保存的文本。")
    await fileMenu.click()
    await page.getByRole("menuitem", { name: "取消", exact: true }).click()
    await expect(content.getByText("保留未保存的文本。", { exact: true })).toBeVisible()
    const [sourceSaved] = await history()
    const sourceBytes = await readFile(resolve(directory, withParagraphs.data.path))
    expect(await readFile(resolve(directory, sourceSaved.data.path))).toEqual(Buffer.concat([
      sourceBytes, Buffer.from("\r\n保留未保存的文本。"),
    ]))
  } finally {
    await app.close()
  }
})
