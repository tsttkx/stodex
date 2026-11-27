import { _electron, expect, test, type Locator } from "@playwright/test"
import { mkdir, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { captureLibraryWindow } from "./library-screenshot"

const require = createRequire(import.meta.url)

test("native library keeps inline menus by the caret and recovers references at desktop and narrow widths", async ({ request }, info) => {
  test.setTimeout(240_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  await mkdir(desktop, { recursive: true })
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: ["library-reference-pane-edges"] })),
    writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) })),
  ])
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])],
    env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1" },
    timeout: 60_000,
  })
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setContentSize(1460, 900)
    })
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const init = await request.post(`${server.url}/web/workbench/library/initialize`, {
      headers: { authorization }, data: {},
    })
    expect(init.ok(), await init.text()).toBe(true)
    const { directory } = await init.json() as { directory: string }
    const headers = { authorization, "x-stodex-directory": directory }
    const savePage = async (title: string, content: string) => {
      const response = await request.put(`${server.url}/web/workbench/item`, {
        headers, data: { title, description: "", data: { kind: "page", content } },
      })
      expect(response.ok(), await response.text()).toBe(true)
      return await response.json() as { id: string }
    }
    const marker = "菜单定位验收行"
    const filler = Array.from({ length: 22 }, (_, index) => `滚动测试 第${index + 1}行`).join("\n\n")
    const menuContent = [filler, marker, filler].join("\n\n")
    const child = await savePage("右栏验收子页", `子页正文\n\n${menuContent}`)
    const attachment = "回收站边界.txt"
    const attachmentText = "恢复后的原始文件内容。"
    const uploaded = await request.post(`${server.url}/web/workbench/library/files`, {
      headers, data: { filename: attachment, base64: Buffer.from(attachmentText).toString("base64") },
    })
    expect(uploaded.ok(), await uploaded.text()).toBe(true)
    const file = await uploaded.json() as { id: string; revision: string }
    const changeTrash = async (action: "trash" | "restore", revision: string) => {
      const response = await request.post(`${server.url}/web/workbench/library/item`, {
        headers, data: { id: file.id, expectedRevision: revision, action },
      })
      expect(response.ok(), await response.text()).toBe(true)
      return await response.json() as { revision: string; deletedAt?: number }
    }
    const trashed = await changeTrash("trash", file.revision)
    expect(trashed.deletedAt).toBeGreaterThan(0)
    const parentTitle = "右栏边界验收"
    await savePage(parentTitle, [
      "主区正文",
      `<a href="#" data-page-reference="${child.id}" data-page-reference-kind="page">打开子页</a>`,
      `<a href="#" data-page-reference="${file.id}" data-page-reference-kind="file">打开文件</a>`,
      menuContent,
    ].join("\n\n"))

    await page.locator('[data-action="activity-library"]').click()
    const library = page.locator('.wb-page[data-page="library"]')
    const main = library.locator(".wb-main")
    const title = main.getByRole("textbox", { name: "标题", exact: true })
    const pane = library.getByRole("complementary", { name: "右侧资料", exact: true })
    await library.locator(".wb-navigation").getByRole("button", { name: "页面", exact: true }).click()
    await main.getByRole("button", { name: new RegExp(parentTitle) }).click()
    await expect(title).toHaveValue(parentTitle)

    await test.step("open the tab menu, choose a page and preserve both panes when collapsed", async () => {
      const toggle = main.getByRole("button", { name: "已打开的标签页", exact: true })
      const triggerBounds = (await toggle.boundingBox())!
      await toggle.click()
      const menu = page.getByRole("menu")
      await expect(menu.getByRole("menuitem", { name: parentTitle, exact: true })).toBeVisible()
      await expect(pane).toBeHidden()
      await expect(menu.getByRole("menuitem", { name: "新标签页", exact: true })).toHaveCount(2)
      await expect.poll(async () => Math.round((await menu.boundingBox())!.width)).toBe(260)
      const menuRadius = await menu.evaluate(node => getComputedStyle(node).getPropertyValue("--menu-surface-radius").trim())
      expect(menuRadius).toBe("14px")
      await expect(menu).toHaveCSS("border-top-left-radius", menuRadius)
      await expect(menu.getByRole("menuitem").first()).toHaveCSS("min-height", "32px")
      const menuBounds = (await menu.boundingBox())!
      expect(Math.abs(triggerBounds.x + triggerBounds.width - menuBounds.x - menuBounds.width)).toBeLessThanOrEqual(2)
      await captureLibraryWindow(app, info.outputPath("tab-menu.png"), {
        x: Math.floor(menuBounds.x) - 14, y: Math.floor(triggerBounds.y) - 5,
        width: Math.ceil(menuBounds.width) + 24, height: Math.ceil(menuBounds.y + menuBounds.height - triggerBounds.y) + 23,
      })
      await menu.getByRole("menuitem", { name: "新标签页", exact: true }).first().click()
      await pane.getByRole("button", { name: /右栏验收子页/ }).click()
      const rightTitle = pane.getByRole("textbox", { name: "标题", exact: true })
      await expect(rightTitle).toHaveValue("右栏验收子页")
      await expect(title).toHaveValue(parentTitle)
      await captureLibraryWindow(app, info.outputPath("right-pane.png"))
      const scroll = pane.locator(".wb-library-editor")
      const top = await scroll.evaluate((el) => { el.scrollTop = 240; return el.scrollTop })
      expect(top).toBeGreaterThan(0)
      await pane.getByRole("button", { name: "收起右侧栏" }).click()
      await expect(pane).toBeHidden()
      await toggle.click()
      await captureLibraryWindow(app, info.outputPath("open-tabs.png"))
      await menu.getByRole("menuitem", { name: "右栏验收子页", exact: true }).click()
      await expect(rightTitle).toHaveValue("右栏验收子页")
      expect(await scroll.evaluate((el) => el.scrollTop)).toBe(top)
      await pane.getByRole("tab", { name: /右栏验收子页/ }).focus()
      await page.keyboard.press("Escape")
      await expect(pane).toBeHidden()
    })

    const exerciseInlineMenus = async (host: Locator, placement: "above" | "below", reference: string) => {
      const editor = host.locator(".wb-page-content")
      const scroll = host.locator(".wb-library-editor")
      const line = editor.locator("p").filter({ hasText: marker })
      const slash = host.getByRole("menu", { name: "插入内容", exact: true })
      const mention = host.getByRole("group", { name: "引用资料空间", exact: true })
      await line.click()
      await page.keyboard.press("Home")
      await line.evaluate((element, side) => {
        const viewport = element.closest(".wb-library-editor")!
        const gap = side === "below" ? 100 : viewport.clientHeight - 100
        viewport.scrollTop += element.getBoundingClientRect().top - viewport.getBoundingClientRect().top - gap
      }, placement)
      const initialScroll = await scroll.evaluate((element) => element.scrollTop)
      const unchanged = async () => {
        await expect(editor).toBeFocused()
        expect(Math.abs(await scroll.evaluate((element) => element.scrollTop) - initialScroll)).toBeLessThanOrEqual(1)
      }
      const checkBounds = async (menu: Locator) => {
        await expect(menu).toBeVisible()
        await expect(menu).toHaveAttribute("data-side", placement)
        const geometry = () => menu.evaluate((element) => {
          const rect = element.getBoundingClientRect()
          const viewport = element.closest(".wb-library-editor")!.getBoundingClientRect()
          const selection = window.getSelection()
          if (!selection?.rangeCount) return
          const caret = selection.getRangeAt(0).getBoundingClientRect()
          return {
            distances: {
              top: rect.top - Math.max(0, viewport.top),
              bottom: Math.min(innerHeight, viewport.bottom) - rect.bottom,
              left: rect.left - Math.max(0, viewport.left),
              right: Math.min(innerWidth, viewport.right) - rect.right,
              gap: element.getAttribute("data-side") === "above" ? caret.top - rect.bottom : rect.top - caret.bottom,
            },
            menu: rect.toJSON(),
            viewport: viewport.toJSON(),
            caret: caret.toJSON(),
            offsetParent: element instanceof HTMLElement ? element.offsetParent?.className : undefined,
            styles: {
              inline: element.getAttribute("style"),
              position: getComputedStyle(element).position,
              top: getComputedStyle(element).top,
              bottom: getComputedStyle(element).bottom,
              maxHeight: getComputedStyle(element).maxHeight,
              margin: getComputedStyle(element).margin,
            },
          }
        })
        await expect.poll(async () => {
          const measured = await geometry()
          if (!measured) return "No caret"
          if (Object.values(measured.distances).some((distance) => distance < 0)) return measured
          return {}
        }, { message: "Menu edges must stay within the editor viewport and clear the caret" }).toEqual({})
      }

      if (placement === "below") {
        const input = await page.context().newCDPSession(page)
        try {
          for (const [character, menu] of [["/", slash], ["@", mention]] as const) {
            await input.send("Input.imeSetComposition", { text: character, selectionStart: 1, selectionEnd: 1 })
            await expect(line).toHaveText(`${character}${marker}`)
            await expect(menu).toBeHidden()
            await input.send("Input.insertText", { text: character })
            await expect(line).toHaveText(`${character}${marker}`)
            await checkBounds(menu)
            await unchanged()
            await page.keyboard.press("Escape")
            await expect(menu).toBeHidden()
            await page.keyboard.insertText("续")
            await expect(line).toHaveText(`${character}续${marker}`)
            await unchanged()
            await page.keyboard.press("Backspace")
            await page.keyboard.press("Backspace")
            await expect(line).toHaveText(marker)
          }
        } finally {
          await input.detach()
        }
      }

      await page.keyboard.press("/")
      await expect(line).toHaveText(`/${marker}`)
      await checkBounds(slash)
      const command = slash.getByRole("menuitem", { name: "用 AI 生成", exact: true })
      const label = await command.locator(".wb-page-slash-text > :first-child").boundingBox()
      const hint = await command.locator(".wb-page-slash-hint").boundingBox()
      expect(hint!.x).toBeGreaterThan(label!.x + label!.width)
      expect(Math.abs(hint!.y - label!.y)).toBeLessThan(5)
      await unchanged()
      if (placement === "below") await page.screenshot({ path: info.outputPath("Page-Slash-Main.png") })
      await page.keyboard.press("ArrowUp")
      await unchanged()
      await page.keyboard.press("Escape")
      await expect(slash).toBeHidden()
      await expect(line).toHaveText(`/${marker}`)
      await unchanged()
      await page.keyboard.insertText("续")
      await expect(line).toHaveText(`/续${marker}`)
      await expect(slash).toBeHidden()
      await page.keyboard.press("Backspace")
      await expect(line).toHaveText(`/${marker}`)
      await expect(slash).toBeHidden()
      await page.keyboard.press("Backspace")

      await page.keyboard.insertText("@")
      await expect(line).toHaveText(`@${marker}`)
      await checkBounds(mention)
      await unchanged()
      if (placement === "above") await page.screenshot({ path: info.outputPath("Page-Mention-Right.png") })
      const needle = placement === "below" ? "右栏" : "历史"
      const search = (url: URL) => url.pathname === "/experimental/session" && url.searchParams.get("search") === needle
      const release = Promise.withResolvers<void>()
      let loading = false
      const originalEditor = await editor.elementHandle()
      await page.route(search, async (route) => {
        loading = true
        await release.promise
        await route.continue()
      }, { times: 1 })
      try {
        await page.keyboard.insertText(needle)
        await expect(line).toHaveText(`@${needle}${marker}`)
        await expect.poll(() => loading, { message: "The reference search must request cold chat results" }).toBe(true)
        await checkBounds(mention)
        expect(await editor.evaluate((element, original) => element === original, originalEditor)).toBe(true)
        await unchanged()
      } finally {
        release.resolve()
      }
      await page.keyboard.press("ArrowUp")
      await unchanged()
      await page.keyboard.press("Escape")
      await expect(mention).toBeHidden()
      await expect(line).toHaveText(`@${needle}${marker}`)
      await unchanged()
      await page.keyboard.insertText("续")
      await expect(line).toHaveText(`@${needle}续${marker}`)
      await expect(mention).toBeHidden()
      for (let index = 0; index < 4; index++) await page.keyboard.press("Backspace")
      await expect(line).toHaveText(marker)
      await page.keyboard.insertText(`@${reference}`)
      await expect(mention.getByRole("button", { name: reference, exact: true })).toBeVisible()
      await page.keyboard.press("Enter")
      await expect(mention).toBeHidden()
      await expect(line.getByRole("link", { name: reference, exact: true })).toBeVisible()
      await expect(line).not.toContainText("@")
      await unchanged()
    }
    await exerciseInlineMenus(main, "below", "右栏验收子页")

    await main.getByRole("link", { name: "打开子页", exact: true }).click()
    const childTab = pane.getByRole("tab", { name: "右栏验收子页", exact: true })
    await expect(childTab).toHaveAttribute("aria-selected", "true")
    await expect(pane.getByText("子页正文", { exact: true })).toBeVisible()

    await main.getByRole("link", { name: "打开文件", exact: true }).click()
    await expect(pane.getByRole("alert")).toBeVisible()
    await expect(pane.getByText(attachmentText, { exact: true })).toHaveCount(0)
    await expect(title).toHaveValue(parentTitle)
    const restored = await changeTrash("restore", trashed.revision)
    expect(restored.deletedAt).toBeUndefined()
    await pane.getByRole("button", { name: "重试", exact: true }).click()
    await expect(pane.getByRole("tab", { name: attachment, exact: true })).toHaveAttribute("aria-selected", "true")
    await expect(pane.getByRole("alert")).toHaveCount(0)
    await expect(pane.getByText(attachmentText, { exact: true })).toBeVisible()

    const mainEditor = main.getByRole("textbox", { name: "正文", exact: true })
    await mainEditor.press("Escape")
    await expect(mainEditor).toBeFocused()
    const fileTab = pane.getByRole("tab", { name: attachment, exact: true })
    await expect(fileTab).toHaveAttribute("aria-selected", "true")
    await fileTab.press("Escape")
    await expect(pane.getByRole("tab", { name: attachment, exact: true })).toHaveCount(0)
    await expect(childTab).toHaveAttribute("aria-selected", "true")
    await expect(title).toHaveValue(parentTitle)

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setContentSize(768, 860)
    })
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(768)
    await expect(pane).toHaveCSS("position", "absolute")
    const viewport = await pane.boundingBox()
    expect(viewport).not.toBeNull()
    expect(viewport!.x).toBeGreaterThanOrEqual(0)
    expect(viewport!.x + viewport!.width).toBeLessThanOrEqual(768)
    await expect(pane.getByText("子页正文", { exact: true })).toBeVisible()
    await exerciseInlineMenus(pane, "above", parentTitle)
    const childEditor = pane.getByRole("textbox", { name: "正文", exact: true })
    await childEditor.press("Control+End")
    await childEditor.press("Escape")
    await expect(childTab).toHaveAttribute("aria-selected", "true")
    await expect(childEditor).toBeFocused()
    await page.keyboard.insertText("，继续编辑")
    await expect(childEditor).toContainText("，继续编辑")
    await childTab.press("Escape")
    await expect(pane).toHaveCount(0)
    await expect(main.getByText("主区正文", { exact: true })).toBeVisible()
  } finally {
    await app.close()
  }
})
