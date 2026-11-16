import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  assistantMessage,
  directory,
  session,
  sessionID,
  textPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

for (const width of [1440, 955, 390]) {
  test(`ranked Chinese table cells use plain lists with complete platform names at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const text = [
      "今天各平台的热榜如下。",
      "",
      "| 平台 | 热榜前列话题 |",
      "| --- | --- |",
      "| **微博** | ① 第一个话题　② 第二个话题　③ 第三个话题 |",
      "| **今日头条** | ① [完整保留链接](https://example.com/topic)　② **保留重点**与 `token`　③ 第三个较长的话题用于核对自然换行 |",
      "| **B站** | ① 视频话题　② 游戏话题　③ 比赛话题 |",
      "| 示例 | `① 代码中的符号　② 仍保留` |",
      "| 混合代码 | ① 说明 `② 代码符号`　③ 继续说明 |",
      "| 普通文本 | ① 一个引用，而后使用 ③ 非连续序号 |",
      "",
      "表格之后的正文保持连续。",
    ].join("\n")
    await mockStodexServer(page, {
      sessions: [session()],
      directory,
      project: fixture.project,
      provider: fixture.provider,
      pageMessages: () => ({ items: [assistantMessage([textPart("prt_ranked_table", text)]), userMessage()] }),
    })
    await page.addInitScript((server) => {
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
    }, fixture.serverKey)
    const href = `/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`
    await page.goto(href)
    const table = page.getByRole("table")
    await expect(table).toBeVisible()
    const ranked = table.locator("ol[data-markdown-ranked-items]")
    await expect(ranked).toHaveCount(3)
    for (const list of await ranked.all()) {
      await expect(list.locator("li")).toHaveCount(3)
      await expect(list).not.toContainText(/[①②③]/)
      await expect(list).toHaveCSS("list-style-type", "decimal")
    }
    await expect(table.getByRole("link", { name: "完整保留链接" })).toHaveAttribute("href", "https://example.com/topic")
    await expect(table.locator("ol code")).toHaveText("token")
    const platform = table.getByRole("cell", { name: "今日头条", exact: true })
    await expect(platform).toHaveCSS("white-space", "nowrap")
    expect(
      await platform.evaluate((cell) => {
        const range = document.createRange()
        range.selectNodeContents(cell)
        return [...range.getClientRects()].every((rect) => rect.height <= 24)
      }),
    ).toBe(true)
    await expect(table.getByRole("cell", { name: "① 代码中的符号　② 仍保留", exact: true })).toHaveText(
      "① 代码中的符号　② 仍保留",
    )
    await expect(table.getByRole("cell", { name: /一个引用/ })).toContainText("③")
    await expect(table.getByRole("cell", { name: "① 说明 ② 代码符号　③ 继续说明", exact: true }).locator("ol")).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: test.info().outputPath(`ranked-table-${width}.png`) })
    await page.reload()
    await expect(ranked).toHaveCount(3)
    await expect(table.locator("ol ol")).toHaveCount(0)
  })
}
