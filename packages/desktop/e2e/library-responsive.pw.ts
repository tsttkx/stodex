import { _electron, expect, test, type Locator } from "@playwright/test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { captureLibraryWindow } from "./library-screenshot"

const require = createRequire(import.meta.url)

test("Library navigation and editor controls fit the desktop window at three widths", async ({ request }, info) => {
  test.setTimeout(360_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  await mkdir(desktop, { recursive: true })
  await writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }))
  const binary = process.env.STODEX_ELECTRON_EXECUTABLE
  const app = await _electron.launch({
    executablePath: binary ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(binary ? [] : [resolve(".")])],
    env: { ...process.env, STODEX_TEST_ROOT: root, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_BACKGROUND: "1" },
    timeout: 60_000,
  })
  try {
    const page = await app.firstWindow()
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible({ timeout: 60_000 })
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const initialized = await request.post(`${server.url}/web/workbench/library/initialize`, { headers: { authorization }, data: {} })
    expect(initialized.ok(), await initialized.text()).toBe(true)
    const { directory } = await initialized.json() as { directory: string }
    const headers = { authorization, "x-stodex-directory": directory }
    const pageTitle = "十一月产品评审会议纪要与下一阶段交付事项"
    const paragraphs = ["正文可以直接编辑。", ...Array.from({ length: 56 }, (_, i) => "编辑段落 " + (i + 1))].join("\n\n")
    const child = await request.put(`${server.url}/web/workbench/item`, { headers, data: { title: "附录", description: "", data: { kind: "page", content: paragraphs } } })
    expect(child.ok(), await child.text()).toBe(true)
    const reference = `<a href="#" data-page-reference="${(await child.json()).id}" data-page-reference-kind="page">附录</a>`
    for (const item of [{ title: "团队资料", data: { kind: "space" } }, { title: pageTitle, data: { kind: "page", content: reference + "\n\n" + paragraphs } }]) {
      const response = await request.put(`${server.url}/web/workbench/item`, { headers, data: { ...item, description: "" } })
      expect(response.ok(), await response.text()).toBe(true)
    }
    const files = ["交付演示.pptx", "进度表.xlsx", "说明.md", "Turtle C 题目与答案.docx", "交互图.html", "预览插图.png", "阅读验收.pdf", "无效.docx"]
    for (const filename of files) {
      const base64 = await readFile(new URL(`./fixtures/library/${filename}`, import.meta.url), "base64")
      const response = await request.post(`${server.url}/web/workbench/library/files`, { headers, data: { filename, base64 } })
      expect(response.ok(), await response.text()).toBe(true)
    }
    await page.locator('[data-action="activity-library"]').click()
    const library = page.locator('.wb-page[data-page="library"]')
    const main = library.locator(".wb-main")
    const nav = library.locator(".wb-navigation")
    const resize = async (width: number) => {
      await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setContentSize(width, 800), width)
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width)
    }
    const checkWritingMargin = async (panel: Locator, name: string) => {
      const editor = panel.getByRole("textbox", { name: "正文", exact: true })
      const line = editor.getByText("编辑段落 28", { exact: true })
      await line.evaluate((element) => element.scrollIntoView({ block: "end" }))
      await line.click()
      await editor.press("End")
      for (const position of ["middle", "end"]) {
        if (position === "end") {
          await editor.press("Control+End")
          await editor.press("Enter")
        }
        await page.keyboard.insertText("继续输入")
        await expect(editor).toBeFocused()
        const measured = await editor.evaluate((editor) => {
          const viewport = editor.closest(".wb-library-editor")!.getBoundingClientRect()
          const panel = editor.closest(".wb-reference-content, .wb-main")!.getBoundingClientRect()
          const caret = getSelection()!.getRangeAt(0).getBoundingClientRect()
          const hit = document.elementFromPoint(viewport.left + viewport.width / 2, panel.bottom - 22)
          return {
            gap: panel.bottom - viewport.bottom,
            blank: !!hit && !editor.closest(".wb-library-editor")!.contains(hit),
            caret: caret.height > 0 && caret.bottom <= viewport.bottom + 1 && caret.top >= viewport.top - 1,
          }
        })
        expect(measured.gap).toBeGreaterThanOrEqual(94)
        expect(measured.blank && measured.caret).toBe(true)
        await captureLibraryWindow(app, info.outputPath("Writing-" + name + "-" + position + ".png"))
      }
    }
    const inspect = async (name: string) => {
      for (const width of [1440, 1024, 768]) {
        await resize(width)
        const issues = await main.evaluate((main) => {
          const issues: string[] = []
          const toolbars = main.querySelectorAll(".wb-heading, .wb-catalog-toolbar, .wb-space-tabs, .wb-detail-toolbar, .wb-library-toolbar, .wb-md-formatbar, .wb-workbook-formatbar, .wb-workbook-footer, .wb-slide-format, .wb-selection-tools")
          for (const bar of toolbars) {
            const bounds = bar.getBoundingClientRect()
            if (!bounds.width || !bounds.height) continue
            for (const control of bar.querySelectorAll('button, input:not([type=hidden]), [role=status], select')) {
              const rect = control.getBoundingClientRect()
              if (!rect.width || !rect.height || getComputedStyle(control).visibility === "hidden") continue
              // A scrollable tab strip can intentionally have controls beyond its visible edge.
              let node = control.parentElement
              while (node && node !== bar && !["auto", "scroll"].includes(getComputedStyle(node).overflowX)) node = node.parentElement
              if (node !== bar) continue
              const label = control.getAttribute("aria-label") ?? control.textContent?.trim() ?? control.tagName
              if (rect.right > Math.min(innerWidth, bounds.right) + 1 || rect.left < Math.max(0, bounds.left) - 1)
                issues.push(label + " outside " + bar.className)
              if (control.getAttribute("role") !== "status" || !label) continue
              const text = document.createRange()
              text.selectNodeContents(control)
              if (text.getClientRects().length > 1) issues.push(label + " wraps")
            }
          }
          return issues
        })
        expect.soft(issues, name + " at " + width).toEqual([])
        if (name === pageTitle) {
          const title = main.getByRole("textbox", { name: "标题", exact: true })
          const box = await title.evaluate((element) => ({ x: element.scrollWidth - element.clientWidth, y: element.scrollHeight - element.clientHeight }))
          expect.soft(Math.max(box.x, box.y), "Full editable title at " + width).toBeLessThanOrEqual(1)
        }
        if (width !== 1024 || issues.length) await captureLibraryWindow(app, info.outputPath(name + "-" + width + ".png"))
      }
      await resize(1440)
    }
    for (const category of ["全部", "你的条目", "收藏", "页面", "幻灯片", "图像", "表格", "回收站", "团队资料"]) {
      await nav.getByRole("button", { name: category, exact: true }).click()
      await expect(main.getByRole("heading", { name: category, exact: true }).first()).toBeVisible()
      await inspect(category)
    }
    await main.getByRole("tab", { name: "内容", exact: true }).click()
    await inspect("空间内容")
    for (const title of [pageTitle, ...files]) {
      await nav.getByRole("button", { name: "全部", exact: true }).click()
      await main.getByRole("button", { name: title, exact: true }).click()
      if (title === pageTitle) await expect(main.getByText("正文可以直接编辑。", { exact: true })).toBeVisible()
      else {
        const file = main.locator(".wb-library-file")
        await expect(file).toBeVisible()
        await expect(file.locator(".wb-library-toolbar")).toBeVisible()
        if (title.endsWith(".xlsx")) await expect(file.getByRole("textbox", { name: "A1", exact: true })).toBeVisible()
        if (title.endsWith(".pptx")) await expect(file.locator(".wb-slide-rail button").first()).toBeVisible()
        if (title === "无效.docx") await expect(file.getByRole("alert")).toContainText("有效的 .docx 文档")
        if (title === "Turtle C 题目与答案.docx") await expect(file.frameLocator("iframe").getByText("Turtle 实操 字母 C", { exact: true })).toBeVisible()
        if (title.endsWith(".md")) await expect(file.getByRole("heading", { name: "资料说明" })).toBeVisible()
        if (title.endsWith(".html")) await expect(file.frameLocator(".web-html-preview > iframe").frameLocator("iframe").getByRole("heading", { name: "网页预览" })).toBeVisible()
        if (title.endsWith(".pdf")) await expect(file.locator(".web-pdf-page canvas:visible").first()).toBeVisible()
        if (title.endsWith(".png")) await expect.poll(() => file.getByRole("img").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(760)
      }
      await inspect(title)
      if (title === pageTitle) {
        await checkWritingMargin(main, "main")
        await main.getByRole("link", { name: "附录", exact: true }).click()
        const pane = library.getByRole("complementary", { name: "右侧资料", exact: true })
        await checkWritingMargin(pane, "right")
        await pane.getByRole("button", { name: "关闭标签页", exact: true }).click()
        await expect(main.locator(".wb-detail-toolbar [role=status]")).toHaveText("已保存")
      }
      if (title.endsWith(".md")) {
        for (const mode of ["rendered", "source"]) {
          if (mode === "source") {
            await main.locator(".wb-library-filename").click()
            await page.getByRole("menuitem", { name: "源码", exact: true }).click()
          }
          const gap = await main.locator(".wb-markdown-writing").evaluate((element) => element.closest(".wb-library-file")!.getBoundingClientRect().bottom - element.getBoundingClientRect().bottom)
          expect(gap, mode + " Markdown writing margin").toBeGreaterThanOrEqual(94)
        }
      }
      if (title.endsWith(".pptx")) {
        await resize(1024)
        await main.getByRole("button", { name: "文件操作", exact: true }).click()
        await expect(page.getByRole("menuitem", { name: "复制文件路径", exact: true })).toBeVisible()
        await page.keyboard.press("Escape")
        await resize(1440)
      }
    }
  } finally {
    await app.close()
  }
})
