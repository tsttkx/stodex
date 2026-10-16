import { readFile } from "node:fs/promises"
import { previewPdf } from "../utils/preview-pdf"
import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { session, sessionID, userMessage, assistantMessage, textPart } from "../performance/timeline-stability/fixture"

async function setup(page: Page, attached = false, pages = 2) {
  const current = session({ title: "File preview acceptance" })
  await mockStodexServer(page, {
    sessions: [current],
    directory: current.directory,
    project: fixture.project,
    provider: fixture.provider,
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
            "[项目说明.txt](./docs/notes.txt)\n\n[项目说明.pdf](./docs/report.pdf)\n\n[不存在.txt](./docs/missing.txt)\n\n[网页链接](https://example.com/report.pdf)\n\n`docs/notes.txt`",
          ),
        ]),
      ],
    }),
    fileList: () =>
      ["docs/notes.txt", "docs/report.pdf"].map((path) => ({
        name: path.split("/").at(-1),
        path,
        absolute: `${current.directory}/${path}`,
        type: "file",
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
  await expect(page.locator('[data-component="web-file-card"]')).toHaveCount(attached ? 4 : 3)
}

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
  expect(style).toEqual({ height: 66, radius: "12px", border: "1px" })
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
