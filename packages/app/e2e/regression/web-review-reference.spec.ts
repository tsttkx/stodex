import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { dragColumn } from "../utils/resize"
import { installSseTransport } from "../utils/sse-transport"
import {
  session,
  sessionID,
  userMessage,
  assistantMessage,
  textPart,
  directory,
} from "../performance/timeline-stability/fixture"

const changes = ["src/review.ts", "src/second.ts"].map((file) => ({
  file,
  additions: 1,
  deletions: 1,
  status: "modified" as const,
  patch: `--- a/${file}\n+++ b/${file}\n@@ -1,4 +1,4 @@\n export const first = 1\n-export const value = 'before'\n+export const value = 'after'\n export const last = 3\n export const long = '${"long line content ".repeat(30)}'\n`,
}))

async function setup(page: Page, files = changes) {
  await mockStodexServer(page.context(), {
    directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [session({ title: "变更工具栏验收" })],
    pageMessages: () => ({
      items: [
        userMessage(undefined, { summary: { diffs: files } }),
        assistantMessage([textPart("prt_review", "已更新两个文件。")]),
      ],
    }),
  })
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await page.locator(".web-edit-summary-main").click()
  await expect(page.locator('.web-review-file[data-file="src/review.ts"] diffs-container')).toContainText(
    "export const first",
  )
}

test.use({ viewport: { width: 1440, height: 1000 } })

test("changes toolbar stays on one line through panel resizing and preserves overflow actions", async ({ page }, info) => {
  await setup(page, changes.map(file => ({ ...file, additions: 123456789, deletions: 987654321 })))
  const panel = page.locator(".web-review-panel")
  const toolbar = panel.locator(".web-review-toolbar")
  const actions = toolbar.locator(".web-review-actions")
  const handle = page.getByRole("separator", { name: "审查和文件", exact: true })
  const width = async () => (await panel.boundingBox())!.width
  for (const target of [510, 440, 436, 415, 365, 325, 500]) {
    await dragColumn(page, handle, await width() - target)
    await expect.poll(async () => Math.abs(await width() - target), { message: `Drag the workbench to ${target}px` }).toBeLessThanOrEqual(2)
    await expect.poll(() => toolbar.evaluate(el => {
      const rect = el.getBoundingClientRect()
      const scope = el.querySelector(".web-review-mode")!.getBoundingClientRect()
      const tools = el.querySelector(".web-review-actions")!.getBoundingClientRect()
      return Math.abs(scope.top + scope.height / 2 - tools.top - tools.height / 2) < 1 &&
        scope.right <= tools.left && tools.right <= rect.right && el.scrollWidth <= el.clientWidth &&
        [...el.querySelectorAll("button")].every(button => button.getBoundingClientRect().height <= 34)
    })).toBe(true)
    if (target !== 415) continue
    await toolbar.screenshot({ path: info.outputPath("changes-415.png") })
    await actions.getByRole("button", { name: "更多选项" }).click()
    await page.getByRole("menuitemcheckbox", { name: "自动换行" }).click()
    await page.keyboard.press("Escape")
    await actions.getByRole("button", { name: "更多选项" }).click()
    await expect(page.getByRole("menuitemcheckbox", { name: "自动换行" })).toBeChecked()
    await page.getByRole("menuitem", { name: /改用统一差异视图/ }).click()
    await expect(page.locator('[data-component="dropdown-menu-content"]')).toHaveCount(0)
  }
  await expect(actions.getByRole("button", { name: "自动换行" })).toHaveAttribute("aria-pressed", "true")
  await expect(actions.locator("[data-diff-layout]")).toHaveAttribute("data-diff-layout", "unified")
})

test("review opening production benchmark", async ({ page }) => {
  const start = Date.now()
  await setup(page)
  console.log(JSON.stringify({ reviewReadyMs: Date.now() - start }))
  await expect(page.locator(".web-review-actions")).toBeVisible()
})

test("composer change pill opens the current turn without losing the draft", async ({ page }) => {
  await setup(page)
  await page.getByRole("button", { name: "收起工作台", exact: true }).click()
  const input = page.locator('[data-component="session-composer"] [data-component="prompt-input"]')
  await input.fill("保留这段未发送的内容")
  const pill = page.locator(".web-composer-changes")
  await expect(pill).toContainText("2")
  await expect(pill.locator('[data-component="diff-changes"]')).toHaveText("+2-2")
  await pill.press("Enter")
  await expect(page.locator('.web-review-file[data-file="src/review.ts"] diffs-container')).toContainText("export const first")
  await expect(page.getByRole("button", { name: "变更范围", exact: true })).toContainText("上一轮")
  await expect(input).toHaveText("保留这段未发送的内容")
  await page.getByRole("button", { name: "收起工作台", exact: true }).click()
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 })
    await expect(pill).toBeVisible()
    const bounds = await pill.boundingBox()
    expect(bounds!.x).toBeGreaterThanOrEqual(0)
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width)
    await expect(input).toHaveText("保留这段未发送的内容")
    await page.screenshot({ path: `.tmp/composer-${width}.png` })
  }
})

test("composer keeps its bounds when the send control becomes a blue stop button", async ({ page }) => {
  const stream = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  await setup(page)
  await page.getByRole("button", { name: "收起工作台", exact: true }).click()
  await stream.waitForConnection()
  const composer = page.locator('[data-component="session-composer"]')
  const submit = composer.locator('[data-action="prompt-submit"]')
  await expect(submit).toBeDisabled()
  const before = await composer.boundingBox()
  await stream.send({
    directory,
    payload: { type: "session.status", properties: { sessionID, status: { type: "busy" } } },
  })
  await expect(submit).toHaveAttribute("data-stopping", "true")
  await expect(submit).toBeEnabled()
  await expect(submit).toHaveCSS("background-color", "rgb(58, 131, 247)")
  await expect.poll(async () => (await composer.boundingBox())!.height).toBeCloseTo(before!.height, 0)
  await page.screenshot({ path: ".tmp/composer-running.png" })
  await stream.send({
    directory,
    payload: { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
  })
  await expect(submit).toBeDisabled()
  await expect.poll(async () => (await composer.boundingBox())!.height).toBeCloseTo(before!.height, 0)
})

test("file tree divider resizes both panes and keeps its width when reopened", async ({ page }) => {
  await setup(page)
  const review = page.locator('[data-component="web-review-panel"]')
  const toggle = review.getByRole("button", { name: "显示文件", exact: true })
  await toggle.click()
  const tree = review.locator(".web-review-tree")
  const handle = tree.getByRole("separator")
  const width = async () => (await tree.boundingBox())!.width
  const start = await width()
  await dragColumn(page, handle, -40)
  await expect.poll(width).toBeCloseTo(start + 40, 0)
  await dragColumn(page, handle, 30)
  await expect.poll(width).toBeCloseTo(start + 10, 0)
  const saved = await width()
  await toggle.click()
  await expect(tree).toHaveCount(0)
  await toggle.click()
  await expect.poll(width).toBeCloseTo(saved, 0)
  await handle.focus()
  await handle.press("ArrowLeft")
  await expect.poll(width).toBeCloseTo(saved + 16, 0)
  await handle.press("Home")
  await expect.poll(width).toBeCloseTo(Number(await handle.getAttribute("aria-valuemin")), 0)
  await dragColumn(page, handle, -1500)
  await expect.poll(width).toBeCloseTo(Number(await handle.getAttribute("aria-valuemax")), 0)
  await page.setViewportSize({ width: 1000, height: 800 })
  await expect.poll(async () => await width() <= Number(await handle.getAttribute("aria-valuemax")) + 1).toBe(true)
  const body = review.locator(".web-review-body")
  await expect.poll(() => body.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await expect(review.locator('.web-review-file[data-file="src/review.ts"] diffs-container')).toContainText("export const first")
  await expect(review.locator('[data-component="line-comment-v2"][data-variant="editor"]')).toHaveCount(0)
  await page.screenshot({ path: ".tmp/review-tree-resize.png" })
})

test("a narrow file tree keeps filenames readable and restores counts when widened", async ({ page }) => {
  const nested = "C:/Users/PC/Downloads/已审核-模拟卷代码.md"
  await setup(page, [...changes, { ...changes[0], file: nested }])
  const review = page.locator('[data-component="web-review-panel"]')
  await review.getByRole("button", { name: "显示文件", exact: true }).click()
  const tree = review.locator(".web-review-tree")
  const handle = tree.getByRole("separator")
  await handle.focus()
  await handle.press("Home")
  const row = tree.locator('[data-slot="file-tree-v2-row"][data-path="src/review.ts"]')
  const filename = row.locator(".truncate")
  await expect.poll(async () => (await filename.boundingBox())!.width).toBeGreaterThan(45)
  await expect(row.locator('[data-component="diff-changes"]')).toBeHidden()
  await expect(row.locator(".web-review-tree-status")).toBeVisible()
  const nestedRow = tree.locator(`[data-slot="file-tree-v2-row"][data-path="${nested}"]`)
  await expect.poll(async () => (await nestedRow.locator(".truncate").boundingBox())!.width).toBeGreaterThan(40)
  await row.click()
  await expect(review.locator('.web-review-file[data-file="src/review.ts"] diffs-container')).toBeVisible()
  await handle.focus()
  await handle.press("End")
  await expect(row.locator('[data-component="diff-changes"]')).toBeVisible()
  await expect.poll(async () => (await filename.boundingBox())!.width).toBeGreaterThan(45)
})

test("only the gutter plus opens a draft; selection, clicks and scrolling do not", async ({ page }) => {
  await setup(page)
  const review = page.locator('[data-component="web-review-panel"]')
  const diff = review.locator('.web-review-file[data-file="src/review.ts"] diffs-container')
  const line = diff.getByText("export const value = 'after'", { exact: true })
  const editor = review.locator('[data-component="line-comment-v2"][data-variant="editor"]')
  await line.hover()
  await expect(editor).toHaveCount(0)
  await line.click({ position: { x: 110, y: 8 } })
  await expect(editor).toHaveCount(0)
  await diff
    .locator('[data-column-number="2"]')
    .last()
    .click({ position: { x: 5, y: 8 } })
  await expect(editor).toHaveCount(0)
  const start = (await line.boundingBox())!
  const end = (await diff.getByText("export const last = 3", { exact: true }).boundingBox())!
  await page.mouse.move(start.x + 70, start.y + 8)
  await page.mouse.down()
  await page.mouse.move(end.x + 230, end.y + 8, { steps: 8 })
  await page.mouse.up()
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toContain("export const last")
  await expect(editor).toHaveCount(0)
  await page.mouse.wheel(0, 120)
  await page.mouse.wheel(0, -120)
  await expect(editor).toHaveCount(0)
  await line.click({ position: { x: 110, y: 8 } })
  await diff.locator('[data-column-number="2"]').last().hover()
  const plus = diff.getByRole("button", { name: "评论", exact: true })
  await expect(plus).toBeVisible()
  await expect(plus).toHaveCSS("background-color", "rgb(32, 33, 35)")
  await page.screenshot({ path: ".tmp/review-plus-reference.png" })
  await plus.click()
  await expect(editor).toHaveCount(1)
  await expect(diff.locator("[data-line][data-selected-line]")).not.toHaveCount(0)
  await editor.getByRole("textbox").fill("检查这一行")
  await editor.getByRole("button", { name: "取消", exact: true }).click()
  await expect(editor).toHaveCount(0)
  await page.mouse.move(0, 0)
  await expect(diff.locator("[data-selected-line]")).toHaveCount(0)
  await expect(plus).toBeHidden()
  await diff.screenshot({ path: ".tmp/comment-cancel-cleared.png" })
  await line.click({ position: { x: 110, y: 8 } })
  await expect(editor).toHaveCount(0)
  await diff.locator('[data-column-number="2"]').last().hover()
  await plus.focus()
  await plus.press("Enter")
  await editor.getByRole("textbox").fill("只在明确点击后添加评论")
  await editor.getByRole("button", { name: "评论", exact: true }).click()
  await expect(editor).toHaveCount(0)
  await expect(review.getByText("只在明确点击后添加评论", { exact: true })).toBeVisible()
})

test("reference toolbar has working wrap, expansion, layout modes, tooltips and file tree", async ({ page }) => {
  await setup(page)
  const review = page.locator('[data-component="web-review-panel"]')
  const toolbar = review.locator(".web-review-actions")
  await expect(toolbar.locator("button")).toHaveCount(7)
  expect(
    await toolbar
      .locator("[data-review-icon]")
      .evaluateAll((icons) => icons.map((icon) => icon.getAttribute("data-review-icon"))),
  ).toEqual(["more", "search", "refresh", "wrap", "expand", "diff", "folder"])
  await expect(toolbar).toHaveCSS("height", "34px")
  await expect(toolbar).toHaveCSS("width", "225px")
  const fileHeading = review.locator(".web-review-file-heading").first()
  await expect(fileHeading.locator(".web-review-file-badge")).toHaveCSS("width", "14px")
  await expect(fileHeading.locator(".web-review-file-badge")).toHaveCSS("flex-grow", "0")
  await expect(fileHeading.locator('a[href^="vscode:"]')).toHaveCount(0)
  await fileHeading.locator(".web-review-file-menu").click()
  await expect(page.getByRole("menuitem", { name: "在编辑器中打开", exact: true })).toHaveAttribute("href", /^vscode:/)
  await page.keyboard.press("Escape")
  await toolbar.screenshot({ path: ".tmp/review-toolbar-reference.png" })
  const jump = toolbar.getByRole("button", { name: "跳转到文件", exact: true })
  await jump.hover()
  const tooltip = page.getByRole("tooltip")
  await expect(tooltip).toHaveText("跳转到文件")
  await expect(tooltip).toHaveCSS("background-color", "rgb(32, 33, 35)")
  await expect(tooltip).toHaveCSS("border-radius", "12px")
  await page.screenshot({ path: ".tmp/review-toolbar-tooltip.png" })
  await jump.click()
  const search = review.locator(".web-review-search")
  await expect(search).toBeFocused()
  await search.fill("second")
  await search.press("Enter")
  await expect(search).toHaveCount(0)
  await expect(review.locator('.web-review-file[data-file="src/second.ts"] .web-review-detail')).toBeVisible()
  await toolbar.getByRole("button", { name: "展开全部差异", exact: true }).click()
  await toolbar.getByRole("button", { name: "折叠全部差异", exact: true }).click()
  await expect(review.locator(".web-review-detail")).toHaveCount(0)
  await toolbar.getByRole("button", { name: "展开全部差异", exact: true }).click()
  await expect(review.locator(".web-review-detail")).toHaveCount(2)
  const wrap = toolbar.getByRole("button", { name: "自动换行", exact: true })
  const long = review
    .locator('.web-review-file[data-file="src/review.ts"] [data-line]')
    .filter({ hasText: "export const long" })
  const single = (await long.boundingBox())!.height
  await wrap.click()
  await expect(wrap).toHaveAttribute("aria-pressed", "true")
  await expect.poll(async () => (await long.boundingBox())!.height).toBeGreaterThan(single * 2)
  await wrap.click()
  await expect.poll(async () => (await long.boundingBox())!.height).toBe(single)
  const layout = toolbar.locator("button[data-diff-layout]")
  await expect(layout).toHaveAttribute("data-diff-layout", "auto")
  await layout.click()
  await expect(layout).toHaveAttribute("aria-label", "切换到拆分差异视图")
  await layout.click()
  await expect(layout).toHaveAttribute("aria-label", "将差异视图切换为自动布局")
  await expect(review.locator('diffs-container [data-diff-type="split"]').first()).toBeVisible()
  await layout.click()
  await expect(layout).toHaveAttribute("data-diff-layout", "auto")
  await expect(review.locator('diffs-container [data-diff-type="single"]').first()).toBeVisible()
  await toolbar.getByRole("button", { name: "显示文件", exact: true }).click()
  const tree = review.locator(".web-review-tree")
  await expect(tree.getByRole("button", { name: "已更改的文件", exact: true })).toHaveAttribute("aria-expanded", "true")
  await tree.getByRole("searchbox").fill("review")
  const entry = tree.getByRole("button", { name: /review.ts/ })
  await entry.click()
  await expect(entry).toHaveAttribute("data-selected", "")
  await expect(entry).toHaveCSS("outline-color", "rgb(22, 139, 255)")
  await expect(entry.locator(".web-review-file-badge")).toHaveCSS("background-color", "rgb(213, 235, 247)")
  await expect(entry.locator(".web-review-file-badge")).toHaveCSS("width", "14px")
  await tree.getByRole("searchbox").fill("")
  await expect(tree.locator(".web-review-tree-status")).toHaveCount(2)
  await page.mouse.move(0, 0)
  await page.screenshot({ path: ".tmp/review-tree-reference.png" })
  await tree.getByRole("button", { name: "已更改的文件", exact: true }).click()
  await expect(tree.locator('[data-component="file-tree-v2"]')).toHaveCount(0)
  await tree.getByRole("button", { name: "已更改的文件", exact: true }).click()
  await expect(tree.locator('[data-component="file-tree-v2"]')).toBeVisible()
  await tree.getByRole("button", { name: "筛选变更", exact: true }).click()
  await page.getByRole("menuitem", { name: "新增文件", exact: true }).click()
  await expect(tree.locator(".web-review-tree-status")).toHaveCount(0)
  await expect(review.locator(".web-review-file")).toHaveCount(0)
  await tree.getByRole("button", { name: "筛选变更", exact: true }).click()
  await page.getByRole("menuitem", { name: "全部变更", exact: true }).click()
  await expect(tree.locator(".web-review-tree-status")).toHaveCount(2)
})

test("automatic layout follows the actual diff width and all controls fit a narrow panel", async ({ page }) => {
  await page.setViewportSize({ width: 2400, height: 1000 })
  await setup(page)
  const review = page.locator('[data-component="web-review-panel"]')
  const divider = page.getByRole("separator", { name: "审查和文件", exact: true })
  await divider.press("Home")
  await expect(review.locator('diffs-container [data-diff-type="split"]').first()).toBeVisible()
  await page.setViewportSize({ width: 1440, height: 1000 })
  await expect(review.locator('diffs-container [data-diff-type="single"]').first()).toBeVisible()
  await review.getByRole("button", { name: "显示文件", exact: true }).click()
  await page.mouse.move(0, 0)
  await review.screenshot({ path: ".tmp/review-panel-reference.png" })
  await dragColumn(page, divider, 500)
  const toolbar = review.locator(".web-review-actions")
  const bounds = (await toolbar.boundingBox())!
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(1440)
  await expect(toolbar.getByRole("button", { name: "显示文件", exact: true })).toBeInViewport()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.emulateMedia({ reducedMotion: "reduce" })
  await review.getByRole("button", { name: "自动换行", exact: true }).hover()
  await expect(page.getByRole("tooltip")).toHaveText("自动换行")
  await review.getByRole("button", { name: "自动换行", exact: true }).focus()
  await page.keyboard.press("Space")
  await expect(review.getByRole("button", { name: "自动换行", exact: true })).toHaveAttribute("aria-pressed", "true")
})

test("split diffs require the plus on each side and cancel does not reopen a draft", async ({ page }) => {
  await setup(page)
  const review = page.locator('[data-component="web-review-panel"]')
  const layout = review.locator("button[data-diff-layout]")
  await layout.click()
  await layout.click()
  const diff = review.locator('.web-review-file[data-file="src/review.ts"] diffs-container')
  const editor = review.locator('[data-component="line-comment-v2"][data-variant="editor"]')
  for (const side of ["deletions", "additions"]) {
    const number = diff.locator(`[data-${side}] [data-column-number="2"]`)
    await number.click({ position: { x: 5, y: 8 } })
    await expect(editor).toHaveCount(0)
    await number.hover()
    await diff.getByRole("button", { name: "评论", exact: true }).click()
    await expect(editor).toContainText("2")
    await editor.getByRole("textbox").press("Escape")
    await expect(editor).toHaveCount(0)
    await page.mouse.move(0, 0)
    await expect(diff.locator("[data-selected-line]")).toHaveCount(0)
    await expect(diff.getByRole("button", { name: "评论", exact: true })).toBeHidden()
    await number.hover()
    await expect(editor).toHaveCount(0)
  }
})
