import { readFile } from "node:fs/promises"
import { previewPdf } from "../utils/preview-pdf"
import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { session, sessionID, userMessage, assistantMessage, textPart } from "../performance/timeline-stability/fixture"

async function setup(page: Page, attached = false, pages = 2, thinking = false, prose = "", count = 1) {
  const current = session({ title: "File preview acceptance" })
  await mockStodexServer(page, {
    sessions: [current],
    directory: current.directory,
    project: fixture.project,
    provider: thinking
      ? {
          ...fixture.provider,
          all: fixture.provider.all.map((provider) => ({
            ...provider,
            models: {
              "claude-opus-4-6": {
                ...provider.models["claude-opus-4-6"],
                name: "A deliberately long model display name for responsive layout",
                cost: { input: 1, output: 1 },
                variants: { medium: {}, high: {} },
              },
            },
          })),
        }
      : fixture.provider,
    pageMessages: () => ({
      items: [
        attached
          ? userMessage([
              { id: "prt_attachment_prompt", type: "text", text: "查看附件" },
              {
                id: "prt_attachment_pdf",
                type: "file",
                mime: "application/pdf",
                filename: "附件.pdf",
                url: `data:application/pdf;base64,${previewPdf()}`,
              },
            ])
          : userMessage(),
        assistantMessage([
          textPart(
            "prt_preview",
            prose ||
              "[项目说明.txt](./docs/notes.txt)\n\n[项目说明.pdf](./docs/report.pdf)\n\n[不存在.txt](./docs/missing.txt)\n\n[网页链接](https://example.com/report.pdf)\n\n`docs/notes.txt`",
          ),
        ]),
      ],
    }),
    fileList: (parent) =>
      (parent === "." ? ["docs"] : ["docs/notes.txt", "docs/report.pdf"]).map((path) => ({
        name: path.split("/").at(-1),
        path,
        absolute: `${current.directory}/${path}`,
        type: path === "docs" ? "directory" : "file",
        ignored: false,
      })),
    fileContent: (path) =>
      path.endsWith(".pdf")
        ? { type: "binary", content: previewPdf(pages), encoding: "base64", mimeType: "application/pdf" }
        : { type: "text", content: "原始文本\r\n\r\n第二段\n" },
  })
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(page.locator('[data-component="web-file-card"]')).toHaveCount(prose ? count : attached ? 4 : 3)
}

test("web links and the preview Open action both retain system-browser dispatch and browser popup behavior", async ({ page }) => {
  await setup(page)
  await page.context().route("https://example.com/report.pdf", (route) => route.fulfill({ contentType: "text/html", body: "External destination" }))
  const link = page.locator('a.web-page-link[href="https://example.com/report.pdf"]')
  await expect(link).toHaveClass(/external-link/)
  const first = page.waitForEvent("popup")
  await link.click()
  const browser = await first
  await expect(browser).toHaveURL("https://example.com/report.pdf")
  await browser.close()
  await link.hover()
  const open = page.locator('.web-link-preview a[href="https://example.com/report.pdf"]')
  await expect(open).toBeVisible()
  await expect(open).toHaveClass(/external-link/)
  const second = page.waitForEvent("popup")
  await open.click()
  const previewBrowser = await second
  await expect(previewBrowser).toHaveURL("https://example.com/report.pdf")
  await previewBrowser.close()
})

for (const width of [1440, 390])
  test(`standalone file lists align with the reply without bullets at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 })
    await setup(
      page,
      false,
      2,
      false,
      [
        "文件已准备好。",
        "- [二级试卷](./docs/level2.docx)\n- [三级试卷](./docs/level3.docx)",
        "备份文件：",
        "- [二级备份](./docs/backup2.docx)\n\n- [三级备份](./docs/backup3.docx)",
        "普通列表：",
        "- 保留普通项目符号\n- 详见 [文本说明](./docs/notes.txt)，保留说明文字。",
        "有序步骤：",
        "1. [编号文件](./docs/notes.txt)\n2. 检查文件内容",
      ].join("\n\n"),
      5,
    )
    const markdown = page.locator('[data-component="markdown"]').filter({ hasText: "文件已准备好。" })
    const lists = markdown.locator("ul")
    await expect(lists.nth(0)).toHaveCSS("list-style-type", "none")
    await expect(lists.nth(1)).toHaveCSS("list-style-type", "none")
    const left = (await markdown.getByText("文件已准备好。", { exact: true }).boundingBox())!.x
    for (const card of await lists.locator('[data-component="web-file-card"]').all()) {
      const bounds = (await card.boundingBox())!
      expect(Math.abs(bounds.x - left)).toBeLessThan(1)
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width)
    }
    await expect(lists.nth(2)).toHaveCSS("list-style-type", "disc")
    await expect(lists.nth(2).locator('[data-component="web-file-link"]')).toHaveCount(1)
    await expect(markdown.locator("ol")).toHaveCSS("list-style-type", "decimal")
    await expect(markdown.locator("ol")).not.toHaveAttribute("data-markdown-file-list")
    await lists.first().getByRole("button", { name: "二级试卷 DOCX 文件", exact: true }).press("Enter")
    await expect(page.locator('[data-component="web-file-preview"]')).toBeVisible()
    await page.screenshot({ path: info.outputPath(`file-lists-${width}.png`) })
  })

for (const width of [1440, 390])
  test(`mixed delivery list keeps cards and inline links without bullets at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 980 })
    await setup(page, false, 2, false, [
      "交付入口：",
      "- [完整交付索引](./docs/notes.txt)\n- [九页技术报告 PDF](./docs/report.pdf)\n- [实际架构与工作流](./docs/architecture.md)\n- [简历表述](./docs/resume.md) · [面试问答](./docs/interview.md)\n- [公开框架源码候选 ZIP](./src.zip)\n- [最终验收记录](./docs/acceptance.md)",
      "普通列表：",
      "- [单独一份文件](./docs/notes.txt)\n- 附带说明的 [链接](./docs/notes.txt)",
    ].join("\n\n"), 6)
    const lists = page.locator('[data-component="markdown"] ul')
    const delivery = lists.filter({ hasText: "九页技术报告 PDF" })
    await expect(delivery.locator(':scope > li')).toHaveCount(6)
    await expect(delivery.locator('[data-component="web-file-card"]')).toHaveCount(5)
    await expect(delivery.getByRole("button", { name: "打开方式" })).toHaveCount(5)
    const pair = delivery.locator("li").nth(3)
    await expect(pair.locator('[data-component="web-file-link"]')).toHaveCount(2)
    await expect(pair).toHaveText("简历表述 · 面试问答")
    for (const row of await delivery.locator(':scope > li').all()) await expect(row).toHaveCSS("list-style-type", "none")
    const prose = lists.filter({ hasText: "附带说明" })
    for (const row of await prose.locator(':scope > li').all()) await expect(row).toHaveCSS("list-style-type", "disc")
    await delivery.getByRole("button", { name: "打开方式" }).first().click()
    await expect(page.getByRole("menuitem").first()).toBeVisible()
  })

test("file cards match the reference, open text once, download original bytes and report missing files", async ({
  page,
}) => {
  await setup(page)
  const cards = page.locator('[data-component="web-file-card"]')
  await expect(page.getByRole("link", { name: "网页链接" })).toHaveAttribute("href", "https://example.com/report.pdf")
  const card = cards.filter({ hasText: "项目说明.txt" })
  const style = await card.evaluate((node) => ({
    height: node.getBoundingClientRect().height,
    radius: getComputedStyle(node).borderRadius,
    border: getComputedStyle(node).borderTopWidth,
  }))
  // Native display scaling can round a one-pixel border down to a physical pixel.
  expect(Math.abs(style.height - 66)).toBeLessThanOrEqual(1)
  expect(style.radius).toBe("12px")
  expect(parseFloat(style.border)).toBeGreaterThan(0)
  expect(parseFloat(style.border)).toBeLessThanOrEqual(1)
  await card.getByRole("button", { name: "项目说明.txt 文本文档" }).click()
  await expect(page.locator('[data-component="web-file-preview"] pre')).toHaveText("原始文本\n\n第二段\n")
  await expect(page.locator('[data-slot="session-review-v2-sidebar-tree"]')).toHaveCount(0)
  await expect(page.getByRole("button", { name: "切换文件树", exact: true })).toHaveCount(0)
  await card.getByRole("button", { name: "项目说明.txt 文本文档" }).click()
  await expect(page.locator('[data-component="web-file-preview"]')).toHaveCount(1)
  await page.reload()
  await expect(page.locator('[data-component="web-file-preview"] pre')).toContainText("原始文本")
  await expect(page.locator('[data-slot="session-review-v2-sidebar-tree"]')).toHaveCount(0)
  await card.getByRole("button", { name: "打开方式" }).click()
  const popup = page.waitForEvent("popup")
  await page.getByRole("menuitem", { name: "在新标签页中打开" }).click()
  const opened = await popup
  await expect(opened.locator("pre")).toContainText("原始文本")
  await opened.close()
  await card.getByRole("button", { name: "打开方式" }).click()
  const download = page.waitForEvent("download")
  await page.getByRole("menuitem", { name: "下载文件" }).click()
  const result = await download
  expect(await readFile((await result.path())!, "utf8")).toBe("原始文本\r\n\r\n第二段\n")
  await cards.filter({ hasText: "不存在.txt" }).getByRole("button").first().click()
  await expect(page.locator('[data-component="web-file-preview"]').getByRole("alert")).toContainText("无法打开此文件")
  await page.getByRole("button", { name: "重试", exact: true }).click()
  await expect(page.locator('[data-component="web-file-preview"]').getByRole("alert")).toContainText("无法打开此文件")
})

test("PDF scrolls continuously through real pages and preserves zoom and reading position", async ({ page }) => {
  await setup(page)
  const card = page.locator('[data-component="web-file-card"]').filter({ hasText: "项目说明.pdf" })
  await card.getByRole("button").first().click()
  const pdf = page.locator('[data-component="web-pdf-preview"]')
  const color = (page: number) =>
    pdf.locator(`[data-pdf-page="${page}"] canvas`).evaluate((node) => {
      if (!(node instanceof HTMLCanvasElement)) return []
      return Array.from(node.getContext("2d")!.getImageData(node.width / 2, node.height / 2, 1, 1).data)
    })
  await expect(pdf.locator("[data-pdf-page]")).toHaveCount(2)
  await expect.poll(() => color(1)).toEqual([0, 0, 255, 255])
  await pdf.locator(".web-pdf-pages").hover()
  await page.mouse.wheel(0, 1000)
  await expect(pdf.locator(".web-pdf-page-count")).toHaveText("2 / 2")
  await expect.poll(() => color(2)).toEqual([255, 0, 0, 255])
  await pdf.getByRole("button", { name: "放大", exact: true }).click()
  await expect(pdf.getByRole("button", { name: "125%" })).toBeVisible()
  await page
    .locator('[data-component="web-file-card"]')
    .filter({ hasText: "项目说明.txt" })
    .getByRole("button")
    .first()
    .click()
  await expect(page.locator('[data-component="web-file-preview"] pre')).toContainText("原始文本")
  await card.getByRole("button").first().click()
  await expect(pdf).toContainText("2 / 2")
  await expect(pdf.getByRole("button", { name: "125%" })).toBeVisible()
  await pdf.getByRole("button", { name: "上一页" }).click()
  await expect(pdf.locator(".web-pdf-page-count")).toHaveText("1 / 2")
  await expect.poll(() => color(1)).toEqual([0, 0, 255, 255])
  await pdf.locator(".web-pdf-pages").press("Control+End")
  await expect(pdf.locator(".web-pdf-page-count")).toHaveText("2 / 2")
  await card.getByRole("button").first().click()
  await expect(page.locator('[data-component="web-pdf-preview"]')).toHaveCount(1)
})

test("PDF attachments use the same card and render without a workspace file read", async ({ page }) => {
  await setup(page, true)
  await page.getByRole("button", { name: "附件.pdf PDF 文档", exact: true }).click()
  const pdf = page.locator('[data-component="web-pdf-preview"]')
  await expect(pdf).toContainText("1 / 2")
  await expect(pdf.getByRole("alert")).toHaveCount(0)
  await page.reload()
  await expect(page.locator('[data-component="web-pdf-preview"]')).toContainText("1 / 2")
})

test("long PDF only renders nearby pages and can scroll to the last page", async ({ page }) => {
  await setup(page, false, 30)
  await page.getByRole("button", { name: "项目说明.pdf PDF 文档", exact: true }).click()
  const pdf = page.locator('[data-component="web-pdf-preview"]')
  await expect(pdf.locator("[data-pdf-page]")).toHaveCount(30)
  await expect.poll(() => pdf.locator("canvas").count()).toBeGreaterThan(0)
  expect(await pdf.locator("canvas").count()).toBeLessThan(15)
  await pdf.locator(".web-pdf-pages").press("Control+End")
  await expect(pdf.locator(".web-pdf-page-count")).toHaveText("30 / 30")
  await expect(pdf.locator('[data-pdf-page="30"] canvas')).toBeVisible()
  await expect(pdf.locator('[data-pdf-page="1"] canvas')).toHaveCount(0)
  expect(await pdf.locator("canvas").count()).toBeLessThan(15)
})

test("compact file card keeps its open menu inside the card and supports keyboard opening", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setup(page)
  const card = page.locator('[data-component="web-file-card"]').first()
  const box = await card.boundingBox()
  const menu = await card.getByRole("button", { name: "打开方式" }).boundingBox()
  expect(menu!.x + menu!.width).toBeLessThanOrEqual(box!.x + box!.width)
  await card.getByRole("button").first().press("Enter")
  await expect(page.locator('[data-component="web-file-preview"] pre')).toBeVisible()
})

test("composer controls stay separate and operable with a file sidebar and at mobile widths", async ({ page }) => {
  await page.setViewportSize({ width: 931, height: 803 })
  await setup(page, false, 2, true)
  const navigation = page.getByRole("button", { name: "切换菜单", exact: true })
  if ((await navigation.getAttribute("aria-expanded")) === "true") await navigation.click()
  await page.getByRole("button", { name: "项目说明.pdf PDF 文档", exact: true }).click()
  const divider = await page.getByRole("separator", { name: "审查和文件", exact: true }).boundingBox()
  await page.mouse.move(divider!.x + divider!.width / 2, divider!.y + divider!.height / 2)
  await page.mouse.down()
  await page.mouse.move(320, divider!.y + divider!.height / 2, { steps: 10 })
  await page.mouse.up()
  const composer = page.locator('[data-component="session-composer"]')
  const variant = composer.locator('[data-action="prompt-model-variant"]')
  await variant.click()
  const effort = page.getByRole("slider", { name: "选择推理强度" })
  await effort.press("Home")
  await expect(effort).toHaveAttribute("aria-valuetext", "medium")
  await effort.press("Escape")
  await expect(variant).toHaveText("medium")
  await expect.poll(async () => (await composer.boundingBox())!.width).toBeLessThan(340)
  await expectComposerControlsInside(page)
  await composer.locator('[data-action="prompt-model"]').click()
  await expect(page.locator(".web-effort-popover")).toBeVisible()
  await page.locator(".web-effort-model").click()
  await expect(page.getByRole("menu")).toBeVisible()
  await page.keyboard.press("Escape")
  await composer.locator('[data-action="prompt-permission"]').click()
  await expect(page.getByRole("menuitemradio", { name: "默认", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await composer.locator('[data-action="prompt-attach"]').click()
  await expect(page.getByRole("menuitem", { name: /图片和文件|Images and files/ })).toBeVisible()
  await page.keyboard.press("Escape")
  await composer.locator('[data-component="prompt-input"]').fill("layout-only draft")
  await expect(composer.locator('[data-action="prompt-submit"]')).toBeEnabled()
  await expectComposerControlsInside(page)
  await page.getByRole("button", { name: "收起工作台", exact: true }).click()
  await page.setViewportSize({ width: 1280, height: 900 })
  await expectComposerControlsInside(page)
  const wide = await composer
    .locator("button")
    .evaluateAll((nodes) =>
      nodes.filter((node) => node.getBoundingClientRect().width > 0).map((node) => node.getBoundingClientRect().y),
    )
  expect(Math.max(...wide) - Math.min(...wide)).toBeLessThan(2)
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 })
    await expectComposerControlsInside(page)
    await composer.locator('[data-action="prompt-model"]').press("Enter")
    await expect(effort).toHaveAttribute("aria-valuetext", "medium")
    await page.keyboard.press("Escape")
  }
})

async function expectComposerControlsInside(page: Page) {
  await expect(async () => {
    const boxes = await page.locator('[data-component="session-composer"]').evaluate((node) => ({
      outer: node.getBoundingClientRect().toJSON(),
      buttons: Array.from(node.querySelectorAll("button"))
        .filter((button) => button.getBoundingClientRect().width > 0)
        .map((button) => ({
          name: button.textContent || button.getAttribute("aria-label"),
          ...button.getBoundingClientRect().toJSON(),
        })),
    }))
    // Model and effort share one control in the requested compact composer.
    expect(boxes.buttons.length).toBeGreaterThanOrEqual(5)
    for (const [index, box] of boxes.buttons.entries()) {
      expect(box.left, box.name).toBeGreaterThanOrEqual(boxes.outer.left)
      expect(box.right, box.name).toBeLessThanOrEqual(boxes.outer.right)
      expect(box.bottom, box.name).toBeLessThanOrEqual(boxes.outer.bottom)
      for (const other of boxes.buttons.slice(index + 1)) {
        expect(
          box.right <= other.left || other.right <= box.left || box.bottom <= other.top || other.bottom <= box.top,
          `${box.name} overlaps ${other.name}`,
        ).toBe(true)
      }
    }
  }).toPass()
}

test("file links preserve prose and table flow while standalone cards follow the real dark theme", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" })
  await setup(
    page,
    false,
    2,
    false,
    "[独立文件](./docs/notes.txt)\n\n详见 [文本说明](./docs/notes.txt)。\n\n- [列表文件](./docs/report.pdf)：三页说明。\n\n| 文件 | 说明 |\n| --- | --- |\n| [表格文件](./docs/notes.txt) | 正文 |",
  )
  const card = page.locator('[data-component="web-file-card"]')
  await expect(card).not.toHaveCSS("background-color", "rgb(255, 255, 255)")
  await expect(page.locator('[data-component="web-file-link"]')).toHaveCount(3)
  const paragraph = page.locator('[data-component="markdown"] p').filter({ hasText: "详见" })
  await expect(paragraph).toHaveText("详见 文本说明。")
  await expect(paragraph.locator("[data-markdown-file-card]")).toHaveCount(0)
  await expect(page.locator("td [data-markdown-file-card]")).toHaveCount(0)
  expect((await page.locator('td [data-component="web-file-link"]').boundingBox())!.height).toBeLessThan(40)
  await page.getByRole("button", { name: "文本说明", exact: true }).click()
  await expect(page.locator('[data-component="web-file-preview"] pre')).toContainText("原始文本")
  await page.emulateMedia({ colorScheme: "light" })
  await expect(card).toHaveCSS("background-color", "rgb(255, 255, 255)")
})
