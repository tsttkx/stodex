import { _electron, expect, test, type APIRequestContext, type TestInfo } from "@playwright/test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { captureLibraryWindow } from "./library-screenshot"

const require = createRequire(import.meta.url)
async function desktop(info: TestInfo, request: APIRequestContext) {
  const profile = info.outputPath("profile")
  const settings = resolve(profile, "desktop")
  await mkdir(settings, { recursive: true })
  await writeFile(resolve(settings, "stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }))
  const app = await _electron.launch({ executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])],
    env: { ...process.env, STODEX_TEST_ROOT: profile, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_BACKGROUND: "1" } })
  const page = await app.firstWindow()
  await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
  const server = await page.evaluate(() => window.api.awaitInitialization())
  const authorization = "Basic " + Buffer.from(server.username + ":" + server.password).toString("base64")
  const base = server.url + "/web/workbench"
  const init = await request.post(base + "/library/initialize", { headers: { authorization }, data: {} })
  expect(init.ok()).toBe(true)
  const { directory } = await init.json()
  const headers = { authorization, "x-stodex-directory": directory }
  const upload = async (filename: string, bytes: Buffer, parentID?: string) => {
    const response = await request.post(base + "/library/files", { headers, data: { filename, base64: bytes.toString("base64"), parentID } })
    expect(response.ok(), await response.text()).toBe(true)
    return await response.json() as { id: string }
  }
  const item = async (title: string, data: object, parentID?: string) => {
    const response = await request.put(base + "/item", { headers, data: { title, description: "", data, parentID } })
    expect(response.ok(), await response.text()).toBe(true)
    return await response.json() as { id: string }
  }
  const bytes = async (id: string) => {
    const res = await request.get(base + "/item", { headers, params: { id } })
    return readFile(resolve(directory, (await res.json()).data.path))
  }
  const enter = () => page.locator('[data-action="activity-library"]').click()
  const main = page.locator(".wb-main")
  return { app, page, upload, item, bytes, enter, main }
}

test("Markdown writing layout, local code scrolling and save feedback in the desktop window", async ({ request }, info) => {
  test.setTimeout(150_000)
  const host = await desktop(info, request)
  let release = () => {}
  try {
    const name = "文档排版.md"
    const original = ["# Workflow 二级详情页 UI 设计稿", "", "> 保持现有整体布局", ">", "> 1. 运行记录", "> 2. 滚动区域",
      "", "---", "", "## 1. 最终界面", "", "```text", "┌" + "─".repeat(125) + "┐",
      "│ Agents / Phases    │ Agent Detail", "└" + "─".repeat(125) + "┘", "```", "", "文档正文"].join("\n")
    const entry = await host.upload(name, Buffer.from(original))
    await host.enter()
    await host.main.getByRole("button", { name, exact: true }).click()
    const editor = host.main.getByRole("textbox", { name: "正文" })
    const scroller = host.main.locator(".web-file-preview-text[data-markdown]")
    const code = editor.locator("pre")
    for (const width of [1500, 860]) {
      await host.app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setContentSize(w, 850), width)
      await expect(editor.getByRole("heading", { level: 1 })).toHaveCSS("font-size", "24px")
      await expect(editor.getByRole("heading", { level: 2 })).toHaveCSS("font-size", "20px")
      await expect(editor).toHaveCSS("font-size", "16px")
      await expect(editor.locator("blockquote")).toHaveCSS("border-inline-start-width", "2px")
      await expect(editor.locator("ol")).toHaveCSS("list-style-type", "decimal")
      await expect(editor.locator("hr")).toHaveCSS("border-top-width", "1px")
      await expect(code).toHaveCSS("white-space", "pre")
      await expect(code).toHaveCSS("border-radius", "8px")
      await expect(code).toHaveCSS("background-color", "rgb(245, 245, 245)")
      const actions = host.main.locator(".wb-md-actions")
      const buttons = actions.getByRole("button")
      await expect(buttons).toHaveCount(4)
      for (const [index, name] of ["撤销", "重做", "下载文件", "分享"].entries())
        await expect(buttons.nth(index)).toHaveAccessibleName(name)
      const groups = await actions.locator(".wb-markdown-history, .wb-md-delivery").evaluateAll(elements =>
        elements.map(el => { const { top, height } = el.getBoundingClientRect(); return { top, height } }))
      expect(groups).toHaveLength(2)
      expect(groups[0]).toEqual(groups[1])
      expect(groups[0].height).toBe(34)
      await buttons.last().click()
      await expect(host.page.getByRole("menuitem", { name: "复制为 Markdown" })).toBeVisible()
      await host.page.keyboard.press("Escape")
      await host.main.getByRole("button", { name, exact: true }).click()
      await expect(host.page.getByRole("menuitem", { name: "源码", exact: true })).toBeVisible()
      await expect(host.page.getByRole("menuitem", { name: "版本历史记录", exact: true })).toBeVisible()
      await host.page.getByRole("menuitem", { name: "预览缩放", exact: true }).hover()
      await host.page.getByRole("menuitem", { name: "适合宽度", exact: true }).click()
      await expect.poll(() => code.evaluate(el => { el.scrollLeft = 80; return el.scrollLeft })).toBeGreaterThan(0)
      await code.evaluate(el => { el.scrollLeft = 0 })
      expect(await scroller.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      const bounds = (await editor.boundingBox())!
      const view = (await scroller.boundingBox())!
      expect(bounds.width).toBeLessThanOrEqual(704)
      if (width === 1500) expect(bounds.width).toBe(704)
      expect(Math.abs(bounds.x + bounds.width / 2 - view.x - view.width / 2)).toBeLessThan(2)
      await captureLibraryWindow(host.app, info.outputPath("Markdown-" + width + ".png"))
      if (width === 1500) {
        const box = (await actions.boundingBox())!
        await captureLibraryWindow(host.app, info.outputPath("Markdown-右上角.png"), {
          x: Math.floor(box.x) - 12, y: Math.floor(box.y) - 10,
          width: Math.ceil(box.width) + 18, height: Math.ceil(box.height) + 24,
        })
      }
    }
    const ring = host.main.locator(".wb-saving-ring")
    await expect(ring).toHaveCount(0)
    const undo = host.main.getByRole("button", { name: "撤销", exact: true })
    const redo = host.main.getByRole("button", { name: "重做", exact: true })
    await expect(undo).toBeDisabled()
    await editor.getByText("文档正文", { exact: true }).click()
    await host.page.keyboard.press("End")
    await host.page.keyboard.insertText("修改")
    await undo.click()
    await expect(editor.getByText("文档正文", { exact: true })).toBeVisible()
    const hold = new Promise<void>(resolve => { release = resolve })
    await host.page.route("**/web/workbench/library/files*", async route => {
      if (route.request().method() === "POST") await hold
      await route.continue()
    })
    await redo.click()
    await expect(editor.getByText("文档正文修改", { exact: true })).toBeVisible()
    await expect(ring).toBeVisible()
    await expect(host.main.locator(".wb-saving-slot")).toHaveText("正在保存…")
    await ring.hover()
    await expect(host.page.getByRole("tooltip", { name: "正在保存…" })).toBeVisible()
    expect(await ring.evaluate(el => getComputedStyle(el, "::before").animationName)).toBe("wb-saving-turn")
    await captureLibraryWindow(host.app, info.outputPath("Markdown-正在保存.png"))
    await host.page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" })
    await expect.poll(() => ring.evaluate(el => getComputedStyle(el, "::before").animationName)).toBe("none")
    await expect(scroller).toHaveCSS("background-color", "rgb(32, 32, 32)")
    release()
    await expect.poll(async () => (await host.bytes(entry.id)).toString()).toBe(original + "修改")
    await expect(ring).toHaveCount(0)
  } finally {
    release()
    await host.app.close()
  }
})

test("format Markdown selections without rewriting surrounding source", async ({ request }, info) => {
  test.setTimeout(180_000)
  const host = await desktop(info, request)
  try {
    const name = "格式验收.md"
    const before = "\uFEFF# Header\r\n\r\n文字甲\r\n\r\n文字乙\r\n\r\n[原链接](https://example.com)\n"
    const entry = await host.upload(name, Buffer.from(before))
    await host.enter()
    await host.main.getByRole("button", { name, exact: true }).click()
    const editor = host.main.getByRole("textbox", { name: "正文" })
    const bar = host.main.getByRole("toolbar", { name: "文字格式" })
    const select = async (text: string) => {
      const block = editor.getByText(text, { exact: true }).last()
      await block.click()
      await editor.press("Home")
      await editor.press("Shift+End")
      await expect(bar).toBeVisible()
    }
    const check = (part: string) => expect.poll(async () => (await host.bytes(entry.id)).toString()).toContain(part)
    await select("文字甲")
    for (const [label, marker] of [["加粗","**"], ["斜体","*"]]) {
      const button = bar.getByRole("button", { name: label, exact: true })
      await button.click()
      await check(marker + "文字甲" + marker)
      await expect(button).toHaveAttribute("aria-pressed", "true")
      await button.click()
      await expect.poll(async () => (await host.bytes(entry.id)).toString()).toBe(before)
    }
    await editor.press("Control+e")
    await check("\x60文字甲\x60")
    await editor.press("Control+e")
    await expect.poll(async () => (await host.bytes(entry.id)).toString()).toBe(before)
    await bar.getByRole("button", { name: "段落类型" }).click()
    await host.page.getByRole("menuitemradio", { name: "二级标题" }).click()
    await check("## 文字甲\r\n")
    await expect(editor.getByRole("heading", { level: 2, name: "文字甲" })).toBeVisible()
    await select("文字乙")
    await bar.getByRole("button", { name: "段落类型" }).click()
    await host.page.getByRole("menuitemradio", { name: "编号列表" }).click()
    await check("1. 文字乙")
    await select("文字乙")
    await captureLibraryWindow(host.app, info.outputPath("Markdown工具栏.png"))
    const panel = await host.main.locator(".wb-library-file").boundingBox()
    const tools = await bar.boundingBox()
    expect(tools!.x).toBeGreaterThanOrEqual(panel!.x)
    expect(tools!.x + tools!.width).toBeLessThanOrEqual(panel!.x + panel!.width)
    await bar.getByRole("button", { name: "链接", exact: true }).click()
    const dialog = host.page.getByRole("dialog", { name: "链接" })
    await dialog.getByRole("textbox").fill("https://example.org/test")
    await dialog.getByRole("button", { name: "保存" }).click()
    await check("[文字乙](<https://example.org/test>)")
    const result = before.replace("文字甲", "## 文字甲").replace("文字乙", "1. [文字乙](<https://example.org/test>)")
    expect((await host.bytes(entry.id)).toString()).toBe(result)
    await host.page.locator(".wb-navigation").getByRole("button", { name: "全部", exact: true }).click()
    await host.main.getByRole("button", { name, exact: true }).click()
    await expect(editor.getByRole("link", { name: "文字乙" })).toHaveAttribute("href","https://example.org/test")
    const download = info.outputPath("formatted.md")
    await host.app.evaluate(({ BrowserWindow }, path) => BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_event, item) => item.setSavePath(path)), download)
    await host.main.getByRole("button", { name: "下载文件" }).click()
    await expect.poll(() => readFile(download,"utf8").catch(() => "")).toBe(result)
  } finally { await host.app.close() }
})

test("Markdown: dragging across a code fence opens the compact toolbar and formats only selected lines", async ({ request }, info) => {
  test.setTimeout(150_000)
  const host = await desktop(info, request)
  try {
    const name = "选区样式.md"
    const fence = "\x60\x60\x60"
    const lines = ["┌──────────────────────────────┐", "│ Workflow detail", "│ 中等复杂流程任务", "│ Agents / Phases", "└──────────────────────────────┘"]
    const original = ["\uFEFF## 1. 最终界面", "", fence + "text", ...lines, fence, "", "以下是正文。"].join("\r\n")
    const entry = await host.upload(name, Buffer.from(original))
    await host.enter()
    await host.main.getByRole("button", { name, exact: true }).click()
    const editor = host.main.getByRole("textbox", { name: "正文" })
    const pre = editor.locator("pre")
    const bar = host.main.getByRole("toolbar", { name: "文字格式" })
    const trigger = bar.getByRole("button", { name: "段落类型" })
    const menu = host.page.getByRole("menu")
    const options = ["正文", "一级标题", "二级标题", "三级标题", "编号列表", "项目符号列表", "检查清单"]
    for (const width of [1440, 860]) {
      await host.app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setContentSize(w, 800), width)
      const points = await pre.evaluate(element => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
        const nodes: Node[] = []
        for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node)
        return ["Workflow detail", "Agents / Phases"].map((line, index) => {
          const node = nodes.find(n => n.textContent?.includes(line))!
          const at = node.textContent!.indexOf(line) + (index ? line.length : 0)
          const range = document.createRange()
          range.setStart(node, at)
          range.collapse(true)
          const box = range.getBoundingClientRect()
          return { x: box.x, y: box.top + box.height / 2 }
        })
      })
      await host.page.mouse.move(points[0].x, points[0].y)
      await host.page.mouse.down()
      await host.page.mouse.move(points[1].x, points[1].y, { steps: 8 })
      await host.page.mouse.up()
      await expect.poll(() => host.page.evaluate(() => getSelection()?.toString())).toContain("中等复杂流程任务")
      await expect(bar.getByRole("button")).toHaveCount(4)
      for (const [index, label] of ["链接", "加粗", "斜体", "段落类型"].entries()) {
        const button = bar.getByRole("button").nth(index)
        await expect(button).toHaveAccessibleName(label)
        await expect(button).toBeEnabled()
      }
      await expect(trigger).toHaveText("正文")
      await trigger.click()
      await expect(menu.getByRole("menuitemradio")).toHaveText(options)
      await expect(menu.getByRole("menuitemradio", { name: "正文" })).toHaveAttribute("aria-checked", "true")
      await expect(menu).toHaveCSS("width", "200px")
      expect(await pre.evaluate(el => getComputedStyle(el, "::selection").backgroundColor)).toBe("rgb(189, 213, 244)")
      const selected = menu.getByRole("menuitemradio", { name: "正文" })
      expect(await selected.evaluate(el => getComputedStyle(el.querySelector('[data-slot="menu-v2-item-indicator"]')!).color))
        .toBe(await bar.evaluate(el => getComputedStyle(el).color))
      if (width === 1440) {
        const box = (await bar.boundingBox())!
        const list = (await menu.boundingBox())!
        await captureLibraryWindow(host.app, info.outputPath("Markdown-选区菜单.png"), {
          x: Math.floor(box.x) - 80, y: Math.floor(box.y) - 30,
          width: Math.ceil(list.x + list.width - box.x) + 115, height: Math.ceil(list.y + list.height - box.y) + 60,
        })
      }
      if (width === 1440) {
        await host.page.keyboard.press("Escape")
        await expect(menu).not.toBeVisible()
        await expect.poll(() => host.page.evaluate(() => getSelection()?.toString())).toContain("中等复杂流程任务")
      }
    }
    await menu.getByRole("menuitemradio", { name: "二级标题" }).click()
    await expect(editor.getByRole("heading", { name: "│ 中等复杂流程任务", exact: true })).toBeVisible()
    await expect(pre).toHaveCount(2)
    const expected = ["\uFEFF## 1. 最终界面", "", fence + "text", lines[0], fence,
      ...lines.slice(1,-1).map(line => "## " + line), fence + "text", lines.at(-1), fence, "", "以下是正文。"].join("\r\n")
    await expect.poll(async () => (await host.bytes(entry.id)).toString()).toBe(expected)
  } finally { await host.app.close() }
})

test("format and move Excel cells, persist styles and translated formulas in the .xlsx", async ({ request }, info) => {
  test.setTimeout(220_000)
  const host = await desktop(info, request)
  try {
    const name = "进度表.xlsx"
    const input = await readFile(new URL("./fixtures/library/进度表.xlsx", import.meta.url))
    await host.upload(name, input)
    await host.enter()
    await host.main.getByRole("button", { name, exact: true }).click()
    const bar = host.main.getByRole("toolbar", { name: "单元格格式" })
    const cell = (name: string) => host.main.getByRole("textbox", { name, exact: true })
    const choose = async (button: string, value: string) => {
      await bar.getByRole("button", { name: button, exact: true }).click()
      await host.page.getByRole("menuitemradio", { name: value, exact: true }).click()
    }
    await cell("C2").fill("=B2*2")
    await cell("B2").click()
    await choose("字体", "Arial")
    await choose("字号", "16")
    await bar.getByRole("button", { name: "加粗" }).click()
    await choose("段落对齐", "居中")
    await choose("数字格式", "两位小数")
    await bar.getByRole("button", { name: "填充色" }).click()
    await host.page.getByRole("menuitem", { name: "#fef08a", exact: true }).click()
    await bar.getByRole("button", { name: "所有边框" }).click()
    await expect(cell("B2")).toHaveCSS("text-align", "center")
    await expect(cell("B2")).toHaveValue("42.00")
    const shift = async (label: string) => {
      await bar.getByRole("button", { name: "行和列" }).click()
      await host.page.getByRole("menuitem", { name: label, exact: true }).click()
    }
    await shift("在所选行上方插入 1 行")
    await expect(cell("C3")).toHaveValue("=B3*2")
    await shift("在左侧插入 1 列")
    await expect(cell("D3")).toHaveValue("=C3*2")
    await shift("删除 1 列")
    await shift("删除 1 行")
    await expect(cell("C2")).toHaveValue("=B2*2")
    await expect(host.main.locator(".wb-workbook-save [role=status]")).toHaveText("已保存")
    await host.page.locator(".wb-navigation").getByRole("button", { name: "全部", exact: true }).click()
    await host.main.getByRole("button", { name, exact: true }).click()
    await expect(cell("B2")).toHaveValue("42.00")
    await cell("B2").click()
    await expect(bar.getByRole("button", { name: "加粗" })).toHaveAttribute("aria-pressed", "true")
    await expect(cell("B2")).toHaveCSS("font-family", "Arial")
    await expect(cell("B2").locator("..")).toHaveCSS("background-color", "rgb(254, 240, 138)")
    await host.page.emulateMedia({colorScheme:"dark"})
    await expect(host.page.locator("html")).toHaveAttribute("data-color-scheme","dark")
    await expect(cell("B2")).toHaveCSS("color","rgb(0, 0, 0)")
    await host.page.emulateMedia({colorScheme:"light"})
    await captureLibraryWindow(host.app, info.outputPath("Excel工具栏.png"))
    const download = info.outputPath("formatted.xlsx")
    await host.app.evaluate(({ BrowserWindow }, path) => BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_event,item) => item.setSavePath(path)), download)
    await host.main.getByRole("button", { name: "下载文件" }).click()
    await expect.poll(() => readFile(download).then((b) => b.length, () => 0)).toBeGreaterThan(0)
  } finally { await host.app.close() }
})

test("Space file-type pills compose with search and both views", async ({ request }, info) => {
  test.setTimeout(160_000)
  const host = await desktop(info, request)
  try {
    const space = await host.item("类型验收", { kind:"space" })
    const other = await host.item("另一空间", { kind:"space" })
    await host.item("周报页面", {kind:"page",content:"正文"},space.id)
    await host.upload("周报.md",Buffer.from("# 周报"),space.id)
    await host.upload("无关.md",Buffer.from("# 其他"),other.id)
    await host.upload("周报.html",Buffer.from("<p>周报</p>"),space.id)
    const samples = [["幻灯片","交付演示.pptx"],["电子表格","进度表.xlsx"],["图像","预览插图.png"],["Word","Turtle C 题目与答案.docx"],["PDF","阅读验收.pdf"]] as const
    for (const [, name] of samples) await host.upload(name,await readFile(new URL("./fixtures/library/" + name, import.meta.url)),space.id)
    await host.upload("附录.txt",Buffer.from("附录"),space.id)
    await host.enter()
    await host.page.locator(".wb-navigation").getByRole("button",{name:"类型验收",exact:true}).click()
    await host.main.getByRole("tab",{name:"内容",exact:true}).click()
    const group = host.main.getByRole("group",{name:"文件类型"})
    const filter = (name: string) => group.getByRole("button",{name,exact:true}).click()
    await expect(group.getByRole("button",{name:"站点",exact:true})).toHaveCount(0)
    await filter("Markdown 文件")
    await expect(host.main.getByRole("button",{name:/周报\.md/})).toBeVisible()
    await expect(host.main.getByRole("button",{name:/无关|周报页面|周报\.html/})).toHaveCount(0)
    await host.main.getByRole("button",{name:"列表视图"}).click()
    for (const [type,name] of samples) {
      await filter(type)
      await expect(host.main.getByRole("button", { name, exact:true })).toBeVisible()
      await expect(host.main.locator(".wb-space-rows [role=row]")).toHaveCount(2)
    }
    await filter("其他文件")
    await expect(host.main.getByRole("button",{name:"周报.html",exact:true})).toBeVisible()
    await expect(host.main.getByRole("button",{name:"附录.txt",exact:true})).toBeVisible()
    await expect(host.main.locator(".wb-space-rows [role=row]")).toHaveCount(3)
    await expect(host.main.getByRole("button",{name:/周报\.md/})).toHaveCount(0)
    await host.main.getByRole("searchbox").fill("不存在")
    await expect(host.main.getByRole("button",{name:"周报.html",exact:true})).toHaveCount(0)
    await host.main.getByRole("searchbox").fill("")
    await filter("页面")
    await expect(group.getByRole("button", { name:"页面", exact:true })).toHaveAttribute("aria-pressed", "true")
    await expect(group.locator('[aria-pressed="true"]')).toHaveCount(1)
    const pill = group.getByRole("button", { name:"页面", exact:true })
    const paint = () => pill.evaluate((button) => ({ radius: getComputedStyle(button).borderRadius,
      height: button.clientHeight, background: getComputedStyle(button).backgroundColor }))
    await expect.poll(async () => (await paint()).background).toMatch(/^rgb\((239, 239, 239|53, 53, 53)\)$/)
    const shape = await paint()
    expect(parseFloat(shape.radius), JSON.stringify(shape)).toBeGreaterThanOrEqual(shape.height / 2)
    await captureLibraryWindow(host.app, info.outputPath("空间类型筛选.png"))
    await filter("全部")
    await expect(host.main.getByRole("button",{name:/周报/})).toHaveCount(3)
    await filter("电子表格")
    await host.page.locator(".wb-navigation").getByRole("button",{name:"另一空间",exact:true}).click()
    await host.main.getByRole("tab",{name:"内容",exact:true}).click()
    await expect(group.getByRole("button",{name:"全部",exact:true})).toHaveAttribute("aria-pressed","true")
    await expect(host.main.getByRole("button",{name:"无关.md",exact:true})).toBeVisible()
    await host.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(860, 760))
    await group.getByRole("button",{name:"其他文件",exact:true}).focus()
    await group.getByRole("button",{name:"其他文件",exact:true}).press("Enter")
    await expect(group.getByRole("button",{name:"其他文件",exact:true})).toHaveAttribute("aria-pressed","true")
    expect(await group.evaluate((row) => new Set(Array.from(row.children, (button) => button.getBoundingClientRect().top)).size === 1
      && row.getBoundingClientRect().right <= innerWidth && row.lastElementChild!.getBoundingClientRect().right <= row.getBoundingClientRect().right + 1)).toBe(true)
    await host.page.locator(".wb-navigation").getByRole("button",{name:"类型验收",exact:true}).click()
    await host.main.getByRole("tab",{name:"内容",exact:true}).click()
    await filter("其他文件")
    await host.main.getByRole("button",{name:"周报.html",exact:true}).click()
    await expect(host.main.frameLocator(".web-html-preview > iframe").frameLocator("iframe").getByText("周报",{exact:true})).toBeVisible()
  } finally { await host.app.close() }
})

test("Library search and creation menu retain visible keyboard focus and theme at desktop and narrow widths", async ({ request }, info) => {
  test.setTimeout(120_000)
  const host = await desktop(info, request)
  try {
    await host.enter()
    const search = host.main.getByRole("searchbox")
    const trigger = host.main.getByRole("button", { name:"创建", exact:true })
    for (const mode of ["light", "dark"] as const) {
      await host.page.emulateMedia({colorScheme:mode})
      await expect(host.page.locator("html")).toHaveAttribute("data-color-scheme", mode)
      await host.app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setContentSize(width,800), mode === "light" ? 1440 : 768)
      await trigger.focus()
      await host.page.keyboard.press("Shift+Tab")
      await expect(search).toBeFocused()
      await expect(search).toHaveCSS("outline-style","none")
      await expect(search).toHaveCSS("box-shadow","none")
      await expect(search.locator("..")).toHaveCSS("border-top-color", mode === "light" ? "rgb(136, 136, 136)" : "rgb(170, 170, 170)")
      await host.page.keyboard.press("Tab")
      await expect(trigger).toBeFocused()
      await host.page.keyboard.press("Enter")
      const menu = host.page.getByRole("menu")
      await expect(menu).toBeVisible()
      await expect(menu).toHaveCSS("background-color",mode === "light" ? "rgb(255, 255, 255)" : "rgb(32, 32, 32)")
      await expect(menu.getByRole("menuitem",{name:"站点",exact:true})).toHaveCount(0)
      const bounds = await menu.boundingBox()
      const viewport = await host.page.evaluate(() => ({width:innerWidth,height:innerHeight}))
      expect(bounds!.x).toBeGreaterThanOrEqual(0)
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width + 1)
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(viewport.height + 1)
      await captureLibraryWindow(host.app,info.outputPath("创建菜单-" + mode + ".png"))
      await host.page.keyboard.press("Escape")
      await expect(trigger).toBeFocused()
    }
  } finally { await host.app.close() }
})
