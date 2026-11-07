import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  assistantMessage,
  session,
  sessionID,
  textPart,
  toolPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

const code =
  "long long ans = 0;\nfor (int x = 0; x <= W; ++x) {\n    // 同坐标事件一起处理\n    if (left != 0 && left == right) ++ans;\n}"
const answer = [
  "## 从暴力到扫描线",
  "**先想暴力需要维护什么，再找它什么时候会变化。** 每个孔第一次命中的编号就是答案，不再用比较高度。",
  "```cpp\n" + code + "\n```",
  "只需要在 `active[0]` 和 `active[1]` 中维护候选板。**同一坐标的事件一起处理**，避免统计中间状态。",
  "| 坐标范围 | 0～2 | 3～5 | 6～10 | 11～12 |\n| :--- | ---: | ---: | ---: | ---: |\n| 可见颜色 | 2 | 1 | 2 | 0 |\n| 事件数量 | 3 | 2 | 4 | 1 |",
  "1. 排序端点，维护当前最小遮板编号。\n2. 生成可见颜色段，再用双指针统计。",
  "\\[\n8-3=5\n\\]",
  "[查看参考资料](https://example.com/guide)，接下来打开题单核对题名。",
].join("\n\n")

async function setup(page: Page, includeToolActivity = false) {
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
  }, fixture.serverKey)
  await mockStodexServer(page.context(), {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({
      items: [
        userMessage([textPart("prt_request", "暴力做法怎么做？给出代码，再解释颜色双指针的过程。")]),
        assistantMessage(
          includeToolActivity
            ? [
                toolPart("prt_00_browser", "mcp__browser__snapshot", "completed", {}, { output: "Browser page one" }),
                {
                  ...textPart("prt_01_memory", "Saved 1 memory"),
                  synthetic: true,
                  metadata: {
                    modelVisible: false,
                    memorySavedVerb: "Saved",
                    memorySavedPaths: ["D:/memory/preference.md"],
                  },
                },
                toolPart("prt_02_browser", "mcp__browser__snapshot", "completed", {}, { output: "Browser page two" }),
                textPart("prt_03_answer", answer),
                toolPart(
                  "prt_04_browser",
                  "mcp__browser__snapshot",
                  "completed",
                  {},
                  { output: "Browser final check" },
                ),
              ]
            : [textPart("prt_03_answer", answer)],
        ),
      ],
    }),
  })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(page.locator('[data-timeline-part-id="prt_03_answer"]')).toBeVisible()
}

test("adjacent browser activities merge across relocated notices and response actions follow the last activity", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await setup(page, true)
  const timeline = page.locator('[data-component="session-timeline"]')
  const groups = timeline.locator(".assistant-process")
  await expect(groups).toHaveCount(2)
  await groups.first().locator(".assistant-process-header").click()
  await expect(groups.first().locator("[data-tool-part-id]")).toHaveCount(2)
  await groups.first().locator(".assistant-process-header").click()
  const footer = timeline.locator(".web-response-footer")
  const actions = footer.locator('[data-slot="text-part-copy-wrapper"]')
  await expect(footer).toHaveCount(1)
  expect(
    await timeline.locator("[data-timeline-row]").evaluateAll((elements) => {
      const tags = elements.map((e) => e.getAttribute("data-timeline-row"))
      return tags[tags.indexOf("Footer") - 1]
    }),
  ).toBe("Process")
  await footer.scrollIntoViewIfNeeded()
  await page.mouse.move(0, 0)
  await expect(actions).toHaveCSS("opacity", "0")
  const before = await footer.boundingBox()
  await footer.hover()
  await expect(actions).toHaveCSS("opacity", "1")
  expect(await footer.boundingBox()).toEqual(before)
  await footer.getByRole("button", { name: "复制回复", exact: true }).click()
  await expect
    .poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, "\n")))
    .toBe(answer)
  await page.mouse.move(0, 0)
  await footer.locator("button").focus()
  await expect(actions).toHaveCSS("opacity", "1")
  await page.reload()
  await expect(groups).toHaveCount(2)
  await expect(footer).toHaveCount(1)
})

for (const width of [1440, 800, 390])
  test(`reference typography, code, tables and bubbles at ${width}px`, async ({ page, context }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    await page.setViewportSize({ width, height: 1100 })
    await setup(page)
    await expect(page.locator('[data-component="session-timeline"] .assistant-process')).toHaveCount(0)
    const markdown = page.locator('[data-timeline-part-id="prt_03_answer"] [data-component="markdown"]')
    await expect(markdown).toHaveCSS("font-size", width <= 767 ? "16px" : "14px")
    await expect(markdown).toHaveCSS("color", "rgb(41, 42, 45)")
    await expect(markdown).toHaveCSS("font-family", /Microsoft YaHei/)
    await expect(markdown.locator(".katex-display")).toContainText("8−3=5")
    await page.mouse.move(1, 1)
    await expect(markdown.locator('a[href="https://example.com/guide"]')).toHaveCSS("color", "rgb(36, 91, 196)")
    await expect(page.locator('[data-slot="user-message-text"]')).toHaveCSS("background-color", "rgb(232, 243, 254)")
    const block = markdown.locator('[data-component="markdown-code"]')
    await expect(block).toHaveCSS("background-color", "rgb(243, 243, 243)")
    await expect(block).toHaveCSS("border-radius", "20px")
    await expect(block).toHaveAttribute("data-language", "cpp")
    await expect(block.locator("pre")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
    await block.locator("button").click()
    await expect
      .poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, "\n").trimEnd()))
      .toBe(code)
    const table = markdown.locator("table")
    await expect(table.locator("th").first()).toHaveCSS("border-right-width", "0px")
    await expect(table.locator("th").first()).toHaveCSS("font-weight", "600")
    await expect(table.locator("td").nth(1)).toHaveCSS("text-align", "right")
    const viewport = markdown.locator("[data-markdown-table]")
    expect(await viewport.evaluate((e) => e.scrollWidth >= e.clientWidth)).toBe(true)
    if (width === 390) expect(await viewport.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
    await markdown.locator("h2").scrollIntoViewIfNeeded()
    await expect(markdown.locator("h2")).toHaveCSS("font-size", "16px")
    expect((await page.locator(".web-turn-timing").boundingBox())!.width).toBeGreaterThanOrEqual(
      (await markdown.boundingBox())!.width,
    )
    await expect(block.locator('[data-slot="markdown-copy-button"]')).not.toHaveAttribute("data-copied", "true")
    await page.mouse.move(1, 1)
    await markdown.locator("h2").click()
    await expect(page.getByRole("tooltip")).toBeHidden()
    await page.screenshot({ path: info.outputPath(`reference-response-${width}.png`), fullPage: true })
  })

test("touch devices keep response actions available without hover", async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })
  const page = await context.newPage()
  await setup(page)
  const actions = page.locator('.web-response-footer [data-slot="text-part-copy-wrapper"]')
  await expect(actions).toHaveCSS("opacity", "1")
  await context.close()
})
