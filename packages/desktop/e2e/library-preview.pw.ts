import { _electron, expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test"
import { cp, mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { captureLibraryWindow } from "./library-screenshot"
import { expectCriticalText } from "./library-theme"

const require = createRequire(import.meta.url)

async function selectLibraryProject(picker: Locator, directory: string) {
  const normalized = directory.replaceAll("\\", "/").toLowerCase()
  const options = () => picker.locator("select option").evaluateAll((entries) => entries.map((entry) => (entry as HTMLOptionElement).value))
  const match = async () => (await options()).find((option) => option.replaceAll("\\", "/").toLowerCase() === normalized)
  await expect.poll(match).toBeTruthy()
  await picker.getByRole("combobox").selectOption({ value: (await match())! })
  await expect.poll(() => picker.evaluate((dialog) => dialog.scrollWidth - dialog.clientWidth)).toBeLessThanOrEqual(1)
}

async function readTableCopy(app: ElectronApplication, page: Page, expected: RegExp) {
  const sheet = page.getByRole("dialog", { name: "复制内容", exact: true })
  const read = async () => await sheet.isVisible()
    ? sheet.getByRole("textbox", { name: "复制内容", exact: true }).inputValue()
    : app.evaluate(({ clipboard }) => clipboard.readText())
  let value = ""
  await expect.poll(async () => {
    value = await read()
    return value
  }).toMatch(expected)
  if (await sheet.isVisible()) {
    await sheet.press("Escape")
    await expect(sheet).toBeHidden()
  }
  return value
}

async function readTableLink(app: ElectronApplication, page: Page, table: Locator) {
  await expect(table).toHaveAttribute("data-page-table-id", /^[a-f0-9-]{36}$/)
  const anchor = await table.getAttribute("data-page-table-id")
  return new URL(await readTableCopy(app, page, new RegExp(`^stodex://open-table\\?item=.+&table=${anchor}$`)))
}

async function chooseTableRadio(page: Page, label: string) {
  const choice = page.getByRole("menuitemradio", { name: label, exact: true })
  const menu = page.getByRole("menu").filter({ has: choice })
  await expect.poll(() => menu.evaluate((element) => element.contains(document.activeElement))).toBe(true)
  await page.keyboard.press("Home")
  await expect(menu.getByRole("menuitemradio").first()).toBeFocused()
  const before = await choice.evaluate((item) => Array.from(item.closest('[role="menu"]')!.querySelectorAll('[role="menuitemradio"]')).indexOf(item))
  for (let index = 0; index < before; index++) await page.keyboard.press("ArrowDown")
  await expect(choice).toBeFocused()
  await page.keyboard.press("Enter")
}

async function prepareLibraryWindow(app: ElectronApplication, width: number, height: number) {
  const visible = await app.evaluate(({ BrowserWindow }, size) => {
    const window = BrowserWindow.getAllWindows()[0]
    window.setContentSize(size.width, size.height)
    // Register the test window as the deep-link target without activating it on the desktop.
    window.emit("focus")
    return window.isVisible()
  }, { width, height })
  expect(visible).toBe(false)
}

test("native table width and cell menus tolerate consecutive keyboard and mouse actions", async ({ request }, info) => {
  test.setTimeout(180_000)
  const root = info.outputPath("profile")
  await mkdir(resolve(root, "desktop"), { recursive: true })
  await writeFile(resolve(root, "desktop/stodex.settings"), JSON.stringify({ windowIds: ["table-menu-focus"] }))
  await writeFile(resolve(root, "desktop/stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }))
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])],
    env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1" },
    timeout: 60_000,
  })
  try {
    const page = await app.firstWindow()
    await prepareLibraryWindow(app, 1569, 861)
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const init = await request.post(`${server.url}/web/workbench/library/initialize`, { headers: { authorization }, data: {} })
    expect(init.ok(), await init.text()).toBe(true)
    const { directory } = await init.json() as { directory: string }
    const title = "表格菜单连续操作"
    const marker = "要移动的格子"
    const created = await request.put(`${server.url}/web/workbench/item`, {
      headers: { authorization, "x-stodex-directory": directory },
      data: { title, description: "", data: { kind: "page", content: `| A | B | C |\n|---|---|---|\n| 1 | ${marker} | 3 |\n| 4 | 5 | 6 |` } },
    })
    expect(created.ok(), await created.text()).toBe(true)

    await page.locator('[data-action="activity-library"]').click()
    const library = page.locator('.wb-page[data-page="library"]')
    await library.locator(".wb-navigation").getByRole("button", { name: "页面", exact: true }).click()
    await library.locator(".wb-main").getByRole("button", { name: new RegExp(title) }).click()
    const table = library.locator(".wb-page-content table")
    const activeCell = table.getByRole("cell", { name: marker, exact: true })
    await activeCell.click()
    const blockButton = library.getByRole("button", { name: "表格操作", exact: true })
    const blockMenu = page.getByRole("menu").filter({ has: page.getByRole("menuitem", { name: "复制为 Markdown", exact: true }) })
    await test.step("opening autofocus preserves a row focused before the next keystroke", async () => {
      await blockButton.evaluate(async (button: HTMLButtonElement) => {
        button.focus()
        button.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse", button: 0, bubbles: true, cancelable: true }))
        await Promise.resolve()
        const width = document.querySelector<HTMLElement>('.wb-table-block-menu [data-table-setting="pageTableWidth"]')
        if (!width) throw new Error("Table width submenu trigger is missing")
        width.focus()
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      })
      await expect(blockMenu.getByRole("menuitem", { name: /^宽度/ })).toBeFocused()
      await page.keyboard.press("ArrowRight")
      const width = page.getByRole("menuitemradio", { name: "占满正文", exact: true })
      await expect(width).toBeFocused()
      await page.keyboard.press("Enter")
      await expect(blockMenu).toBeHidden()
    })
    await test.step("deferred initial focus leaves a rapidly opened submenu available", async () => {
      // Deliver both inputs in one task so the root's deferred initial focus cannot run between them.
      const expanded = await blockButton.evaluate(async (button: HTMLButtonElement) => {
        button.focus()
        button.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse", button: 0, bubbles: true, cancelable: true }))
        await Promise.resolve()
        const width = document.querySelector<HTMLElement>('.wb-table-block-menu [role="menuitem"][aria-haspopup="true"]')
        if (!width) throw new Error("Table width submenu trigger is missing")
        width.focus()
        width.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }))
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        return width.getAttribute("aria-expanded")
      })
      expect(expanded).toBe("true")
      // Exercise the root menu's late autofocus even on machines where it ran before ArrowRight.
      await blockMenu.focus()
      await expect(page.getByRole("menuitemradio", { name: "占满正文", exact: true })).toBeFocused()
      await page.keyboard.press("ArrowDown")
      await expect(page.getByRole("menuitemradio", { name: "适应内容", exact: true })).toBeFocused()
      await page.keyboard.press("Enter")
      await expect(blockMenu).toBeHidden()
      await expect(table).toHaveAttribute("data-page-table-width", "content")
    })
    for (const interaction of ["keyboard", "hover", "keyboard"] as const) {
      for (const option of [{ label: "占满正文", width: "page" }, { label: "适应内容", width: "content" }]) await test.step(`${interaction} selects ${option.label}`, async () => {
        await blockButton.click()
        await expectCriticalText(blockMenu.getByRole("menuitem", { name: "删除表格", exact: true }))
        const width = blockMenu.getByRole("menuitem", { name: /^宽度/ })
        if (interaction === "keyboard") await width.press("ArrowRight")
        if (interaction === "hover") await width.hover()
        const choice = page.getByRole("menuitemradio", { name: option.label, exact: true })
        if (interaction === "keyboard") await chooseTableRadio(page, option.label)
        if (interaction === "hover") await choice.click()
        await expect(blockMenu).toBeHidden()
        await expect(table).toHaveAttribute("data-page-table-width", option.width)
      })
    }

    await activeCell.click()
    const rowButton = library.getByRole("button", { name: "行操作", exact: true })
    const columnButton = library.getByRole("button", { name: "列操作", exact: true })
    await rowButton.click()
    const moveDown = page.getByRole("menuitem", { name: "将 1 行向下移动", exact: true })
    await moveDown.click()
    await columnButton.click()
    await page.getByRole("menuitem", { name: "将 1 列右移", exact: true }).click()
    await expect(table.getByRole("row").nth(2).getByRole("cell").nth(2)).toHaveText(marker)
    await expect(activeCell).toHaveAttribute("data-active-table-cell", "")
    await expect.poll(() => activeCell.evaluate((cell) =>
      document.activeElement === cell.closest('[contenteditable="true"]') && cell.contains(window.getSelection()?.anchorNode ?? null),
    )).toBe(true)
    await rowButton.press("Enter")
    await expect(page.getByRole("menuitem", { name: "在所选行上方插入 1 行", exact: true })).toBeFocused()
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("ArrowDown")
    await expect(page.getByRole("menuitem", { name: "将 1 行向上移动", exact: true })).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(table.getByRole("row").nth(1).getByRole("cell").nth(2)).toHaveText(marker)
    await expect(activeCell).toHaveAttribute("data-active-table-cell", "")
  } finally {
    await app.close()
  }
})

test("native library opens local documents, downloads original bytes and remembers saved items", async ({ request }, info) => {
  test.setTimeout(900_000)
  const root = info.outputPath("profile")
  const directory = info.outputPath("project")
  const downloadPath = info.outputPath("original.docx")
  await mkdir(resolve(root, "desktop"), { recursive: true })
  await cp(fileURLToPath(new URL("./fixtures/library/", import.meta.url)), directory, { recursive: true })
  const references = process.env.STODEX_LIBRARY_REFERENCE_DIR
  if (references) {
    await cp(resolve(references, "Turtle_C_题目与答案.docx"), resolve(directory, "Turtle_C_题目与答案.docx"))
    await cp(resolve(references, "pelican_day_ride.html"), resolve(directory, "pelican_day_ride.html"))
  }
  await writeFile(resolve(root, "desktop/stodex.settings"), JSON.stringify({ windowIds: ["desktop-library-test"] }))
  await writeFile(resolve(root, "desktop/stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }))

  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])],
    env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1" },
    timeout: 60_000,
  })
  try {
    const page = await app.firstWindow()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await prepareLibraryWindow(app, 1569, 861)
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const headers = {
      authorization,
      "x-stodex-directory": directory,
    }
    const created = await request.post(`${server.url}/session`, { headers, data: { title: "资料空间验收" } })
    expect(created.ok()).toBe(true)
    const session = (await created.json()) as { id: string }
    expect((await request.post(`${server.url}/api/session/${session.id}/runtime/open`, { headers })).ok()).toBe(true)
    await page.addInitScript(
      (value) => {
        if (window === window.top) localStorage.setItem("stodex.desktop.window.desktop-library-test.last-active-url", value)
      },
      `/server/${Buffer.from("sidecar").toString("base64url")}/session/${session.id}?activity=library`,
    )
    const workbenchChunk = /\/assets\/page-[\w-]+\.js$/
    const loadWorkbench = Promise.withResolvers<void>()
    await page.route(workbenchChunk, async (route) => {
      await loadWorkbench.promise
      await route.continue()
    }, { times: 1 })
    await page.reload({ waitUntil: "domcontentloaded" })
    const application = page.locator("#stodex-web-application-surface")
    const pending = application.locator('[data-component="web-application-loading"]')
    try {
      await expect(pending).toBeVisible()
      await expect(pending.getByRole("heading", { name: "资料空间", exact: true })).toBeVisible()
      await expect(pending.getByRole("status")).toHaveCount(1)
      await expect(application.locator('[data-component="session-composer"]')).toHaveCount(0)
      await captureLibraryWindow(app, info.outputPath("Windows-Library-loading.png"))
    } finally {
      loadWorkbench.resolve()
    }
    const library = page.locator('.wb-page[data-page="library"]')
    const navigation = library.locator(".wb-navigation")
    const viewer = library.locator(".wb-library-file")
    await expect(library.getByRole("heading", { name: "全部", exact: true, level: 1 })).toBeVisible()
    const initialized = await request.post(`${server.url}/web/workbench/library/initialize`, { headers: { authorization }, data: {} })
    expect(initialized.ok()).toBe(true)
    const { directory: libraryDirectory } = await initialized.json() as { directory: string }
    const libraryHeaders = { authorization, "x-stodex-directory": libraryDirectory }
    const spacesSection = navigation.getByRole("region", { name: "资料空间", exact: true })
    const spacesToggle = spacesSection.getByRole("button", { name: "资料空间", exact: true })
    const createSpace = spacesSection.getByRole("button", { name: "创建空间", exact: true })
    const trashButton = navigation.getByRole("button", { name: "回收站", exact: true })
    await expect(navigation.getByRole("button", { name: "站点", exact: true })).toHaveCount(0)
    await expect(spacesToggle).toHaveAttribute("aria-expanded", "true")
    await expect(createSpace).toBeVisible()
    await expect(trashButton).toBeInViewport()
    const openProjectFile = async (name: string) => {
      await navigation.getByRole("button", { name: "创建", exact: true }).click()
      await page.getByRole("menuitem", { name: "添加项目文件", exact: true }).click()
      const picker = page.getByRole("dialog", { name: "添加项目文件", exact: true })
      await selectLibraryProject(picker, directory)
      await picker.getByRole("searchbox").fill(name)
      await picker.getByRole("button", { name, exact: true }).click()
      await expect(viewer.getByRole("button", { name, exact: true })).toBeVisible()
      await expect(navigation).toBeVisible()
    }
    const openFileInfo = async (name: string, capture = false) => {
      await viewer.getByRole("button", { name, exact: true }).click()
      const menu = page.getByRole("menu")
      await expect(menu.getByText(name, { exact: true })).toBeVisible()
      if (capture) await captureLibraryWindow(app, info.outputPath("Windows-file-title-menu.png"))
      await menu.getByRole("menuitem", { name: "文件信息", exact: true }).click()
      const details = page.getByRole("dialog", { name: "文件信息", exact: true })
      await expect(details).toBeInViewport()
      await expect(menu).toBeHidden()
      return details
    }
    const expectFileInfo = async (details: Locator, name: string, format: string, path = resolve(directory, name)) => {
      await expect(details.locator("dd")).toHaveText([
        name,
        format,
        new Intl.NumberFormat("zh-CN", { style: "unit", unit: "byte" }).format((await stat(path)).size),
        path.replaceAll("\\", "/"),
      ])
    }

    const filename = "Turtle C 题目与答案.docx"
    const before = await navigation.boundingBox()
    await openProjectFile(filename)
    const fileTitle = viewer.getByRole("button", { name: filename, exact: true })
    await expect(fileTitle).toHaveText("Turtle C 题目与答案")
    await expect(fileTitle).toHaveAttribute("title", filename)
    await expect(viewer.getByRole("button", { name: "返回", exact: true })).toBeHidden()
    const word = viewer.frameLocator('iframe[title$="Turtle C 题目与答案.docx"]')
    await expect(word.getByText("Turtle 实操 字母 C", { exact: true })).toBeVisible()
    await expect(word.getByText("已核对", { exact: true })).toBeVisible()
    const image = word.locator(".stodex-docx img").first()
    await expect.poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBeGreaterThan(100)
    await expect(word.locator(".stodex-docx-wrapper > section")).toHaveCount(2)
    expect(await navigation.boundingBox()).toEqual(before)
    const details = await openFileInfo(filename, true)
    await expectFileInfo(details, filename, "DOCX")
    await expect(details.getByRole("button", { name: "关闭", exact: true })).toBeFocused()
    await captureLibraryWindow(app, info.outputPath("Windows-file-information.png"))
    await page.keyboard.press("Escape")
    await expect(details).toBeHidden()
    await expect(fileTitle).toBeFocused()
    await expect(word.getByText("Turtle 实操 字母 C", { exact: true })).toBeVisible()
    const list = (scope = libraryHeaders) => request.get(`${server.url}/web/workbench`, { headers: scope }).then(async (response) => {
      expect(response.ok()).toBe(true)
      return (await response.json() as { items: { kind: string; title: string; path?: string }[] }).items
    })
    expect(await list()).toEqual([])
    await viewer.getByRole("button", { name: "预览缩放", exact: true }).click()
    await page.getByRole("menuitem", { name: "125%", exact: true }).click()
    await expect(word.locator(".document-frame > div")).toHaveCSS("zoom", "1.25")
    await viewer.getByRole("button", { name: "预览缩放", exact: true }).click()
    await page.getByRole("menuitem", { name: "100%", exact: true }).click()
    await captureLibraryWindow(app, info.outputPath("Windows-Word-preview.png"))

    await app.evaluate(({ BrowserWindow }, destination) => {
      BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_event, item) => item.setSavePath(destination))
    }, downloadPath)
    await viewer.getByRole("button", { name: "下载文件", exact: true }).click()
    const original = await readFile(resolve(directory, filename))
    await expect.poll(() => readFile(downloadPath).then((download) => download.equals(original), () => false)).toBe(true)
    await viewer.getByRole("button", { name: "文件操作", exact: true }).click()
    await page.getByRole("menuitem", { name: "保存到资料空间", exact: true }).click()
    await expect.poll(list).toEqual([expect.objectContaining({ kind: "file", title: filename })])
    expect(await list(headers)).toEqual([])
    const savedPath = (await list())[0].path
    expect(savedPath).toBeTruthy()
    const savedFile = resolve(libraryDirectory, savedPath!)
    expect((await readFile(savedFile)).equals(original)).toBe(true)
    await fileTitle.click()
    await expect(page.getByRole("menuitem", { name: "用默认应用打开", exact: true })).toBeVisible()
    await page.getByRole("menuitem", { name: "返回", exact: true }).click()
    await expect(viewer).toBeHidden()

    await openProjectFile("交互图.html")
    await expect(viewer.locator('.wb-library-filename [data-workbench-icon="code"]')).toBeVisible()
    await expect(navigation.getByRole("button", { name: "交互图.html", exact: true }).locator('[data-workbench-icon="site"]')).toBeVisible()
    const html = viewer.frameLocator(".web-html-preview > iframe").frameLocator("iframe")
    const htmlTitle = html.getByRole("heading", { name: "网页预览" })
    await expect.soft(htmlTitle).toBeVisible()
    if (await htmlTitle.isVisible()) {
      await html.getByRole("button", { name: "点一下" }).press("Enter")
      await expect(html.getByRole("button", { name: "已连接" })).toBeVisible()
    }
    if (references) await test.step("preserves the supplied Word styling and interactive HTML", async () => {
      await openProjectFile("Turtle_C_题目与答案.docx")
      const original = viewer.frameLocator('iframe[title="Turtle_C_题目与答案.docx"]')
      const header = original.locator("td").filter({ hasText: /^得分点$/ })
      const points = original.locator("td").filter({ hasText: /^分值$/ })
      await expect(header).toHaveCSS("background-color", "rgb(237, 242, 247)")
      await expect(header).toHaveCSS("border-top-color", "rgb(217, 217, 217)")
      await expect(header.getByText("得分点", { exact: true })).toHaveCSS("font-weight", "700")
      await expect(points.locator("p")).toHaveCSS("text-align", "center")
      await header.scrollIntoViewIfNeeded()
      await captureLibraryWindow(app, info.outputPath("Windows-Word-table.png"))

      await openProjectFile("pelican_day_ride.html")
      const browser = viewer.frameLocator(".web-html-preview > iframe").frameLocator("iframe")
      const title = browser.getByRole("heading", { name: /骑慢一点/ })
      await expect(title).toBeVisible()
      const previewWidth = (await viewer.boundingBox())!.width
      expect(Math.abs((await viewer.locator(".web-html-preview > iframe").boundingBox())!.width - previewWidth)).toBeLessThan(2)
      await expect(viewer.getByRole("button", { name: "预览缩放", exact: true })).toHaveCount(0)
      await captureLibraryWindow(app, info.outputPath("Windows-HTML-preview.png"))
      const weather = browser.locator("#weatherName")
      await browser.locator('button[data-weather="2"]').click()
      await expect(weather).toHaveText("雨天")
      await expect(weather).toHaveText("晴天", { timeout: 9000 })
    })
    await openProjectFile("阅读验收.pdf")
    await expect(viewer.locator(".web-pdf-page canvas:visible").first()).toBeVisible()
    await openProjectFile("预览插图.png")
    await expect.poll(() => viewer.getByRole("img").evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBe(760)
    await openProjectFile("进度表.xlsx")
    await expect(viewer.getByRole("cell", { name: "42", exact: true })).toBeVisible()
    await viewer.getByRole("combobox", { name: "工作表", exact: true }).selectOption({ label: "明细" })
    await expect(viewer.getByRole("cell", { name: "工作表切换成功" })).toBeVisible()
    await openProjectFile("交付演示.pptx")
    await expect.poll(() => viewer.getByRole("img", { name: "1 / 2" }).evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    await viewer.getByRole("button", { name: "下一页" }).click()
    const lastSlide = viewer.getByRole("img", { name: "2 / 2" })
    await expect(lastSlide).toBeVisible()
    expect(decodeURIComponent((await lastSlide.getAttribute("src"))!)).toContain("Review the second slide")
    const readMarkdown = Promise.withResolvers<void>()
    await page.route(
      (url) => url.pathname === "/file/content" && url.searchParams.get("path") === "说明.md",
      async (route) => {
        await readMarkdown.promise
        await route.continue()
      },
      { times: 1 },
    )
    try {
      await openProjectFile("说明.md")
      const markdownInfo = await openFileInfo("说明.md")
      await expect(markdownInfo.locator("dd").nth(2)).toHaveText("正在加载…")
      readMarkdown.resolve()
      await expectFileInfo(markdownInfo, "说明.md", "MD")
      await markdownInfo.getByRole("button", { name: "关闭", exact: true }).click()
      await expect(markdownInfo).toBeHidden()
    } finally {
      readMarkdown.resolve()
    }
    await expect(viewer.getByRole("heading", { name: "资料说明" })).toBeVisible()
    await openProjectFile("无效.docx")
    await expect(viewer.getByRole("alert")).toContainText("有效的 .docx 文档")
    await navigation.getByRole("button", { name: "加载更多", exact: true }).click()
    await navigation.getByRole("button", { name: filename, exact: true }).click()
    await expect(word.getByText("Turtle 实操 字母 C", { exact: true })).toBeVisible()

    const recentOrder = await navigation.locator(".wb-nav-file").allTextContents()
    await page.reload()
    await navigation.getByRole("button", { name: "加载更多", exact: true }).click()
    await expect(navigation.locator(".wb-nav-file")).toHaveText(recentOrder)
    await expect(navigation.getByRole("button", { name: filename, exact: true })).toBeVisible()
    await navigation.getByRole("button", { name: filename, exact: true }).click()
    await expect(word.getByText("Turtle 实操 字母 C", { exact: true })).toBeVisible()

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(700, 820))
    await expect(viewer).toBeVisible()
    await expect(navigation).toBeHidden()
    const narrowInfo = await openFileInfo(filename)
    await expectFileInfo(narrowInfo, filename, "DOCX", savedFile)
    await narrowInfo.getByRole("button", { name: "关闭", exact: true }).click()
    await expect(narrowInfo).toBeHidden()
    await viewer.getByRole("button", { name: "返回", exact: true }).click()
    await expect(library.getByRole("heading", { name: "全部", exact: true, level: 1 })).toBeVisible()

    await test.step("create a page and reopen the saved file from its category", async () => {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 960))
      await navigation.getByRole("button", { name: "创建", exact: true }).click()
      await page.getByRole("menuitem", { name: "创建页面", exact: true }).click()
      await library.getByLabel("标题", { exact: true }).fill("资料空间验收页")
      const pageToolbar = library.locator("[data-document-toolbar]")
      await expect(pageToolbar.getByRole("button", { name: "资料操作", exact: true })).toHaveText("资料空间验收页")
      await expect(pageToolbar.getByRole("group", { name: "页面编辑工具", exact: true })).toBeVisible()
      await expect(library.getByRole("button", { name: /位于.*资料空间/ })).toBeVisible()
      const editor = library.getByRole("textbox", { name: "正文", exact: true })
      await editor.fill("工作记录")
      await library.getByRole("button", { name: "文字格式", exact: true }).click()
      await page.getByRole("menuitem", { name: "标题", exact: true }).click()
      await expect(editor.getByRole("heading", { name: "工作记录" })).toBeVisible()
      await editor.getByRole("heading", { name: "工作记录", exact: true }).click()
      await page.keyboard.press("End")
      await page.keyboard.press("Shift+Home")
      const selection = library.getByRole("group", { name: "文字格式", exact: true })
      await selection.getByRole("button", { name: "段落类型", exact: true }).click()
      await page.getByRole("menuitemradio", { name: "三级标题", exact: true }).click()
      await expect(editor.getByRole("heading", { name: "工作记录", level: 3 })).toBeVisible()
      await editor.press("Control+End")
      await editor.press("Enter")
      await page.keyboard.insertText("直接在这里编辑。")
      await library.getByRole("group", { name: "页面编辑工具", exact: true })
        .getByRole("button", { name: "表格", exact: true }).click()
      await expect(editor.getByRole("table")).toBeVisible()
      await editor.getByRole("cell").first().click()
      const tableText = "表格也能直接编辑" + Date.now().toString(36)
      await page.keyboard.insertText(tableText)
      await page.keyboard.press("Shift+Home")
      await expect(selection).toBeVisible()
      await selection.getByRole("button", { name: "加粗", exact: true }).click()
      await expect(editor.getByRole("cell").first().locator("b, strong")).toHaveText(tableText)
      const code = selection.getByRole("button", { name: "行内代码", exact: true })
      await code.click()
      await expect(code).toHaveAttribute("aria-pressed", "true")
      await code.click()
      await expect(code).toHaveAttribute("aria-pressed", "false")
      await expect(editor.getByRole("cell").first().locator("code")).toHaveCount(0)
      await expect(selection.getByRole("button", { name: "加粗", exact: true })).toHaveAttribute("aria-pressed", "true")
      await code.click()
      await expect(editor.getByRole("cell").first().locator("code")).toHaveText(tableText)
      await expect(library.locator(".wb-detail-toolbar [role=status]")).toHaveText("已保存")
      await library.getByRole("textbox", { name: "标题", exact: true }).click()
      await expect(selection).toBeHidden()
      await expect(library.getByRole("heading", { name: "工作记录" })).toBeVisible()
      await captureLibraryWindow(app, info.outputPath("Windows-Page-inline.png"))
      const markdownPath = info.outputPath("资料空间验收页.md")
      await app.evaluate(({ BrowserWindow }, destination) => {
        BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_event, item) => item.setSavePath(destination))
      }, markdownPath)
      await library.getByRole("button", { name: "资料操作", exact: true }).click()
      await page.getByRole("menuitem", { name: "下载 Markdown", exact: true }).click()
      await expect.poll(() => readFile(markdownPath, "utf8").catch(() => "")).toContain("### 工作记录")
      const exported = await readFile(markdownPath, "utf8")
      expect(exported).toContain("直接在这里编辑。")
      expect(exported).toContain("`" + tableText + "`")
      expect(exported).toContain("| --- | --- | --- |")

      const pageTable = editor.locator("table")
      const openTableMenu = async () => {
        await pageTable.locator("tr").first().locator("th, td").first().click()
        await library.getByRole("button", { name: "表格操作", exact: true }).click()
        return page.getByRole("menu").filter({ has: page.getByRole("menuitem", { name: "复制为 Markdown", exact: true }) })
      }
      const chooseTableOption = async (category: string, option: string) => {
        const menu = await openTableMenu()
        await menu.getByRole("menuitem", { name: new RegExp(`^${category}`) }).press("ArrowRight")
        await chooseTableRadio(page, option)
        await expect(menu).toBeHidden()
      }
      const tableMenu = await openTableMenu()
      await expect(tableMenu).toContainText("上次保存")
      await captureLibraryWindow(app, info.outputPath("Windows-Page-table-actions.png"))
      await tableMenu.getByRole("menuitem", { name: "复制为 Markdown", exact: true }).click()
      expect(await readTableCopy(app, page, new RegExp(tableText))).toContain("`" + tableText + "`")
      await chooseTableOption("宽度", "适应内容")
      await expect(pageTable).toHaveAttribute("data-page-table-width", "content")
      await chooseTableOption("调整列宽", "自动列宽")
      await expect(pageTable).toHaveAttribute("data-page-table-columns", "auto")
      await chooseTableOption("表头行", "固定")
      await expect(pageTable).toHaveAttribute("data-page-table-row-header", "fixed")
      await chooseTableOption("表头列", "开启")
      await expect(pageTable).toHaveAttribute("data-page-table-column-header", "on")
      await (await openTableMenu()).getByRole("menuitem", { name: "评论表格", exact: true }).click()
      const comment = page.getByRole("dialog", { name: "表格评论", exact: true })
      await comment.getByRole("textbox", { name: "表格评论", exact: true }).fill("表格评论保存后仍可读取")
      await comment.getByRole("button", { name: "保存", exact: true }).click()
      await expect(comment).toBeHidden()
      await expect(library.locator(".wb-detail-toolbar [role=status]")).toHaveText("已保存")
      const tableAttributes = () => pageTable.evaluate((table) =>
        Object.fromEntries(Array.from(table.attributes, (attribute) => [attribute.name, attribute.value])),
      )
      const beforeReopen = await tableAttributes()
      await navigation.getByRole("button", { name: "全部", exact: true }).click()
      await navigation.getByRole("button", { name: "资料空间验收页", exact: true }).click()
      await expect(pageTable).toBeVisible()
      expect(await tableAttributes()).toEqual(beforeReopen)
      await (await openTableMenu()).getByRole("menuitem", { name: "评论表格", exact: true }).click()
      await expect(comment.getByRole("textbox", { name: "表格评论", exact: true })).toHaveValue("表格评论保存后仍可读取")
      await page.keyboard.press("Escape")
      await expect(comment).toBeHidden()
      await (await openTableMenu()).getByRole("menuitem", { name: "复制链接", exact: true }).click()
      const tableLink = await readTableLink(app, page, pageTable)
      expect(tableLink.searchParams.has("project")).toBe(false)
      await navigation.getByRole("button", { name: "全部", exact: true }).click()
      await app.evaluate(({ app }, url) => {
        app.emit("second-instance", {}, [process.execPath, url])
      }, tableLink.href)
      await expect(pageTable).toHaveAttribute("data-page-table-id", tableLink.searchParams.get("table")!)
      await expect(pageTable).toBeInViewport()
      await (await openTableMenu()).getByRole("menuitem", { name: "在下方插入", exact: true }).click()
      await page.keyboard.insertText("在表格下方插入的正文")
      await expect(editor).toContainText("在表格下方插入的正文")
      await (await openTableMenu()).getByRole("menuitem", { name: "删除表格", exact: true }).click()
      await expect(pageTable).toHaveCount(0)
      await expect(library.locator(".wb-detail-toolbar [role=status]")).toHaveText("已保存")

      await test.step("resize the table and keep the active cell through row and column changes", async () => {
        await editor.press("Control+End")
        await editor.press("Enter")
        await library.getByRole("group", { name: "页面编辑工具", exact: true })
          .getByRole("button", { name: "表格", exact: true }).click()
        await expect(pageTable).toBeVisible()
        const cell = (row: number, column: number) => pageTable.locator("tr").nth(row).locator("th, td").nth(column)
        const cells = () => pageTable.evaluate((table) => Array.from((table as HTMLTableElement).rows, (row) =>
          Array.from(row.cells, (cell) => cell.textContent?.trim() ?? ""),
        ))
        const shape = async () => {
          const content = await cells()
          return [content.length, content[0]?.length]
        }
        const control = (kind: "row" | "column" | "add-row" | "add-column") =>
          library.locator(`.wb-page-table-ui .wb-page-table-control[data-table-control="${kind}"]`)
        const operate = async (kind: "row" | "column", option: string) => {
          await control(kind).getByRole("button").click()
          await page.getByRole("menuitem", { name: option, exact: true }).click()
        }
        const columnWidths = () => pageTable.evaluate((table) => Array.from((table as HTMLTableElement).rows[0].cells,
          (cell) => cell.getBoundingClientRect().width))
        const width = () => pageTable.evaluate((table) => table.getBoundingClientRect().width)
        const marker = "乙行乙列移动标记"
        const markerPosition = async () => {
          const content = await cells()
          const row = content.findIndex((row) => row.includes(marker))
          return [row, content[row]?.indexOf(marker)]
        }

        await expect.poll(shape).toEqual([3, 3])
        await cell(1, 0).click()
        await page.keyboard.insertText("短")
        await cell(1, 1).click()
        await page.keyboard.insertText(marker)
        await cell(1, 2).click()
        await page.keyboard.insertText("旁列")
        await chooseTableOption("宽度", "占满正文")
        const fullWidth = await width()
        expect(fullWidth).toBeGreaterThan(400)
        await chooseTableOption("宽度", "适应内容")
        await expect.poll(width).toBeLessThan(fullWidth - 30)
        await chooseTableOption("调整列宽", "等宽")
        await expect.poll(async () => {
          const sizes = await columnWidths()
          return Math.max(...sizes) - Math.min(...sizes)
        }).toBeLessThan(2)
        await chooseTableOption("调整列宽", "自动列宽")
        await expect.poll(async () => {
          const sizes = await columnWidths()
          return Math.abs(sizes[0] - sizes[1])
        }).toBeGreaterThan(5)
        const beforeDistribute = await columnWidths()
        await cell(1, 0).click()
        await cell(1, 1).click({ modifiers: ["Shift"] })
        await operate("column", "平均分配所选列宽")
        await expect.poll(async () => {
          const sizes = await columnWidths()
          return Math.abs(sizes[0] - sizes[1])
        }).toBeLessThan(2)
        expect(Math.abs((await columnWidths())[2] - beforeDistribute[2])).toBeLessThan(2)
        const beforeFit = await columnWidths()
        await cell(1, 0).click()
        await operate("column", "按内容调整列宽")
        await expect.poll(async () => (await columnWidths())[0]).toBeLessThan(beforeFit[0] - 5)
        expect(Math.abs((await columnWidths())[1] - beforeFit[1])).toBeLessThan(2)

        const addRow = control("add-row").getByRole("button", { name: "添加一行" })
        const addColumn = control("add-column").getByRole("button", { name: "添加一列" })
        const approach = async (edge: "row" | "column") => {
          const box = (await pageTable.boundingBox())!
          await page.mouse.move(
            box.x + (edge === "column" ? box.width + 2 : box.width / 2),
            box.y + (edge === "row" ? box.height + 2 : box.height / 2),
          )
        }

        await cell(1, 1).click()
        await expect(addRow).toHaveCSS("opacity", "0")
        await expect(addColumn).toHaveCSS("opacity", "0")
        await expect(addRow).toHaveCSS("pointer-events", "none")
        await approach("column")
        await expect(addColumn).toHaveCSS("opacity", "1")
        await expect(addRow).toHaveCSS("opacity", "0")
        await approach("row")
        await expect(addRow).toHaveCSS("opacity", "1")
        await expect(addColumn).toHaveCSS("opacity", "0")
        await addRow.click()
        await expect.poll(shape).toEqual([4, 3])
        await approach("column")
        await addColumn.click()
        await expect.poll(shape).toEqual([4, 4])

        await cell(1, 1).click()
        await expect(addRow).toHaveCSS("opacity", "0")
        await control("column").getByRole("button").focus()
        await page.keyboard.press("Tab")
        await expect(addRow).toBeFocused()
        await expect(addRow).toHaveCSS("opacity", "1")
        await page.keyboard.press("Enter")
        await expect.poll(shape).toEqual([5, 4])

        const enlarge = async (kind: "add-row" | "add-column") => {
          const strip = control(kind)
          const button = strip.getByRole("button")
          await button.scrollIntoViewIfNeeded()
          const box = (await button.boundingBox())!
          const x = box.x + box.width / 2
          const y = box.y + box.height / 2
          await page.mouse.move(x, y)
          await page.mouse.down()
          try {
            await page.mouse.move(x + (kind === "add-column" ? 140 : 0), y + (kind === "add-row" ? 140 : 0), { steps: 8 })
            await expect(strip).toHaveAttribute("data-drag-count", /^\d+$/)
            await expect(button).toHaveCSS("opacity", "1")
            const amount = Number(await strip.getAttribute("data-drag-count"))
            expect(amount).toBeGreaterThan(1)
            return amount
          } finally {
            await page.mouse.up()
          }
        }
        const addedRows = await enlarge("add-row")
        const rowCount = 5 + addedRows
        await expect.poll(shape).toEqual([rowCount, 4])
        const addedColumns = await enlarge("add-column")
        const columnCount = 4 + addedColumns
        await expect.poll(shape).toEqual([rowCount, columnCount])

        await cell(1, 1).click()
        await operate("row", "在所选行上方插入 1 行")
        await expect.poll(markerPosition).toEqual([2, 1])
        await expect.poll(shape).toEqual([rowCount + 1, columnCount])
        await cell(2, 1).click()
        await operate("row", "将 1 行向下移动")
        await expect.poll(markerPosition).toEqual([3, 1])
        await operate("row", "将 1 行向上移动")
        await expect.poll(markerPosition).toEqual([2, 1])
        await cell(1, 1).click()
        await operate("row", "删除 1 行")
        await expect.poll(shape).toEqual([rowCount, columnCount])
        await expect.poll(markerPosition).toEqual([1, 1])

        await cell(1, 1).click()
        await operate("column", "在左侧插入 1 列")
        await expect.poll(markerPosition).toEqual([1, 2])
        await expect.poll(shape).toEqual([rowCount, columnCount + 1])
        await cell(1, 2).click()
        await operate("column", "将 1 列右移")
        await expect.poll(markerPosition).toEqual([1, 3])
        await operate("column", "将 1 列向左移动")
        await expect.poll(markerPosition).toEqual([1, 2])
        await cell(1, 1).click()
        await operate("column", "删除 1 列")
        await expect.poll(markerPosition).toEqual([1, 1])
        await expect.poll(shape).toEqual([rowCount, columnCount])
        await cell(1, 1).click()
        await expect(addRow).toHaveCSS("opacity", "0")
        await expect(addColumn).toHaveCSS("opacity", "0")
        await approach("row")
        await captureLibraryWindow(app, info.outputPath("Windows-Page-table-controls.png"))
        await approach("column")
        await captureLibraryWindow(app, info.outputPath("Windows-Page-table-add-column.png"))

        await expect(library.locator(".wb-detail-toolbar [role=status]")).toHaveText("已保存")
        const savedCells = await cells()
        const savedAttributes = await tableAttributes()
        await navigation.getByRole("button", { name: "全部", exact: true }).click()
        await navigation.getByRole("button", { name: "资料空间验收页", exact: true }).click()
        await expect.poll(cells).toEqual(savedCells)
        expect(await tableAttributes()).toEqual(savedAttributes)
      })

      await navigation.getByRole("button", { name: "全部", exact: true }).click()
      await library.locator(".wb-items").getByRole("button", { name: new RegExp(filename) }).click()
      await expect(word.getByText("Turtle 实操 字母 C", { exact: true })).toBeVisible()
      await viewer.getByRole("button", { name: "文件操作", exact: true }).click()
      await page.getByRole("menuitem", { name: "在会话中使用", exact: true }).click()
      const dialog = page.getByRole("dialog")
      await dialog.getByRole("textbox").fill("用这份 Word 文档核对绘制步骤。")
      await dialog.getByRole("button", { name: "准备会话" }).click()
      const composer = page.locator('[data-component="prompt-input"]')
      await expect(composer).toContainText(filename)
      await expect(composer).not.toContainText(/workspace_read|wsi_/)
      const reference = page.locator('[data-component="prompt-workspace-context"]')
      await expect(reference).toHaveText(filename)
      await reference.getByRole("button").click()
      await expect(reference).toHaveCount(0)
    })

    await test.step("organizes uploaded files and pages with versions, favorites, and trash", async () => {
      await page.locator('[data-action="activity-library"]').click()
      const activeItem = () => page.evaluate(() => {
        const route = localStorage.getItem("stodex.desktop.window.desktop-library-test.last-active-url")
        return route ? new URL(route, "https://desktop.local").searchParams.get("workbenchItem") : null
      })
      const create = navigation.getByRole("button", { name: "创建", exact: true })
      const makeContainer = async (option: "创建空间" | "创建文件夹", title: string) => {
        if (option === "创建空间") await createSpace.click()
        if (option === "创建文件夹") {
          await create.click()
          await page.getByRole("menuitem", { name: option, exact: true }).click()
        }
        const menu = page.getByRole("dialog", { name: option, exact: true })
        await menu.getByLabel("标题", { exact: true }).fill(title)
        await menu.getByRole("button", { name: "保存", exact: true }).click()
        await expect(library.getByRole("heading", { name: title, level: 1, exact: true })).toBeVisible()
      }
      await makeContainer("创建空间", "教学资料验收")
      const spaceEntry = spacesSection.getByRole("button", { name: "教学资料验收", exact: true })
      await expect(spaceEntry).toHaveAttribute("aria-current", "true")
      await spacesToggle.click()
      await expect(spaceEntry).toBeHidden()
      await expect(library.getByRole("heading", { name: "教学资料验收", level: 1 })).toBeVisible()
      await spacesToggle.click()
      await expect(spaceEntry).toBeVisible()
      await expect(trashButton).toBeInViewport()
      await captureLibraryWindow(app, info.outputPath("Windows-Library-sidebar.png"))
      await makeContainer("创建文件夹", "教学文件夹验收")
      await expect.poll(activeItem).toMatch(/^wsi_/)
      const picker = page.waitForEvent("filechooser")
      await library.getByRole("button", { name: "上传本地文件", exact: true }).click()
      await (await picker).setFiles({ name: "导入网页.html", mimeType: "text/html", buffer: Buffer.from("<h1>导入成功</h1>") })
      const imported = library.locator(".wb-items").getByRole("button", { name: /导入网页\.html/ })
      await imported.click()
      await expect(viewer.frameLocator(".web-html-preview > iframe").frameLocator("iframe").getByRole("heading", { name: "导入成功" })).toBeVisible()
      const importedTitle = viewer.getByRole("button", { name: "导入网页.html", exact: true })
      await importedTitle.click()
      await page.getByRole("menuitem", { name: "添加到收藏夹", exact: true }).click()
      await importedTitle.click()
      await page.getByRole("menuitem", { name: "移动到…", exact: true }).click()
      const move = page.getByRole("dialog", { name: "移动到…", exact: true })
      await expect(move).toBeVisible()
      await move.getByRole("combobox", { name: "目标位置", exact: true }).selectOption({ value: "" })
      await move.getByRole("button", { name: "保存", exact: true }).click()
      await expect(move).toBeHidden()
      await navigation.getByRole("button", { name: "收藏", exact: true }).click()
      await expect.poll(activeItem).toBeNull()
      await imported.click()
      await importedTitle.click()
      await page.getByRole("menuitem", { name: "移入回收站", exact: true }).click()
      const remove = page.getByRole("dialog", { name: "移入回收站", exact: true })
      await remove.getByRole("button", { name: "移入回收站", exact: true }).click()
      await navigation.getByRole("button", { name: "回收站", exact: true }).click()
      const entry = library.locator(".wb-library-rows li").filter({ hasText: "导入网页.html" })
      await entry.getByRole("button", { name: "恢复到资料空间", exact: true }).click()
      await expect(entry).toHaveCount(0)
      await navigation.getByRole("button", { name: "收藏", exact: true }).click()
      await expect(imported).toBeVisible()

      await navigation.getByRole("button", { name: "全部", exact: true }).click()
      await create.click()
      await page.getByRole("menuitem", { name: "创建页面", exact: true }).click()
      const title = library.getByLabel("标题", { exact: true })
      await expect(title).toHaveValue("无标题页")
      await title.click()
      await title.fill("历史版本验收")
      await expect(library.getByRole("heading", { name: "历史版本验收", exact: true })).toBeVisible()
      const editor = library.getByLabel("正文", { exact: true })
      await editor.click()
      await editor.press("/")
      await page.getByRole("menuitem", { name: "任务清单", exact: true }).click()
      await expect(editor.getByRole("checkbox")).toBeVisible()

      await test.step("change paragraph formats from the selection menu and keyboard", async () => {
        const selectText = async () => {
          await editor.press("Control+End")
          await page.keyboard.press("Shift+Home")
        }
        const menu = page.getByRole("menu").filter({ has: page.getByRole("menuitemradio", { name: "普通段落", exact: true }) })
        const trigger = library.getByRole("group", { name: "文字格式", exact: true })
          .getByRole("button", { name: "段落类型", exact: true })
        await editor.fill("菜单格式验证")
        await selectText()
        await trigger.click()
        await expect(menu.getByRole("menuitemradio")).toHaveText([
          /^普通段落/, /^一级标题/, /^二级标题/, /^三级标题/, /^有序列表/, /^项目符号列表/, /^待办事项列表/, /^引用/, /^代码块/,
        ])
        await menu.getByRole("menuitemradio", { name: /^有序列表/ }).click()
        await expect(editor.locator("ol > li")).toHaveText("菜单格式验证")
        await selectText()
        await trigger.click()
        await expect(menu.getByRole("menuitemradio", { name: /^有序列表/ })).toHaveAttribute("aria-checked", "true")
        await menu.getByRole("menuitemradio", { name: "普通段落", exact: true }).click()
        await expect(editor.locator("ol")).toHaveCount(0)

        for (const format of [
          { key: "4", block: "ol > li" },
          { key: "5", block: "ul > li" },
          { key: "6", block: 'li:has(input[type="checkbox"])' },
        ]) {
          await editor.fill("快捷键格式验证")
          await selectText()
          await page.keyboard.press(`Control+Alt+${format.key}`)
          await expect(editor.locator(format.block)).toContainText("快捷键格式验证")
        }
      })

      await editor.fill("第一版")
      await expect(library.locator('.wb-detail-toolbar [role="status"]')).toHaveText("已保存")
      await editor.fill("第二版")
      await expect(library.locator('.wb-detail-toolbar [role="status"]')).toHaveText("已保存")
      const actions = library.getByRole("button", { name: "资料操作", exact: true })
      await actions.click()
      await page.getByRole("menuitem", { name: "版本历史记录", exact: true }).click()
      const history = library.getByRole("complementary", { name: "版本历史记录", exact: true })
      const versions = history.getByRole("button", { name: /当前版本|已保存版本|初始版本/ })
      const restore = history.getByRole("button", { name: "恢复此版本", exact: true })
      await expect(versions.nth(1)).toBeVisible()
      const beforeRestore = await versions.count()
      await expect(restore).toBeDisabled()
      await history.getByRole("button", { name: /已保存版本|初始版本/ }).first().click()
      await expect(library.locator(".wb-history-preview")).toContainText("第一版")
      await restore.click()
      const confirmation = page.getByRole("dialog", { name: "恢复此版本？", exact: true })
      await confirmation.getByRole("button", { name: "恢复此版本", exact: true }).click()
      await expect(versions).toHaveCount(beforeRestore + 1)
      await history.getByRole("button", { name: "关闭", exact: true }).click()
      await expect(editor).toHaveText("第一版")
      await actions.click()
      await page.getByRole("menuitem", { name: "创建子页面", exact: true }).click()
      await expect(title).toHaveValue("无标题页")
      await title.click()
      await title.fill("子页面验收")
      await expect(library.getByRole("heading", { name: "子页面验收", exact: true })).toBeVisible()
      await expect(library.locator('.wb-detail-toolbar [role="status"]')).toHaveText("已保存")
      await navigation.getByRole("button", { name: "历史版本验收", exact: true }).click()
      const childPage = navigation.getByRole("button", { name: "子页面验收", exact: true })
      await expect(childPage).toBeVisible()
      await expect(library.getByText("子页面", { exact: true })).toHaveCount(0)

      await test.step("save and reopen a comment on selected page text", async () => {
        await childPage.click()
        const quote = "要评论的文字"
        const note = "检查这段文字的来源"
        await editor.fill(`保留的文字 ${quote}`)
        await editor.press("Control+End")
        for (const _ of quote) await page.keyboard.press("Shift+ArrowLeft")
        await library.getByRole("group", { name: "文字格式", exact: true })
          .getByRole("button", { name: "评论", exact: true }).click()
        const dialog = page.getByRole("dialog", { name: "添加评论", exact: true })
        const text = dialog.getByRole("textbox", { name: "评论", exact: true })
        await text.fill(note)
        await dialog.getByRole("button", { name: "保存", exact: true }).click()
        await expect(dialog).toBeHidden()
        await expect(library.locator('.wb-detail-toolbar [role="status"]')).toHaveText("已保存")
        const mark = editor.locator("[data-page-comment]")
        await expect(mark).toHaveText(quote)
        await navigation.getByRole("button", { name: "历史版本验收", exact: true }).click()
        await childPage.click()
        await expect(mark).toHaveText(quote)
        await mark.dblclick()
        await expect(text).toHaveValue(note)
        await page.keyboard.press("Escape")
        await expect(dialog).toBeHidden()
      })
    })

    await test.step("sidebar destinations keep their positions during entry", async () => {
      const routes = [
        ["activity-workflows", '.wb-page[data-page="workflows"] h1'],
        ["activity-experience", '.wb-page[data-page="experience"] h1'],
        ["activity-library", '.wb-page[data-page="library"] h1'],
        ["activity-tasks", '.activity-page[data-page="tasks"] h1'],
        ["activity-usage", '.activity-page[data-page="usage"] h1'],
        ["activity-settings", ".settings-v2-page"],
        ["agent-manager", '[data-component="web-agent-manager"]'],
        ["activity-home", ".web-conversation-surface"],
      ] as const
      for (const [action, selector] of routes) {
        const recorder = await page.evaluateHandle((selector) => {
          const samples: { x: number; y: number; width: number }[] = []
          const timer = setInterval(() => {
            const element = document.querySelector(selector)
            if (element && getComputedStyle(element).visibility !== "hidden" && !element.closest("[inert]")) {
              const rect = element.getBoundingClientRect()
              if (rect.width > 0 && rect.height > 0) samples.push({ x: rect.x, y: rect.y, width: rect.width })
            }
          }, 16)
          return { samples, stop: () => clearInterval(timer) }
        }, selector)
        await page.locator(`[data-action="${action}"]`).click()
        await expect(page.locator(selector).first()).toBeVisible()
        await expect.poll(() => recorder.evaluate((probe) => probe.samples.length), { message: action }).toBeGreaterThan(3)
        const samples = await recorder.evaluate((probe) => { probe.stop(); return probe.samples })
        await recorder.dispose()
        for (const key of ["x", "y", "width"] as const) {
          const values = samples.map((sample) => sample[key])
          expect.soft(Math.max(...values) - Math.min(...values), `${action} ${key}`).toBeLessThanOrEqual(1)
        }
      }
    })
    expect(errors).toEqual([])
  } finally {
    await app.close()
  }
})

test("native personal library follows its own storage across projects and without a project route", async ({ request }, info) => {
  test.setTimeout(600_000)
  const windowID = "desktop-independent-library"
  const root = info.outputPath("profile")
  const projects = ["alpha-project", "beta-project"].map((name) => ({ worktree: info.outputPath(name), expanded: false }))
  const filename = "同名项目资料.md"
  const alphaContent = "# 甲项目原始资料\n"
  const betaContent = "# 乙项目独立文件\n"
  const chatFile = "仅来自会话.md"
  const chatLink = `[${chatFile}](./${encodeURIComponent(chatFile)})`
  await Promise.all([mkdir(resolve(root, "desktop"), { recursive: true }), ...projects.map((project) => mkdir(project.worktree, { recursive: true }))])
  await Promise.all([
    writeFile(resolve(root, "desktop/stodex.settings"), JSON.stringify({ windowIds: [windowID] })),
    writeFile(resolve(root, "desktop/stodex.global.dat"), JSON.stringify({
      language: JSON.stringify({ locale: "zh" }),
      server: JSON.stringify({ projects: { local: projects } }),
    })),
    writeFile(resolve(projects[0].worktree, filename), alphaContent),
    writeFile(resolve(projects[1].worktree, filename), betaContent),
    writeFile(resolve(projects[1].worktree, chatFile), "# 会话里的文件仍在项目中"),
  ])
  const provider = createServer(async (req, res) => {
    for await (const _ of req) { /* Consume the prompt body. */ }
    const event = (delta: object, finish_reason: "stop" | null = null) => `data: ${JSON.stringify({
      id: "library-session-only-file", object: "chat.completion.chunk", created: 1, model: "local-library",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(event({ role: "assistant", content: chatLink }) + event({}, "stop") + "data: [DONE]\n\n")
  })
  await new Promise<void>((ready) => provider.listen(0, "127.0.0.1", ready))
  const address = provider.address()
  if (!address || typeof address === "string") throw new Error("Could not start the fixture provider")
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])],
    env: {
      ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1",
      STODEX_CONFIG_CONTENT: JSON.stringify({
        enabled_providers: ["library-test"], model: "library-test/local-library",
        provider: { "library-test": {
          name: "Library QA", npm: "@ai-sdk/openai-compatible",
          options: { apiKey: "local-only", baseURL: `http://127.0.0.1:${address.port}/v1` },
          models: { "local-library": { name: "Fixture", limit: { context: 64000, output: 2048 } } },
        } },
      }),
    },
    timeout: 60_000,
  }).catch((error) => { provider.close(); throw error })
  try {
    const page = await app.firstWindow()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await prepareLibraryWindow(app, 1460, 940)
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const headers = (directory: string) => ({ authorization, "x-stodex-directory": directory })
    const sessionTitle = ["甲项目会话", "乙项目会话"]
    const sessionIDs = await Promise.all(projects.map(async (project, index) => {
      const options = { headers: headers(project.worktree) }
      const created = await request.post(`${server.url}/session`, { ...options, data: { title: sessionTitle[index] } })
      expect(created.ok()).toBe(true)
      const session = (await created.json()) as { id: string }
      expect((await request.post(`${server.url}/api/session/${session.id}/runtime/open`, options)).ok()).toBe(true)
      return session.id
    }))
    const sent = await request.post(`${server.url}/api/session/${sessionIDs[1]}/prompt`, {
      headers: headers(projects[1].worktree), data: { prompt: { text: "提供会话专用文件" } },
    })
    expect(sent.ok()).toBe(true)
    await expect.poll(async () => (await request.get(`${server.url}/api/session/${sessionIDs[1]}/message?limit=10`, {
      headers: headers(projects[1].worktree),
    })).text()).toContain(chatFile)

    const legacyAnchor = "20027f6d-6872-4359-961f-6a30d6b1b1d6"
    const legacyContent = `<table data-page-table-id="${legacyAnchor}"><tbody><tr><td>乙项目旧表格资料</td></tr></tbody></table>`
    const initialLegacy = await request.put(`${server.url}/web/workbench/item`, {
      headers: headers(projects[1].worktree),
      data: { title: "迁入的旧资料页", description: "", data: { kind: "page", content: legacyContent } },
    })
    expect(initialLegacy.ok()).toBe(true)
    const legacy = await initialLegacy.json() as { id: string; revision: string }
    const initialized = await request.post(`${server.url}/web/workbench/library/initialize`, { headers: { authorization }, data: {} })
    expect(initialized.ok()).toBe(true)
    const libraryDirectory = (await initialized.json() as { directory: string }).directory
    expect(projects.map((project) => resolve(project.worktree))).not.toContain(resolve(libraryDirectory))
    const list = async (directory: string) => {
      const response = await request.get(`${server.url}/web/workbench`, { headers: headers(directory) })
      expect(response.ok()).toBe(true)
      return (await response.json() as { items: { id: string; title: string; path?: string }[] }).items
    }
    const read = async (directory: string, id: string) => {
      const response = await request.get(`${server.url}/web/workbench/item?id=${id}`, { headers: headers(directory) })
      expect(response.ok()).toBe(true)
      return await response.json() as {
        title: string
        description: string
        revision: string
        updatedAt: number
        parentID?: string
        sourceSessionID?: string
        data: { kind: string; content?: string; comment?: string; path?: string }
      }
    }

    const routeKey = `stodex.desktop.window.${windowID}.last-active-url`
    const appRoute = () => page.evaluate((key) => localStorage.getItem(key), routeKey)
      .then((route) => new URL(route ?? "", "https://desktop.local"))
    const reloadAt = async (route: string) => {
      await page.evaluate(([key, value]) => localStorage.setItem(key, value), [routeKey, route])
      await page.reload({ waitUntil: "domcontentloaded" })
    }
    const sessionRoute = (id: string) => `/server/${Buffer.from("sidecar").toString("base64url")}/session/${id}`
    const storedTabs = () => page.evaluate(async (key) => JSON.parse(await window.api.storeGet(key, "tabs") ?? "[]"),
      `stodex.window.${windowID}.dat`)
    const library = page.locator('.wb-page[data-page="library"]')
    const navigation = library.locator(".wb-navigation")
    const editor = library.getByRole("textbox", { name: "正文", exact: true })
    const header = library.getByRole("heading", { name: "全部", exact: true, level: 1 })
    const libraryRail = page.locator('[data-action="activity-library"]')
    const home = page.locator('[data-action="activity-home"]')
    const title = "独立资料空间验收页"
    const manuscript = "这是同一份独立资料空间正文。"
    const recent = (name: string) => navigation.locator("button.wb-nav-file").filter({ hasText: name })

    await reloadAt(sessionRoute(sessionIDs[0]))
    await expect(page.locator(".web-conversation-heading")).toContainText(sessionTitle[0])
    await libraryRail.click()
    await expect(header).toBeVisible()
    await expect(library.locator(".wb-items")).toContainText("迁入的旧资料页")
    await navigation.getByRole("button", { name: "创建", exact: true }).click()
    await page.getByRole("menuitem", { name: "创建页面", exact: true }).click()
    await library.getByLabel("标题", { exact: true }).fill(title)
    await editor.fill(manuscript)
    await editor.press("Control+End")
    await editor.press("Enter")
    await library.getByRole("group", { name: "页面编辑工具", exact: true }).getByRole("button", { name: "表格", exact: true }).click()
    const table = editor.locator("table")
    await table.locator("th").first().click()
    await library.getByRole("button", { name: "表格操作", exact: true }).click()
    await page.getByRole("menuitem", { name: "复制链接", exact: true }).click()
    const newLink = await readTableLink(app, page, table)
    expect(newLink.searchParams.has("project")).toBe(false)
    const pageID = newLink.searchParams.get("item")!
    const anchor = newLink.searchParams.get("table")!
    const savedPage = await read(libraryDirectory, pageID)
    expect(savedPage).toEqual(expect.objectContaining({ title, data: expect.objectContaining({ content: expect.stringContaining(manuscript) }) }))
    expect(savedPage).not.toHaveProperty("sourceSessionID")

    await reloadAt(sessionRoute(sessionIDs[1]))
    await expect(page.locator(".web-conversation-heading")).toContainText(sessionTitle[1])
    await expect(page.locator('[data-component="web-file-card"]').filter({ hasText: chatFile }).first()).toBeVisible()
    await libraryRail.click()
    await expect(header).toBeVisible()
    await expect(navigation.getByText("来自当前会话", { exact: true })).toHaveCount(0)
    await expect(recent(chatFile)).toHaveCount(0)
    await expect(recent(title)).toBeVisible()
    await recent(title).click()
    await expect(editor).toContainText(manuscript)

    await navigation.getByRole("button", { name: "创建", exact: true }).click()
    await page.getByRole("menuitem", { name: "添加项目文件", exact: true }).click()
    const picker = page.getByRole("dialog", { name: "添加项目文件", exact: true })
    await selectLibraryProject(picker, projects[0].worktree)
    await picker.getByRole("searchbox").fill(filename)
    await picker.getByRole("button", { name: filename, exact: true }).click()
    const file = library.locator(".wb-library-file")
    await expect(file.getByRole("heading", { name: "甲项目原始资料", exact: true })).toBeVisible()
    expect((await list(libraryDirectory)).some((entry) => entry.title === filename)).toBe(false)
    await file.locator(".wb-library-filename").click()
    await page.getByRole("menuitem", { name: "保存到资料空间", exact: true }).click()
    await expect.poll(async () => (await list(libraryDirectory)).find((entry) => entry.title === filename)?.path).toBeTruthy()
    const storedPath = (await list(libraryDirectory)).find((entry) => entry.title === filename)!.path!
    expect(await readFile(resolve(libraryDirectory, storedPath), "utf8")).toBe(alphaContent)
    expect(await readFile(resolve(projects[0].worktree, filename), "utf8")).toBe(alphaContent)
    expect(await readFile(resolve(projects[1].worktree, filename), "utf8")).toBe(betaContent)
    expect(await list(projects[0].worktree)).toEqual([])
    expect(await list(projects[1].worktree)).toEqual([expect.objectContaining({ id: legacy.id, title: "迁入的旧资料页" })])
    expect(await read(projects[1].worktree, legacy.id)).toEqual(expect.objectContaining({ revision: legacy.revision, data: { kind: "page", content: legacyContent } }))
    await writeFile(resolve(projects[0].worktree, filename), "# 模拟原文件在项目中继续编辑\n")
    expect(await readFile(resolve(libraryDirectory, storedPath), "utf8")).toBe(alphaContent)

    const openTable = async (url: URL, item: string, id: string) => {
      const beforePath = (await appRoute()).pathname
      const beforeTabs = await storedTabs()
      await app.evaluate(({ app }, href) => app.emit("second-instance", {}, [process.execPath, href]), url.href)
      await expect.poll(async () => (await appRoute()).searchParams.get("workbenchItem")).toBe(item)
      await expect(table).toHaveAttribute("data-page-table-id", id)
      await expect(table).toBeInViewport()
      const route = await appRoute()
      expect(route.pathname).toBe(beforePath)
      expect(route.searchParams.has("draftId")).toBe(false)
      expect(await storedTabs()).toEqual(beforeTabs)
    }
    await openTable(newLink, pageID, anchor)
    const oldLink = new URL("stodex://open-table")
    oldLink.searchParams.set("project", Buffer.from(projects[1].worktree.replaceAll("\\", "/").toLowerCase()).toString("base64url"))
    oldLink.searchParams.set("item", legacy.id)
    oldLink.searchParams.set("table", legacyAnchor)
    await openTable(oldLink, legacy.id, legacyAnchor)
    await expect(editor).toContainText("乙项目旧表格资料")

    const tabsBeforeHome = await storedTabs()
    await reloadAt("/?activity=library")
    await expect(header).toBeVisible().catch(async (error) => {
      await captureLibraryWindow(app, info.outputPath("Windows-Library-no-project-failure.png"))
      console.log("No-project route after reload", (await appRoute()).pathname, (await appRoute()).search)
      throw error
    })
    await expect.poll(async () => (await appRoute()).pathname).toBe("/")
    await expect(recent(title)).toBeVisible()
    await expect(recent(filename)).toHaveCount(1)
    await expect(recent(chatFile)).toHaveCount(0)
    await recent(title).click()
    await expect(editor).toContainText(manuscript)
    expect(await storedTabs()).toEqual(tabsBeforeHome)
    await expect.poll(async () => (await appRoute()).pathname).toBe("/")
    await captureLibraryWindow(app, info.outputPath("Windows-Library-independent.png"))

    const workbookTitle = "无标题的电子表格.xlsx"
    const workbook = library.locator('[data-component="library-workbook-editor"]')
    const workbookCell = (ref: string) => workbook.getByRole("textbox", { name: ref, exact: true })

    await test.step("opens a space overview and switches between its real grid and list content", async () => {
      const spaceTitle = "教研资料验收空间"
      const intro = "汇总教研活动和备课资料。"
      const note = "首次开放前检查备课资料。"
      const childTitle = "空间内新建页面"
      await navigation.getByRole("button", { name: "创建空间", exact: true }).click()
      const createSpace = page.getByRole("dialog", { name: "创建空间", exact: true })
      await createSpace.getByLabel("标题", { exact: true }).fill(spaceTitle)
      await createSpace.getByRole("button", { name: "保存", exact: true }).click()
      await expect(library.getByRole("heading", { name: spaceTitle, exact: true, level: 1 })).toBeVisible()
      await expect.poll(async () => (await appRoute()).searchParams.get("workbenchItem")).toMatch(/^wsi_/)
      const spaceID = (await appRoute()).searchParams.get("workbenchItem")!
      const overview = library.getByRole("tab", { name: "概览", exact: true })
      const contents = library.getByRole("tab", { name: "内容", exact: true })
      await expect(overview).toHaveAttribute("aria-selected", "true")
      await expect(library.getByRole("heading", { name: `关于 ${spaceTitle}`, exact: true })).toBeVisible()
      const description = library.getByRole("textbox", { name: "空间简介", exact: true })
      await description.fill(intro)
      await expect.poll(async () => (await read(libraryDirectory, spaceID)).description).toBe(intro)
      const firstRevision = (await read(libraryDirectory, spaceID)).revision
      await description.fill("更新后的教研空间简介。")
      await expect.poll(async () => (await read(libraryDirectory, spaceID)).description).toBe("更新后的教研空间简介。")

      const latestIntro = "自动保存的教研简介。"
      await description.fill(latestIntro)
      await expect.poll(async () => (await read(libraryDirectory, spaceID)).description).toBe(latestIntro)
      await library.getByRole("button", { name: "版本历史记录", exact: true }).click()
      const history = library.getByRole("complementary", { name: "版本历史记录", exact: true })
      const saved = await request.get(`${server.url}/web/workbench/library/history?id=${spaceID}`, { headers: headers(libraryDirectory) })
      expect(saved.ok()).toBe(true)
      const index = (await saved.json() as { revision: string }[]).findIndex((version) => version.revision === firstRevision)
      expect(index).toBeGreaterThan(0)
      await history.getByRole("button", { name: /当前版本|已保存版本|初始版本/ }).nth(index).click()
      await expect(library.locator(".wb-history-preview")).toContainText(intro)
      await expect(history.getByRole("button", { name: "恢复此版本", exact: true })).toBeEnabled()
      await history.getByRole("button", { name: "关闭", exact: true }).click()
      await expect(description).toHaveValue(latestIntro)
      const finishSave = Promise.withResolvers<void>()
      let saving = false
      await page.route((url) => url.pathname === "/web/workbench/item" && !url.searchParams.has("id"), async (route) => {
        saving = route.request().method() === "PUT"
        await finishSave.promise
        await route.continue()
      }, { times: 1 })
      try {
        await description.fill("更新后的教研空间简介。")
        await expect.poll(() => saving).toBe(true)
        await library.getByRole("button", { name: "空间评论", exact: true }).click()
      } finally {
        finishSave.resolve()
      }
      const comments = page.getByRole("dialog", { name: "空间评论", exact: true })
      await expect(comments.getByRole("textbox")).toBeVisible()
      expect((await read(libraryDirectory, spaceID)).description).toBe("更新后的教研空间简介。")
      await comments.getByRole("textbox").fill(note)
      await comments.getByRole("button", { name: "保存", exact: true }).click()
      await expect(comments).toBeHidden()
      await expect.poll(async () => (await read(libraryDirectory, spaceID)).data.comment).toBe(note)
      await captureLibraryWindow(app, info.outputPath("Windows-Space-overview.png"))

      await contents.click()
      await expect(contents).toHaveAttribute("aria-selected", "true")
      await library.getByRole("button", { name: "新建", exact: true }).click()
      await expect(page.getByRole("menuitem", { name: "幻灯片", exact: true })).toBeEnabled()
      await expect(page.getByRole("menuitem", { name: "电子表格", exact: true })).toBeEnabled()
      await page.getByRole("menuitem", { name: "页面", exact: true }).click()
      await library.getByLabel("标题", { exact: true }).fill(childTitle)
      await editor.fill("这是空间内容视图里的子页面。")
      await expect.poll(async () => (await list(libraryDirectory)).find((item) => item.title === childTitle)?.id).toBeTruthy()
      const child = await read(libraryDirectory, (await list(libraryDirectory)).find((item) => item.title === childTitle)!.id)
      expect(child.parentID).toBe(spaceID)

      await navigation.getByRole("button", { name: spaceTitle, exact: true }).click()
      await overview.click()
      await expect(description).toHaveValue("更新后的教研空间简介。")
      await library.getByRole("button", { name: "空间评论", exact: true }).click()
      await expect(comments.getByRole("textbox")).toHaveValue(note)
      await page.keyboard.press("Escape")
      await contents.click()
      const listView = library.getByRole("button", { name: "列表视图", exact: true })
      const gridView = library.getByRole("button", { name: "网格视图", exact: true })
      const recentColumn = library.getByRole("columnheader", { name: "最近活动时间", exact: true })
      await listView.click()
      await expect(recentColumn).toBeVisible()
      await expect(library.locator(".wb-main").getByRole("button", { name: childTitle, exact: true })).toBeVisible()
      await expect(library.locator(`time[datetime="${new Date(child.updatedAt).toISOString()}"]`)).toBeVisible()
      await captureLibraryWindow(app, info.outputPath("Windows-Space-list.png"))
      await gridView.click()
      await expect(recentColumn).toHaveCount(0)
      await expect(library.locator(".wb-main").getByRole("button", { name: new RegExp(childTitle) })).toBeVisible()

      await test.step("creates an XLSX in the current space and keeps edits through download and reopen", async () => {
        await library.getByRole("button", { name: "新建", exact: true }).click()
        await page.getByRole("menuitem", { name: "电子表格", exact: true }).click()
        await expect(workbook.getByRole("table", { name: "Sheet1", exact: true })).toBeVisible()
        await expect(workbookCell("A1")).toHaveValue("")
        await expect(workbookCell("B1")).toHaveValue("")
        const workbookID = (await appRoute()).searchParams.get("workbenchItem")!
        const createdWorkbook = await read(libraryDirectory, workbookID)
        expect(createdWorkbook.title).toBe(workbookTitle)
        expect(createdWorkbook.parentID).toBe(spaceID)
        expect(createdWorkbook.data.path).toMatch(/\.xlsx$/)

        const contents = "教研 <甲> & 乙"
        await workbookCell("A1").fill(contents)
        await workbookCell("B1").fill("42")
        await expect(library.locator(".wb-workbook-save").getByRole("status")).toHaveText("已保存")
        const savedWorkbook = await read(libraryDirectory, workbookID)
        expect(savedWorkbook.revision).not.toBe(createdWorkbook.revision)
        expect(savedWorkbook.parentID).toBe(spaceID)

        const download = info.outputPath("space-spreadsheet.xlsx")
        await app.evaluate(({ BrowserWindow }, path) => {
          BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_event, item) => item.setSavePath(path))
        }, download)
        await library.getByRole("button", { name: "下载文件", exact: true }).click()
        const bytes = await readFile(resolve(libraryDirectory, savedWorkbook.data.path!))
        await expect.poll(() => readFile(download).then((file) => file.equals(bytes), () => false)).toBe(true)
        const { readSheet } = createRequire(new URL("../../app/package.json", import.meta.url))("read-excel-file/node")
        expect((await readSheet(bytes, "Sheet1"))[0]).toEqual([contents, 42])

        await navigation.getByRole("button", { name: spaceTitle, exact: true }).click()
        await library.getByRole("tab", { name: "内容", exact: true }).click()
        await library.locator(".wb-main").getByRole("button", { name: /无标题的电子表格\.xlsx/ }).click()
        await expect(workbookCell("A1")).toHaveValue(contents)
        await expect(workbookCell("B1")).toHaveValue("42")
        await captureLibraryWindow(app, info.outputPath("Windows-Library-spreadsheet.png"))
      })
      expect((await appRoute()).pathname).toBe("/")
      expect(await storedTabs()).toEqual(tabsBeforeHome)
    })

    await test.step("uses the All, Pages, Slides and Images catalog layouts and creation actions", async () => {
      await navigation.getByRole("button", { name: "全部", exact: true }).click()
      await expect(navigation.getByRole("button", { name: "文件", exact: true })).toHaveCount(0)
      await expect(navigation.getByRole("button", { name: "空间", exact: true })).toHaveCount(0)
      const main = library.locator(".wb-main")
      const heading = main.locator(".wb-heading")
      await expect(header).toBeVisible()
      await expect(main.getByRole("tab", { name: "推荐", exact: true })).toHaveAttribute("aria-selected", "true")
      const row = main.getByRole("row").filter({ hasText: "空间内新建页面" })
      await expect(row).toContainText("教研资料验收空间")
      await heading.getByRole("button", { name: "创建", exact: true }).click()
      await expect(page.getByRole("menuitem", { name: "从模板开始", exact: true })).toBeVisible()
      await expect(page.getByRole("menuitem", { name: "电子表格", exact: true })).toBeEnabled()
      await expect(page.getByRole("menuitem", { name: "添加项目文件", exact: true })).toBeEnabled()
      await page.getByRole("menuitem", { name: "电子表格", exact: true }).click()
      await expect(workbook.getByRole("table", { name: "Sheet1", exact: true })).toBeVisible()
      await expect(workbookCell("A1")).toHaveValue("")
      const rootWorkbook = await read(libraryDirectory, (await appRoute()).searchParams.get("workbenchItem")!)
      expect(rootWorkbook.title).toBe(workbookTitle)
      expect(rootWorkbook.parentID).toBeUndefined()

      await test.step("edits an uploaded XLSX with multiple worksheets and keeps its package parts on export", async () => {
        const importedName = "进度表.xlsx"
        const originalPath = fileURLToPath(new URL(`./fixtures/library/${importedName}`, import.meta.url))
        await navigation.getByRole("button", { name: "全部", exact: true }).click()
        await heading.getByRole("button", { name: "创建", exact: true }).click()
        const chooser = page.waitForEvent("filechooser")
        await page.getByRole("menuitem", { name: "上传本地文件", exact: true }).click()
        await (await chooser).setFiles(originalPath)
        await recent(importedName).click()
        await expect(workbookCell("B2")).toHaveValue("42")
        const sheets = workbook.getByRole("combobox", { name: "工作表", exact: true })
        await sheets.selectOption({ label: "明细" })
        await expect(workbookCell("A1")).toHaveValue("工作表切换成功")
        await sheets.selectOption("0")
        const itemID = (await appRoute()).searchParams.get("workbenchItem")!
        const before = await read(libraryDirectory, itemID)
        await workbookCell("B2").fill("73")
        await workbookCell("B3").fill("=B2*2")
        await workbookCell("B3").press("Control+s")
        await expect(library.locator(".wb-workbook-save").getByRole("status")).toHaveText("已保存")
        const saved = await read(libraryDirectory, itemID)
        expect(saved.revision).not.toBe(before.revision)
        const download = info.outputPath("edited-import.xlsx")
        await app.evaluate(({ BrowserWindow }, destination) => {
          BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_event, item) => item.setSavePath(destination))
        }, download)
        await library.getByRole("button", { name: "下载文件", exact: true }).click()
        const savedBytes = await readFile(resolve(libraryDirectory, saved.data.path!))
        await expect.poll(() => readFile(download).then((file) => file.equals(savedBytes), () => false)).toBe(true)
        const appRequire = createRequire(new URL("../../app/package.json", import.meta.url))
        const { strFromU8, unzipSync } = appRequire("fflate") as {
          strFromU8: (data: Uint8Array) => string
          unzipSync: (data: Uint8Array) => Record<string, Uint8Array>
        }
        const originalBytes = await readFile(originalPath)
        const original = unzipSync(originalBytes)
        const edited = unzipSync(await readFile(download))
        expect(await readFile(resolve(libraryDirectory, before.data.path!))).toEqual(originalBytes)
        expect(edited["xl/styles.xml"]).toEqual(original["xl/styles.xml"])
        expect(edited["xl/worksheets/sheet2.xml"]).toEqual(original["xl/worksheets/sheet2.xml"])
        expect(strFromU8(edited["xl/worksheets/sheet1.xml"])).toContain("<f>B2*2</f>")
        const { readSheet } = appRequire("read-excel-file/node")
        expect((await readSheet(savedBytes, 1))[1]?.[1]).toBe(73)
        await navigation.getByRole("button", { name: "全部", exact: true }).click()
        await recent(importedName).click()
        await expect(workbookCell("B2")).toHaveValue("73")
        await expect(workbookCell("B3")).toHaveValue("=B2*2")
        await captureLibraryWindow(app, info.outputPath("Windows-Library-imported-spreadsheet.png"))
      })

      await navigation.getByRole("button", { name: "全部", exact: true }).click()
      await heading.getByRole("button", { name: "创建", exact: true }).click()
      await page.getByRole("menuitem", { name: "从模板开始", exact: true }).click()
      await captureLibraryWindow(app, info.outputPath("Windows-Library-All.png"))
      await main.getByRole("button", { name: /工作清单/ }).click()
      await expect(library.getByLabel("标题", { exact: true })).toHaveValue("工作清单")
      await expect(editor.getByRole("heading", { name: "今日重点" })).toBeVisible()
      await expect(library.locator('.wb-detail-toolbar [role="status"]')).toHaveText("已保存")

      await navigation.getByRole("button", { name: "页面", exact: true }).click()
      await expect(heading.getByRole("heading", { name: "页面", exact: true })).toBeVisible()
      await expect(main.getByRole("row").filter({ hasText: "工作清单" })).toBeVisible()
      await expect(main.getByRole("button", { name: /季度规划/ })).toHaveCount(0)
      await captureLibraryWindow(app, info.outputPath("Windows-Library-Pages.png"))
      await navigation.getByRole("button", { name: "幻灯片", exact: true }).click()
      await expect(heading.getByRole("heading", { name: "幻灯片", exact: true })).toBeVisible()
      await expect(main.getByRole("button", { name: /工作清单/ })).toHaveCount(0)
      await captureLibraryWindow(app, info.outputPath("Windows-Library-Slides.png"))
      await main.getByRole("button", { name: /季度规划/ }).click()
      await expect(main.locator(".wb-slide-rail button[aria-label='幻灯片 3']")).toBeVisible()
      await expect.poll(async () => (await list(libraryDirectory)).some((item) => item.path?.endsWith("季度规划.pptx"))).toBe(true)

      await navigation.getByRole("button", { name: "图像", exact: true }).click()
      const chooser = page.waitForEvent("filechooser")
      await heading.getByRole("button", { name: "添加图像", exact: true }).click()
      await (await chooser).setFiles(fileURLToPath(new URL("./fixtures/library/预览插图.png", import.meta.url)))
      const tile = main.getByRole("button", { name: "预览插图.png", exact: true })
      await expect(tile).toBeVisible()
      await expect.poll(() => tile.locator("img").evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
      await captureLibraryWindow(app, info.outputPath("Windows-Library-Images.png"))
      await tile.click()
      await expect(main.locator(".wb-library-file").getByRole("img")).toBeVisible()
    })

    expect(errors).toEqual([])
  } finally {
    await app.close()
    provider.close()
  }
})

test("native Space separates folders, shows older spaces and uses saved page references", async ({ request }, info) => {
  test.setTimeout(300_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  await mkdir(desktop, { recursive: true })
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: ["library-references"] })),
    writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) })),
  ])
  const calls: { messages: { content: string }[]; tools?: unknown[] }[] = []
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as (typeof calls)[number]
    calls.push(body)
    const content = body.messages.some((message) => JSON.stringify(message.content).includes("增加复查步骤"))
      ? "**复查答案**" : "评分适用统一规范。"
    const event = (delta: object, finish_reason: "stop" | null = null) => `data: ${JSON.stringify({
      id: "page-proposal", object: "chat.completion.chunk", created: 1, model: "page-writer",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(event({ role: "assistant", content }) + event({}, "stop") + "data: [DONE]\n\n")
  })
  await new Promise<void>((ready) => provider.listen(0, "127.0.0.1", ready))
  const address = provider.address()
  if (!address || typeof address === "string") throw new Error("Could not start the fixture provider")
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])],
    env: {
      ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1",
      STODEX_CONFIG_CONTENT: JSON.stringify({
        enabled_providers: ["page-qa"], model: "page-qa/page-writer",
        provider: { "page-qa": {
          name: "Page QA", npm: "@ai-sdk/openai-compatible",
          options: { apiKey: "local-only", baseURL: `http://127.0.0.1:${address.port}/v1` },
          models: { "page-writer": { name: "Page writer", limit: { context: 32000, output: 2048 } } },
        } },
      }),
    },
    timeout: 60_000,
  }).catch((error) => { provider.close(); throw error })
  try {
    const page = await app.firstWindow()
    await prepareLibraryWindow(app, 1460, 940)
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const initialized = await request.post(`${server.url}/web/workbench/library/initialize`, { headers: { authorization }, data: {} })
    expect(initialized.ok(), await initialized.text()).toBe(true)
    const { directory } = await initialized.json() as { directory: string }
    const headers = { authorization, "x-stodex-directory": directory }
    const save = async (title: string, data: object, parentID?: string) => {
      const result = await request.put(`${server.url}/web/workbench/item`, { headers, data: { title, description: "", parentID, data } })
      expect(result.ok(), await result.text()).toBe(true)
      return await result.json() as { id: string; revision: string }
    }
    const space = await save("旧命名空间", { kind: "space" })
    const folder = await save("now", { kind: "folder" })
    const source = await save("评分来源", { kind: "page", content: "这份资料用于评分。" }, folder.id)
    const parent = await save("评分正文", { kind: "page", content: "评分采用常规规范。\n\n第一阶段。\n\n第二阶段。" }, space.id)
    const sampleFiles = ["Turtle C 题目与答案.docx", "进度表.xlsx", "交付演示.pptx", "阅读验收.pdf", "预览插图.png", "交互图.html", "说明.md"]
    await Promise.all(sampleFiles.map(async (filename) => {
      const base64 = await readFile(new URL(`./fixtures/library/${filename}`, import.meta.url), "base64")
      const uploaded = await request.post(`${server.url}/web/workbench/library/files`, { headers, data: { filename, base64 } })
      expect(uploaded.ok(), await uploaded.text()).toBe(true)
    }))
    const createdChat = await request.post(`${server.url}/session`, { headers, data: { title: "评分登记会话" } })
    expect(createdChat.ok(), await createdChat.text()).toBe(true)
    const chat = await createdChat.json() as { id: string }
    const recorded = await request.post(`${server.url}/session/${chat.id}/message`, {
      headers, data: { noReply: true, parts: [{ type: "text", text: "这里记录评分。" }] },
    })
    expect(recorded.ok(), await recorded.text()).toBe(true)
    const time = Date.now() + 1_000
    const items = resolve(directory, ".stodex", "workspace", "items")
    await Promise.all(Array.from({ length: 53 }, async (_, index) => {
      const id = `wsi_${(time + index).toString(16).padStart(12, "0")}_${crypto.randomUUID()}`
      await writeFile(resolve(items, `${id}.json`), JSON.stringify({
        id, revision: crypto.randomUUID(), title: `分页资料 ${index}`, description: "",
        createdAt: time + index, updatedAt: time + index, data: { kind: "page", content: "" },
      }))
    }))

    await page.locator('[data-action="activity-library"]').click()
    const library = page.locator('.wb-page[data-page="library"]')
    const navigation = library.locator(".wb-navigation")
    const side = navigation.locator(".wb-nav-spaces")
    await expect(side.getByRole("button", { name: "旧命名空间", exact: true })).toBeVisible()
    await expect(side.getByRole("button", { name: "now", exact: true })).toHaveCount(0)
    await navigation.getByRole("button", { name: "你的条目", exact: true }).click()
    await expect(library.getByRole("heading", { name: "你的条目", exact: true, level: 1 })).toBeVisible()
    await expect(library.getByRole("tab", { name: "文件夹", exact: true })).toHaveCount(0)
    await library.locator(".wb-main").getByRole("button", { name: /^now$/ }).click()
    await expect(library.getByRole("heading", { name: "now", exact: true, level: 1 })).toBeVisible()
    await expect(library.getByRole("tab", { name: "概览", exact: true })).toHaveCount(0)
    await expect(library.locator(".wb-main").getByRole("button", { name: /评分来源/ })).toBeVisible()

    await side.getByRole("button", { name: "旧命名空间", exact: true }).click()
    await expect(library.getByRole("tab", { name: "概览", exact: true })).toBeVisible()
    await library.getByRole("tab", { name: "内容", exact: true }).click()
    await library.locator(".wb-main").getByRole("button", { name: /评分正文/ }).click()
    const main = library.locator(".wb-main")
    const editor = main.locator(".wb-page-content")
    const insert = library.getByRole("group", { name: "页面编辑工具", exact: true }).getByRole("button", { name: "插入内容", exact: true })
    await expect(editor).toContainText("评分采用常规规范。")
    await editor.getByText("评分采用常规规范。", { exact: true }).click()
    await editor.press("End")
    await editor.press("Enter")
    await editor.press("/")
    await page.getByRole("menuitem", { name: "链接到页面", exact: true }).click()
    const picker = library.getByRole("group", { name: "引用资料空间", exact: true })
    await picker.getByRole("searchbox").fill("评分来源")
    await expect(editor).toHaveAttribute("contenteditable", "true")
    await picker.getByRole("button", { name: "评分来源", exact: true }).click()
    await expect(picker).toHaveCount(0)
    await expect(editor.locator(`[data-page-reference="${source.id}"]`)).toHaveText("评分来源")

    const secondStage = editor.getByText("第二阶段。", { exact: true })
    await secondStage.hover()
    const handle = await library.getByRole("button", { name: "移动内容块", exact: true }).boundingBox()
    const target = await editor.getByText("第一阶段。", { exact: true }).boundingBox()
    if (!handle || !target) throw new Error("The block handle or drop target is not visible")
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
    await page.mouse.down()
    await page.mouse.move(target.x + 8, target.y + 3, { steps: 7 })
    await page.mouse.up()
    await expect.soft(editor).toHaveText(/第二阶段。.*第一阶段。/s)

    await editor.getByText("第一阶段。", { exact: true }).click()
    await editor.press("End")
    await page.keyboard.insertText(" @评分来源")
    const mention = library.getByRole("group", { name: "引用资料空间", exact: true })
    await expect(mention).toBeVisible()
    await expect(page.getByRole("dialog", { name: "引用资料空间", exact: true })).toHaveCount(0)
    await mention.getByRole("tab", { name: "文件", exact: true }).click()
    await expect(mention.getByRole("button", { name: "评分来源", exact: true })).toBeVisible()
    await captureLibraryWindow(app, info.outputPath("Windows-Space-inline-mention.png"))
    await editor.press("Enter")
    await expect(editor.locator(`[data-page-reference="${source.id}"]`)).toHaveCount(2)
    await expect(editor).not.toContainText("@评分来源")
    await expect(editor).toHaveText(/第一阶段。\s+评分来源/)
    await editor.getByText("第二阶段。", { exact: true }).click()
    await editor.press("End")
    await page.keyboard.insertText(" @评分登记")
    await mention.getByRole("tab", { name: "会话", exact: true }).click()
    await mention.getByRole("button", { name: "评分登记会话", exact: true }).click()
    await expect(editor.locator(`[data-page-chat="${chat.id}"]`)).toHaveText("评分登记会话")

    await insert.click()
    await page.getByRole("menuitem", { name: "附件", exact: true }).click()
    const attachment = page.getByRole("dialog", { name: "附件", exact: true })
    await attachment.locator('input[type="file"]').setInputFiles({ name: "评分附录.txt", mimeType: "text/plain", buffer: Buffer.from("答题说明") })
    await expect(editor.getByRole("link", { name: "评分附录.txt", exact: true })).toBeVisible()
    await insert.click()
    await page.getByRole("menuitem", { name: "创建子页面", exact: true }).click()
    const child = page.getByRole("dialog", { name: "创建子页面", exact: true })
    await child.getByLabel("标题", { exact: true }).fill("评分细则")
    await child.getByRole("button", { name: "插入内容", exact: true }).click()
    await expect(editor.getByRole("link", { name: "评分细则", exact: true })).toBeVisible()
    await expect(library.locator('.wb-detail-toolbar [role="status"]')).toHaveText("已保存")
    const saved = await request.get(`${server.url}/web/workbench/item?id=${parent.id}`, { headers })
    const stored = (await saved.json() as { data: { content: string } }).data.content
    expect(stored).toContain(`data-page-reference="${source.id}"`)
    expect(stored).toContain(`data-page-chat="${chat.id}"`)
    await expect(library.getByText("子页面", { exact: true })).toHaveCount(0)
    const parentTitle = main.getByRole("textbox", { name: "标题", exact: true })
    const pane = library.getByRole("complementary", { name: "右侧资料", exact: true })
    const childLink = editor.getByRole("link", { name: "评分细则", exact: true })
    const childID = await childLink.getAttribute("data-page-reference")
    expect(childID).toBeTruthy()
    await parentTitle.fill("评分正文（已更名）")
    await childLink.click()
    const childTab = pane.getByRole("tabpanel", { name: "评分细则", exact: true })
    await expect(childTab.getByRole("textbox", { name: "标题", exact: true })).toHaveValue("评分细则")
    await expect(childTab.getByRole("group", { name: "页面编辑工具", exact: true })).toBeVisible()
    await expect(main.locator(".wb-reference-main-title")).toHaveText("评分正文（已更名）")
    await expect(childTab.getByRole("button", { name: /旧命名空间.*评分正文/ })).toBeVisible()
    await expect(parentTitle).toHaveValue("评分正文（已更名）")
    await expect(editor).toContainText("评分采用常规规范。")
    const childEditor = childTab.getByRole("textbox", { name: "正文", exact: true })
    await childEditor.fill("在右侧编辑评分细则。")
    await expect.poll(async () => {
      const response = await request.get(`${server.url}/web/workbench/item?id=${childID}`, { headers })
      return (await response.json() as { data: { content: string } }).data.content
    }).toContain("在右侧编辑评分细则。")
    const stillSaved = await request.get(`${server.url}/web/workbench/item?id=${parent.id}`, { headers })
    expect((await stillSaved.json() as { title: string }).title).toBe("评分正文（已更名）")
    await captureLibraryWindow(app, info.outputPath("Windows-Space-library-references.png"))
    const parentScroller = main.locator(".wb-library-editor")
    const parentScroll = await parentScroller.evaluate((element) => element.scrollTop)
    await childEditor.fill(["在右侧编辑评分细则。", ...Array.from({ length: 60 }, (_, index) => `评分段落 ${index + 1}`)].join("\n"))
    await childEditor.press("Control+End")
    await expect.poll(() => childTab.locator(".wb-library-editor").evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
    expect(await parentScroller.evaluate((element) => element.scrollTop)).toBe(parentScroll)
    await editor.getByRole("link", { name: "评分附录.txt", exact: true }).click()
    const file = pane.getByRole("tabpanel", { name: "评分附录.txt", exact: true })
    await expect(file.getByText("答题说明", { exact: true })).toBeVisible()
    const attachmentPath = info.outputPath("sidebar-attachment.txt")
    await app.evaluate(({ BrowserWindow }, path) => {
      BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_event, item) => item.setSavePath(path))
    }, attachmentPath)
    await file.getByRole("button", { name: "下载文件", exact: true }).click()
    await expect.poll(() => readFile(attachmentPath, "utf8").catch(() => "")).toBe("答题说明")
    await expect(pane.getByRole("tab")).toHaveCount(2)
    const childTrigger = pane.getByRole("tab", { name: "评分细则", exact: true })
    await childTrigger.click()
    await expect(childEditor).toContainText("评分段落 60")
    await childLink.click()
    await expect(pane.getByRole("tab")).toHaveCount(2)
    await pane.getByRole("button", { name: "在右侧打开资料", exact: true }).click()
    const openPicker = page.getByRole("dialog", { name: "在右侧打开资料", exact: true })
    await openPicker.getByRole("searchbox").fill("评分来源")
    await openPicker.getByRole("button", { name: "评分来源", exact: true }).click()
    await expect(pane.getByRole("tabpanel", { name: "评分来源", exact: true })).toContainText("这份资料用于评分。")
    const closeTab = (title: string) => pane.getByRole("tab", { name: title, exact: true })
      .locator("..").getByRole("button", { name: "关闭标签页", exact: true })
    await closeTab("评分来源").click()
    await expect(file.getByText("答题说明", { exact: true })).toBeVisible()
    await closeTab("评分附录.txt").click()
    await test.step("open real Office and other file formats in the right pane", async () => {
      const [word, sheet, slides, pdf, image, html, markdown] = sampleFiles
      const samples: [string, (viewer: Locator) => Promise<void>][] = [
        [word, async (viewer) => {
          await expect(viewer.frameLocator("iframe").getByText("Turtle 实操 字母 C", { exact: true })).toBeVisible()
        }],
        [sheet, async (viewer) => {
          await expect(viewer.getByRole("cell", { name: "42", exact: true })).toBeVisible()
          await viewer.getByRole("combobox", { name: "工作表", exact: true }).selectOption({ label: "明细" })
          await expect(viewer.getByText("工作表切换成功")).toBeVisible()
        }],
        [slides, async (viewer) => {
          await expect(viewer.getByRole("img", { name: "1 / 2" })).toBeVisible()
          await viewer.getByRole("button", { name: "下一页", exact: true }).click()
          await expect(viewer.getByRole("img", { name: "2 / 2" })).toBeVisible()
        }],
        [pdf, async (viewer) => { await expect(viewer.locator(".web-pdf-page canvas:visible").first()).toBeVisible() }],
        [image, async (viewer) => {
          await expect.poll(() => viewer.getByRole("img").evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(760)
        }],
        [html, async (viewer) => {
          const frame = viewer.frameLocator(".web-html-preview > iframe").frameLocator("iframe")
          await expect(frame.getByRole("heading", { name: "网页预览", exact: true })).toBeVisible()
          await frame.getByRole("button", { name: "点一下", exact: true }).press("Enter")
          await expect(frame.getByRole("button", { name: "已连接", exact: true })).toBeVisible()
        }],
        [markdown, async (viewer) => { await expect(viewer.getByRole("heading", { name: "资料说明", exact: true })).toBeVisible() }],
      ]
      for (const [name, verify] of samples) {
        await pane.getByRole("button", { name: "在右侧打开资料", exact: true }).click()
        await openPicker.getByRole("searchbox").fill(name)
        await openPicker.getByRole("button", { name, exact: true }).click()
        const viewer = pane.getByRole("tabpanel", { name, exact: true })
        await verify(viewer)
        if (name === sheet) await captureLibraryWindow(app, info.outputPath("Windows-Space-sidebar-xlsx.png"))
        await expect(viewer.getByRole("button", { name: "在主区打开", exact: true })).toBeVisible()
        await closeTab(name).click()
      }
    })
    await closeTab("评分细则").click()
    await expect(pane).toHaveCount(0)
    await expect(parentTitle).toHaveValue("评分正文（已更名）")
    await childLink.click()
    await pane.getByRole("button", { name: "在右侧打开资料", exact: true }).click()
    await openPicker.getByRole("searchbox").fill("进度表.xlsx")
    await openPicker.getByRole("button", { name: "进度表.xlsx", exact: true }).click()
    await pane.getByRole("tabpanel", { name: "进度表.xlsx", exact: true })
      .getByRole("button", { name: "在主区打开", exact: true }).click()
    await expect(pane).toHaveCount(0)
    await expect(main.locator('[data-component="library-workbook-editor"]')
      .getByRole("textbox", { name: "A1", exact: true })).toBeEditable()
    await side.getByRole("button", { name: "旧命名空间", exact: true }).click()
    await library.getByRole("tab", { name: "内容", exact: true }).click()
    await main.getByRole("button", { name: /评分正文/ }).click()
    await expect(parentTitle).toHaveValue("评分正文（已更名）")
    await parentTitle.fill("评分正文")

    const selectPassage = () => editor.evaluate((element) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
      let text = walker.nextNode()
      while (text && !text.textContent?.includes("评分采用常规规范。")) text = walker.nextNode()
      if (!text) throw new Error("Missing editable paragraph")
      const range = document.createRange()
      range.selectNodeContents(text)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
    })
    const review = library.getByRole("region", { name: "审阅草稿", exact: true })
    const askForRevision = async () => {
      await selectPassage()
      await library.getByRole("button", { name: "请求修改", exact: true }).click()
      const change = page.getByRole("dialog", { name: "请求修改", exact: true })
      await expect(change).toContainText("评分采用常规规范。")
      await change.getByLabel("要求", { exact: true }).fill("措辞更明确")
      await change.getByRole("button", { name: "生成草稿", exact: true }).click()
      await expect(review.getByRole("textbox", { name: "建议内容", exact: true })).toHaveValue("评分适用统一规范。")
    }
    await askForRevision()
    await expect(editor).toContainText("评分采用常规规范。")
    await captureLibraryWindow(app, info.outputPath("Windows-Space-review.png"))
    await review.getByRole("button", { name: "取消", exact: true }).click()
    await expect(editor).toContainText("评分采用常规规范。")
    await askForRevision()
    await review.getByRole("button", { name: "应用", exact: true }).click()
    await expect(editor).toContainText("评分适用统一规范。")

    await test.step("generate at a slash-command position, adjust the request and persist only on Apply", async () => {
      const previousParagraph = "评分适用统一规范。"
      const readParent = async () => {
        const response = await request.get(`${server.url}/web/workbench/item?id=${parent.id}`, { headers })
        expect(response.ok(), await response.text()).toBe(true)
        return await response.json() as { revision: string; data: { content: string } }
      }
      await expect.poll(async () => (await readParent()).data.content).toContain(previousParagraph)
      const before = await readParent()
      const persistedText = (content: string) => content.split("\n").filter((line) => line.trim().length > 0)
      await editor.getByText(previousParagraph, { exact: true }).click()
      await editor.press("End")
      await editor.press("Enter")
      await editor.press("/")
      await page.getByRole("menuitem", { name: "用 AI 生成", exact: true }).click()

      const anchor = editor.locator(":scope > .wb-page-generate-anchor")
      const generation = anchor.getByRole("region", { name: "用 AI 生成", exact: true })
      await expect(generation).toBeVisible()
      await expect.poll(() => anchor.evaluate((element) => element.previousElementSibling?.textContent)).toBe(previousParagraph)
      const prompt = generation.getByRole("textbox", { name: "您想写什么内容？", exact: true })
      const submit = generation.getByRole("button", { name: "生成草稿", exact: true })
      const inlineReview = anchor.getByRole("region", { name: "审阅草稿", exact: true })
      await prompt.fill("增加复查步骤")
      await expect(editor.locator(":scope > p, :scope > div").filter({ hasText: /^\/$/ })).toHaveCount(0)
      await submit.click()
      await expect(inlineReview.getByRole("textbox", { name: "建议内容", exact: true })).toHaveValue("**复查答案**")
      await expect.poll(async () => persistedText((await readParent()).data.content)).toEqual(persistedText(before.data.content))
      await inlineReview.getByRole("button", { name: "调整要求", exact: true }).click()
      await expect(prompt).toHaveValue("增加复查步骤")
      await prompt.fill("增加复查步骤，保持简洁")
      await submit.click()
      await expect(inlineReview.getByRole("textbox", { name: "建议内容", exact: true })).toHaveValue("**复查答案**")
      expect(persistedText((await readParent()).data.content)).toEqual(persistedText(before.data.content))
      await inlineReview.getByRole("button", { name: "应用", exact: true }).click()
      await expect(anchor).toHaveCount(0)
      await expect(editor.locator("strong").filter({ hasText: "复查答案" })).toBeVisible()
      await expect(editor).toHaveText(/评分适用统一规范。.*复查答案.*第一阶段。/s)
      await expect(editor).toContainText("第二阶段。")
      await expect.poll(async () => (await readParent()).data.content).toMatch(/评分适用统一规范。.*\*\*复查答案\*\*.*第一阶段。/s)
      expect((await readParent()).revision).not.toBe(before.revision)
    })
    expect(calls).toHaveLength(4)
    expect(calls.every((call) => !call.tools?.length)).toBe(true)

    await insert.click()
    await page.getByRole("menuitem", { name: "可复用提示", exact: true }).click()
    const promptBlock = page.getByRole("dialog", { name: "可复用提示", exact: true })
    await promptBlock.getByRole("textbox", { name: "要求", exact: true }).fill("总结评分要点")
    await promptBlock.getByRole("button", { name: "插入内容", exact: true }).click()
    await editor.getByRole("link", { name: "总结评分要点", exact: true }).click()
    await expect(page.locator('[data-component="prompt-workspace-context"]')).toContainText("评分正文")
    await expect(page.locator('[data-component="prompt-input"]')).toContainText("总结评分要点")
    await page.locator('[data-action="prompt-attach"]').first().click()
    await page.getByRole("menuitem", { name: "从资料空间添加", exact: true }).click()
    const chatPicker = page.getByRole("dialog", { name: "从资料空间添加", exact: true })
    await chatPicker.getByRole("searchbox").fill("旧命名空间")
    await chatPicker.getByRole("button", { name: "旧命名空间", exact: true }).click()
    await expect(page.locator('[data-component="prompt-workspace-context"]').filter({ hasText: "旧命名空间" })).toBeVisible()
    await page.locator('[data-action="activity-library"]').click()
    await navigation.getByRole("button", { name: "加载更多", exact: true }).click()
    await navigation.getByRole("button", { name: "评分正文", exact: true }).click()
    await editor.getByRole("link", { name: "评分登记会话", exact: true }).click()
    await expect(page.getByText("这里记录评分。", { exact: true })).toBeVisible()
  } finally {
    await app.close()
    provider.close()
  }
})

test("native library uses shared version history for saved file formats", async ({ request }, info) => {
  test.setTimeout(200_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  await mkdir(desktop, { recursive: true })
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: ["file-history"] })),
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
    await prepareLibraryWindow(app, 1460, 940)
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const initialized = await request.post(`${server.url}/web/workbench/library/initialize`, { headers: { authorization }, data: {} })
    expect(initialized.ok(), await initialized.text()).toBe(true)
    const { directory } = await initialized.json() as { directory: string }
    const headers = { authorization, "x-stodex-directory": directory }
    type FileRevision = { id: string; revision: string; versionPath?: string; data: { path: string } }
    const upload = async (filename: string, base64: string, previous?: FileRevision) => {
      const response = await request.post(`${server.url}/web/workbench/library/files`, {
        headers, data: { filename, base64, id: previous?.id, expectedRevision: previous?.revision },
      })
      expect(response.ok(), await response.text()).toBe(true)
      return await response.json() as FileRevision
    }
    const getVersions = async (id: string) => {
      const response = await request.get(`${server.url}/web/workbench/library/history`, { headers, params: { id } })
      expect(response.ok(), await response.text()).toBe(true)
      return await response.json() as FileRevision[]
    }
    const samples = await Promise.all([
      "Turtle C 题目与答案.docx", "进度表.xlsx", "交付演示.pptx", "阅读验收.pdf", "预览插图.png", "交互图.html",
    ].map(async (filename) => {
      const base64 = await readFile(new URL(`./fixtures/library/${filename}`, import.meta.url), "base64")
      return { filename, file: await upload(filename, base64) }
    }))
    const filename = "历史记录验收.md"
    const firstText = "这里是资料的第一版。"
    const first = await upload(filename, Buffer.from(firstText).toString("base64"))
    const second = await upload(filename, Buffer.from("这里是资料的第二版。").toString("base64"), first)

    await page.locator('[data-action="activity-library"]').click()
    const library = page.locator('.wb-page[data-page="library"]')
    const navigation = library.locator(".wb-navigation")
    const all = navigation.getByRole("button", { name: "全部", exact: true })
    const viewer = library.locator(".wb-library-file")
    const trigger = viewer.getByRole("button", { name: "版本历史记录", exact: true })
    const history = library.getByRole("complementary", { name: "版本历史记录", exact: true })
    const preview = library.getByRole("region", { name: "历史版本预览", exact: true })
    const close = history.getByRole("button", { name: "关闭", exact: true })
    const restore = history.getByRole("button", { name: "恢复此版本", exact: true })
    const current = history.getByRole("button", { name: /当前版本/ })
    const archived = history.getByRole("button", { name: /已保存版本|初始版本/ })
    const showFile = async (fileID: string) => {
      await all.click()
      await library.locator(`.wb-main .wb-items button[data-item-id="${fileID}"]`).click()
    }
    const openFile = async (fileID: string) => {
      await showFile(fileID)
      if (await viewer.getAttribute("data-markdown") !== null) {
        await viewer.locator(".wb-library-filename").click()
        await page.getByRole("menuitem", { name: "版本历史记录", exact: true }).click()
      } else {
        const fileTools = viewer.locator(".wb-library-tools").getByRole("button", { name: /版本历史记录|下载文件/ })
        await expect(fileTools).toHaveCount(2)
        await expect(fileTools.first()).toHaveAccessibleName("版本历史记录")
        await trigger.click()
      }
      await expect(history.getByRole("heading", { name: "版本历史记录", exact: true })).toBeVisible()
      await expect(current).toHaveAttribute("aria-pressed", "true")
      await expect(restore).toBeDisabled()
    }

    for (const sample of samples) {
      await test.step(`${sample.filename} opens the history toolbar and records a version`, async () => {
        await openFile(sample.file.id)
        await expect(history.getByText("目前只有当前版本。", { exact: true })).toBeVisible()
        expect((await getVersions(sample.file.id)).map((version) => version.revision)).toEqual([sample.file.revision])
        await history.getByRole("button", { name: "保存当前文件版本", exact: true }).click()
        await archived.click()
        await expect(preview).toBeVisible()
        await expect(restore).toBeEnabled()
        const versions = await getVersions(sample.file.id)
        expect(versions).toHaveLength(2)
        expect(versions[1].revision).toBe(sample.file.revision)
        expect(versions[1].versionPath).toBeTruthy()
        await close.click()
        await expect(history).toBeHidden()
      })
    }

    await test.step("restores archived Markdown bytes as a new current revision", async () => {
      await openFile(first.id)
      await archived.click()
      await expect(preview).toContainText(firstText)
      await restore.click()
      const confirmation = page.getByRole("dialog", { name: "恢复此版本？", exact: true })
      await confirmation.getByRole("button", { name: "恢复此版本", exact: true }).click()
      await expect(confirmation).toBeHidden()
      await expect(archived).toHaveCount(2)
      await expect(current).toHaveAttribute("aria-pressed", "true")
      await expect(preview).toBeHidden()
      const [restored, ...older] = await getVersions(first.id)
      expect(older.map((version) => version.revision)).toEqual([second.revision, first.revision])
      expect(restored.revision).not.toBe(second.revision)
      expect(restored.revision).not.toBe(first.revision)
      expect(await readFile(resolve(directory, restored.data.path), "utf8")).toBe(firstText)
      await page.keyboard.press("Escape")
      await expect(history).toBeHidden()
      await expect(viewer.locator(".wb-library-filename")).toBeFocused()
      await expect(viewer).toContainText(firstText)
    })

    await test.step("restores an earlier PPTX slide and downloads the exact original bytes", async () => {
      const name = "幻灯片历史恢复.pptx"
      const original = await readFile(new URL("./fixtures/library/交付演示.pptx", import.meta.url))
      const { strFromU8, strToU8, unzipSync, zipSync } = createRequire(new URL("../../app/package.json", import.meta.url))("fflate") as {
        strFromU8: (bytes: Uint8Array) => string
        strToU8: (text: string) => Uint8Array
        unzipSync: (bytes: Uint8Array) => Record<string, Uint8Array>
        zipSync: (parts: Record<string, Uint8Array>) => Uint8Array
      }
      const parts = unzipSync(original)
      const firstSlidePath = "ppt/slides/slide1.xml"
      const originalText = "Review the first slide"
      const revisedText = "Revised slide text"
      const originalSlide = strFromU8(parts[firstSlidePath])
      expect(originalSlide).toContain(`<a:t>${originalText}</a:t>`)
      parts[firstSlidePath] = strToU8(originalSlide.replace(`<a:t>${originalText}</a:t>`, `<a:t>${revisedText}</a:t>`))
      const revised = Buffer.from(zipSync(parts))
      const originalVersion = await upload(name, original.toString("base64"))
      const revisedVersion = await upload(name, revised.toString("base64"), originalVersion)
      const displayedText = (slide: Locator) => slide.evaluate((image: HTMLImageElement) => {
        const svg = new DOMParser().parseFromString(decodeURIComponent(image.src.slice(image.src.indexOf(",") + 1)), "image/svg+xml")
        return Array.from(svg.querySelectorAll("text")).map((text) => text.textContent).join(" ")
      })

      await openFile(originalVersion.id)
      const canvas = viewer.locator(".wb-slide-canvas")
      const currentSlide = canvas.getByRole("img", { name: "1 / 2", exact: true })
      await expect(currentSlide).toBeVisible()
      await expect.poll(() => displayedText(currentSlide)).toContain(revisedText)
      await archived.click()
      const archivedSlide = preview.getByRole("img", { name: "1 / 2", exact: true })
      await expect(archivedSlide).toBeVisible()
      await expect.poll(() => displayedText(archivedSlide)).toContain(originalText)
      await preview.getByRole("button", { name: "下一页", exact: true }).click()
      await expect.poll(() => displayedText(preview.getByRole("img", { name: "2 / 2", exact: true }))).toContain("Review the second slide")

      await restore.click()
      const confirmation = page.getByRole("dialog", { name: "恢复此版本？", exact: true })
      await confirmation.getByRole("button", { name: "恢复此版本", exact: true }).click()
      await expect(confirmation).toBeHidden()
      await expect(archived).toHaveCount(2)
      await expect(current).toHaveAttribute("aria-pressed", "true")
      await expect(preview).toBeHidden()
      const [restored, ...older] = await getVersions(originalVersion.id)
      expect(older.map((version) => version.revision)).toEqual([revisedVersion.revision, originalVersion.revision])
      expect(older.map((version) => version.revision)).not.toContain(restored.revision)
      expect(await readFile(resolve(directory, restored.data.path))).toEqual(original)

      await close.click()
      await showFile(originalVersion.id)
      await expect(currentSlide).toBeVisible()
      await expect.poll(() => displayedText(currentSlide)).toContain(originalText)
      expect(await displayedText(currentSlide)).not.toContain(revisedText)
      const destination = info.outputPath("restored.pptx")
      await app.evaluate(({ BrowserWindow }, file) => {
        BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_event, item) => item.setSavePath(file))
      }, destination)
      await viewer.getByRole("button", { name: "下载文件", exact: true }).click()
      await expect.poll(() => readFile(destination).then((bytes) => bytes.equals(original), () => false)).toBe(true)
    })
  } finally {
    await app.close()
  }
})

test("native presentation edits slide objects, formats text and persists the PPTX", async ({ request }, info) => {
  test.setTimeout(220_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  await mkdir(desktop, { recursive: true })
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: ["library-tools"] })),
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
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await prepareLibraryWindow(app, 1400, 900)
    await page.locator('[data-action="activity-library"]').click()
    const library = page.locator('.wb-page[data-page="library"]')
    const navigation = library.locator(".wb-navigation")
    await navigation.getByRole("button", { name: "创建", exact: true }).click()
    await page.getByRole("menuitem", { name: "创建幻灯片", exact: true }).click()
    const toolbar = library.getByRole("group", { name: "幻灯片编辑工具", exact: true })
    const slide = library.locator('[data-component="library-slide-editor"]')
    await toolbar.getByRole("button", { name: "插入文本框", exact: true }).click()
    const textbox = slide.locator(".wb-slide-text-input")
    await textbox.fill("普通加粗")
    await textbox.press("Control+End")
    await textbox.press("Shift+ArrowLeft")
    await textbox.press("Shift+ArrowLeft")
    const format = slide.getByRole("group", { name: "文字格式", exact: true })
    await format.getByRole("button", { name: "加粗", exact: true }).click()
    await expect(format.getByRole("button", { name: "加粗", exact: true })).toHaveAttribute("aria-pressed", "true")
    const font = format.getByRole("button", { name: "字体", exact: true })
    const windowSize = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      const original = win.getContentSize()
      win.setContentSize(1024, 800)
      return original
    })
    await font.click()
    const fontMenu = page.locator(".wb-slide-choice-menu")
    await expect(fontMenu.getByRole("menuitemradio", { name: "Arial", exact: true })).toBeChecked()
    const menuBounds = await fontMenu.boundingBox()
    expect(menuBounds!.x).toBeGreaterThanOrEqual(0)
    expect(menuBounds!.x + menuBounds!.width).toBeLessThanOrEqual(await page.evaluate(() => innerWidth))
    await captureLibraryWindow(app, info.outputPath("PPT-font-menu.png"))
    await page.keyboard.press("Escape")
    await expect(textbox).toBeFocused()
    await font.click()
    await fontMenu.getByRole("menuitemradio", { name: "Georgia", exact: true }).click()
    await expect(font).toHaveText("Georgia")
    await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(size[0], size[1]), windowSize)
    await format.getByLabel("文字颜色", { exact: true }).fill("#184b8a")
    await format.getByRole("button", { name: "字号", exact: true }).click()
    await page.getByRole("menuitemradio", { name: "28 磅", exact: true }).click()
    await format.getByRole("button", { name: "段落对齐", exact: true }).click()
    await page.getByRole("menuitemradio", { name: "居中", exact: true }).click()
    await format.getByRole("button", { name: "更多文字格式", exact: true }).click()
    await format.getByRole("button", { name: "斜体", exact: true }).click()
    await format.getByRole("button", { name: "链接", exact: true }).click()
    const link = page.getByRole("dialog", { name: "链接", exact: true })
    await link.getByRole("textbox", { name: "网页地址", exact: true }).fill("https://example.com/slide")
    await link.getByRole("button", { name: "保存", exact: true }).click()
    await expect(link).toHaveCount(0)
    await format.getByRole("button", { name: "评论", exact: true }).click()
    const comments = page.getByRole("dialog", { name: "评论", exact: true })
    await comments.getByRole("textbox", { name: "添加评论", exact: true }).fill("工具栏验收评论")
    await comments.getByRole("button", { name: "添加评论", exact: true }).click()
    await expect(comments).toContainText("工具栏验收评论")
    await comments.getByRole("button", { name: "取消", exact: true }).click()

    const chooser = page.waitForEvent("filechooser")
    await toolbar.getByRole("button", { name: "插入图片", exact: true }).click()
    await (await chooser).setFiles(fileURLToPath(new URL("./fixtures/library/预览插图.png", import.meta.url)))
    const image = slide.locator('[data-slide-object-kind="picture"]')
    await image.click()
    await expect(image).toHaveAttribute("aria-pressed", "true")
    await image.press("Delete")
    await expect(image).toHaveCount(0)

    const insert = toolbar.getByRole("button", { name: "插入对象", exact: true })
    await insert.click()
    await page.getByRole("menuitem", { name: "图表", exact: true }).hover()
    await page.getByRole("menuitem", { name: "柱状图", exact: true }).click()
    const chart = page.getByRole("dialog", { name: "柱状图", exact: true })
    await chart.getByRole("textbox", { name: "图表数据", exact: true }).fill("一月\t1,200\n二月,18")
    await chart.getByRole("button", { name: "插入", exact: true }).click()
    await expect(chart).toHaveCount(0)
    await slide.locator('[data-slide-object-kind="chart"]').click()
    const objectTools = slide.getByRole("group", { name: "对象工具", exact: true })
    await objectTools.getByRole("button", { name: "图表数据", exact: true }).click()
    const chartData = page.getByRole("dialog", { name: "图表数据", exact: true })
    const value = chartData.getByRole("spinbutton", { name: "系列 1 1", exact: true })
    await expect(value).toHaveValue("1200")
    await value.fill("1350")
    await chartData.getByRole("button", { name: "添加类别", exact: true }).click()
    await chartData.getByRole("textbox", { name: "类别 3", exact: true }).fill("三月")
    await chartData.getByRole("spinbutton", { name: "系列 1 3", exact: true }).fill("23")
    await chartData.getByRole("button", { name: "保存", exact: true }).click()
    await expect(chartData).toHaveCount(0)
    await insert.click()
    await page.getByRole("menuitem", { name: "表格", exact: true }).click()
    const table = page.getByRole("dialog", { name: "插入表格", exact: true })
    await table.getByRole("spinbutton", { name: "行数", exact: true }).fill("2")
    await table.getByRole("button", { name: "插入", exact: true }).click()
    await expect(table).toHaveCount(0)
    await slide.locator('[data-slide-object-kind="table"]').click()
    const cellName = "第 1 行，第 1 列"
    await slide.getByRole("button", { name: cellName, exact: true }).click()
    const cell = slide.getByRole("textbox", { name: cellName, exact: true })
    await cell.fill("画布内直接修改")
    const nextCell = "第 1 行，第 2 列"
    await slide.getByRole("button", { name: nextCell, exact: true }).click()
    await expect(slide.getByRole("textbox", { name: nextCell, exact: true })).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(cell).toHaveCount(0)
    await insert.press("Enter")
    await page.getByRole("menuitem", { name: "形状", exact: true }).press("ArrowRight")
    await page.getByRole("menuitem", { name: "矩形", exact: true }).press("Enter")
    const shape = slide.getByRole("button", { name: "矩形", exact: true })
    await shape.click()
    await objectTools.getByLabel("形状填充", { exact: true }).fill("#2361ac")
    await objectTools.getByLabel("形状轮廓", { exact: true }).fill("#244324")
    const dragObject = async (target: Locator, dx: number, dy: number) => {
      const rect = await target.boundingBox()
      expect(rect).not.toBeNull()
      const x = rect!.x + rect!.width / 2
      const y = rect!.y + rect!.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + dx, y + dy, { steps: 5 })
      await page.mouse.up()
    }
    const beforeMove = (await shape.boundingBox())!
    await dragObject(shape, 52, 20)
    await expect.poll(async () => (await shape.boundingBox())?.x ?? 0).toBeGreaterThan(beforeMove.x + 45)
    await expect.poll(async () => (await shape.boundingBox())?.y ?? 0).toBeGreaterThan(beforeMove.y + 14)
    await dragObject(slide.getByRole("button", { name: "调整对象大小", exact: true }), 45, 31)
    await expect.poll(async () => (await shape.boundingBox())?.width ?? 0).toBeGreaterThan(beforeMove.width + 39)
    await expect.poll(async () => (await shape.boundingBox())?.height ?? 0).toBeGreaterThan(beforeMove.height + 25)

    const slideMenu = slide.getByRole("button", { name: "幻灯片操作", exact: true })
    const slideAction = async (name: string) => {
      await slideMenu.click()
      await page.getByRole("menuitem", { name, exact: true }).click()
    }
    const thumbnail = (index: number) => slide.getByRole("button", { name: `幻灯片 ${index}`, exact: true })
    await slideAction("复制幻灯片")
    await expect(thumbnail(2)).toHaveAttribute("aria-current", "true")
    await slideAction("向上移动一页")
    await expect(thumbnail(1)).toHaveAttribute("aria-current", "true")
    await slideAction("删除幻灯片")
    await expect(thumbnail(2)).toHaveCount(0)

    const save = library.locator(".wb-slide-save")
    await expect(save.getByRole("status")).toHaveText("已保存")
    const id = await page.evaluate(() => {
      const route = localStorage.getItem("stodex.desktop.window.library-tools.last-active-url")
      return route && new URL(route, "https://desktop.local").searchParams.get("workbenchItem")
    })
    expect(id).toBeTruthy()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const init = await request.post(`${server.url}/web/workbench/library/initialize`, { headers: { authorization }, data: {} })
    expect(init.ok()).toBe(true)
    const { directory } = await init.json() as { directory: string }
    const stored = await request.get(`${server.url}/web/workbench/item?id=${id}`, { headers: { authorization, "x-stodex-directory": directory } })
    expect(stored.ok()).toBe(true)
    const item = await stored.json() as { data: { path: string } }
    const { unzipSync, strFromU8 } = createRequire(new URL("../../app/package.json", import.meta.url))("fflate")
    const entries = unzipSync(await readFile(resolve(directory, item.data.path)))
    const slideXML = strFromU8(entries["ppt/slides/slide1.xml"])
    expect(slideXML).toContain(">普通</a:t>")
    expect(slideXML).toMatch(/<a:r><a:rPr(?=[^>]*b="1")(?=[^>]*i="1")(?=[^>]*sz="2800")[^>]*>[^]*?typeface="Georgia"[^]*?<a:t>加粗<\/a:t>/)
    expect(slideXML).toContain('algn="ctr"')
    expect(slideXML.toUpperCase()).toContain('VAL="184B8A"')
    expect(slideXML).toContain("<a:tbl>")
    expect(slideXML).toContain(">画布内直接修改</a:t>")
    expect(slideXML).toContain('prst="rect"')
    expect(slideXML.toUpperCase()).toContain('VAL="2361AC"')
    expect(slideXML.toUpperCase()).toContain('VAL="244324"')
    expect(slideXML).not.toContain("<p:pic>")
    expect(strFromU8(entries["ppt/slides/_rels/slide1.xml.rels"])).toContain("https://example.com/slide")
    expect(Object.entries(entries).some(([name, bytes]) => name.startsWith("ppt/charts/chart") &&
      strFromU8(bytes).includes("三月") && strFromU8(bytes).includes("<c:v>1350</c:v>") && strFromU8(bytes).includes("<c:v>23</c:v>"))).toBe(true)
    expect(Object.keys(entries).some((name) => name.startsWith("ppt/embeddings/") && name.endsWith(".xlsx"))).toBe(true)
    expect(Object.entries(entries).some(([name, bytes]) => name.startsWith("ppt/comments/") && strFromU8(bytes).includes("工具栏验收评论"))).toBe(true)
    await test.step("downloads a PDF containing every slide in the current draft", async () => {
      await toolbar.getByRole("button", { name: "添加幻灯片", exact: true }).click()
      await expect(thumbnail(2)).toHaveAttribute("aria-current", "true")
      await toolbar.getByRole("button", { name: "插入文本框", exact: true }).click()
      await textbox.fill("第二页复查")
      const destination = info.outputPath("slide-export.pdf")
      await app.evaluate(({ BrowserWindow }, path) => {
        BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_event, item) => item.setSavePath(path))
      }, destination)
      await save.getByRole("button", { name: "导出 PDF", exact: true }).click()
      await expect.poll(() => stat(destination).then((file) => file.size, () => 0)).toBeGreaterThan(4000)
      const { PDFDocument } = createRequire(new URL("../../app/package.json", import.meta.url))("pdf-lib")
      const exported = await PDFDocument.load(await readFile(destination))
      expect(exported.getPageCount()).toBe(2)
      const dimensions = exported.getPage(0).getSize()
      expect(dimensions.width / dimensions.height).toBeCloseTo(16 / 9, 4)
    })
    await navigation.getByRole("button", { name: "幻灯片", exact: true }).click()
    await expect(page.getByRole("dialog", { name: "放弃未保存的修改？" })).toHaveCount(0)
    const catalog = library.locator(".wb-main")
    await expect(catalog.getByRole("heading", { name: "幻灯片", exact: true, level: 1 })).toBeVisible()
    await catalog.locator(".wb-items").getByRole("button", { name: /无标题的幻灯片/ }).click()
    await expect(thumbnail(1)).toHaveAttribute("aria-current", "true")
    await expect(thumbnail(2)).toHaveCount(1)
    await slide.locator('[data-slide-object-kind="table"]').click({ position: { x: 12, y: 12 } })
    await slide.getByRole("button", { name: cellName, exact: true }).click()
    await expect(cell).toHaveValue("画布内直接修改")

    await test.step("keeps page formatting reversible and closes the floating toolbar after save", async () => {
      await navigation.getByRole("button", { name: "创建", exact: true }).click()
      await page.getByRole("menuitem", { name: "创建页面", exact: true }).click()
      const editor = library.getByRole("textbox", { name: "正文", exact: true })
      await editor.fill("选区按钮")
      await editor.press("Control+End")
      await page.keyboard.press("Shift+Home")
      const selection = library.getByRole("group", { name: "文字格式", exact: true })
      const code = selection.getByRole("button", { name: "行内代码", exact: true })
      const bold = selection.getByRole("button", { name: "加粗", exact: true })
      await bold.click()
      await expect(bold).toHaveAttribute("aria-pressed", "true")
      await code.click()
      await expect(code).toHaveAttribute("aria-pressed", "true")
      await code.click()
      await expect(code).toHaveAttribute("aria-pressed", "false")
      await expect(editor.locator("code")).toHaveCount(0)
      await expect(editor.locator("b, strong")).toHaveText("选区按钮")
      await editor.press("Control+End")
      await editor.press("Enter")
      await library.getByRole("group", { name: "页面编辑工具", exact: true }).getByRole("button", { name: "表格", exact: true }).click()
      const firstCell = editor.locator("table th").first()
      await firstCell.click()
      await page.keyboard.insertText("表格内选区")
      await page.keyboard.press("Shift+Home")
      await expect(selection).toBeVisible()
      await expect(library.locator('.wb-detail-toolbar [role="status"]')).toHaveText("已保存")
      await library.getByRole("textbox", { name: "标题", exact: true }).click()
      await expect(selection).toBeHidden()
      await firstCell.click()
      await expect(library.getByRole("button", { name: "表格操作", exact: true })).toBeVisible()
    })
    expect(errors).toEqual([])
  } finally {
    await app.close()
  }
})
