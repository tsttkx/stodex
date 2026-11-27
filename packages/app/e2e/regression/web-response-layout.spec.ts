import { expect, test, type Page } from "@playwright/test"
import { readFile } from "node:fs/promises"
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

async function setup(page: Page, includeToolActivity = false, prompt = "暴力做法怎么做？给出代码，再解释颜色双指针的过程。") {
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
        userMessage([textPart("prt_request", prompt)]),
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
  await footer.getByRole("button", { name: "赞", exact: true }).focus()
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
    await expect(markdown).toHaveCSS("font-family", /^"Noto Sans SC",/)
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

test("response actions rate a single reply, share its text, and export its Markdown", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await page.addInitScript(() => Object.defineProperty(navigator, "share", { configurable: true, value: undefined }))
  await setup(page)
  const footer = page.locator(".web-response-footer")
  const button = (name: string) => footer.getByRole("button", { name, exact: true })
  await footer.scrollIntoViewIfNeeded()
  await footer.hover()
  await expect(footer.getByRole("button")).toHaveCount(5)
  const icons = await footer.locator("button svg").evaluateAll(elements => elements.map(node => {
    const bounds = node.getBoundingClientRect()
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, stroke: getComputedStyle(node).strokeWidth }
  }))
  expect(icons.map(icon => [icon.width, icon.height, icon.stroke])).toEqual(Array(5).fill([16, 16, "1.7px"]))
  expect(icons.map(icon => [icon.x - icons[0].x, icon.y - icons[0].y])).toEqual([[0, 0], [30, 0], [60, 0], [90, 0], [120, 0]])
  await expect(footer).toHaveText("")
  await button("赞").click()
  await expect(button("赞")).toHaveAttribute("aria-pressed", "true")
  await button("踩").click()
  await expect(button("赞")).toHaveAttribute("aria-pressed", "false")
  await page.reload()
  await expect(button("踩")).toHaveAttribute("aria-pressed", "true")
  await button("踩").click()
  await expect(button("踩")).toHaveAttribute("aria-pressed", "false")
  await button("分享回复").click()
  await page.getByRole("menuitem", { name: "复制回复" }).click()
  await expect.poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, "\n"))).toBe(answer)
  await button("更多选项").click()
  await expect(page.getByRole("menu")).toContainText(/Build · .+ · /)
  await page.getByRole("menuitem", { name: "复制这条回复的本地链接" }).click()
  const target = await page.locator('[data-timeline-row="UserMessage"][id]').getAttribute("id")
  expect(target).toBeTruthy()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(page.url().split("#")[0] + "#" + target)
  await button("更多选项").click()
  const download = page.waitForEvent("download")
  await page.getByRole("menuitem", { name: "另存为 Markdown" }).click()
  expect(await readFile((await (await download).path())!, "utf8")).toBe(answer)
})

for (const [width, prompt] of [[390, "继续"], [1120, "请看上面这份资料。\\n再把第二段拆成两步说明。"]] as const) {
  test("user actions align with the message and retain keyboard access at " + width, async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    await page.setViewportSize({ width, height: 850 })
    await setup(page, false, prompt)
    const bubble = page.locator('[data-slot="user-message-text"]')
    const actions = page.locator(".web-user-actions")
    await bubble.scrollIntoViewIfNeeded()
    const before = await bubble.boundingBox()
    await bubble.hover()
    await expect(actions).toHaveCSS("opacity", "1")
    expect(await bubble.boundingBox()).toEqual(before)
    const bounds = await actions.boundingBox()
    expect(Math.abs(bounds!.x + bounds!.width - before!.x - before!.width)).toBeLessThanOrEqual(1)
    const copy = actions.getByRole("button").first()
    await expect(copy).toHaveCSS("width", "28px")
    await expect(copy.locator("svg")).toHaveCSS("width", "16px")
    await copy.click()
    await expect.poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\\r\\n/g, "\\n"))).toBe(prompt)
    const more = actions.locator('[aria-haspopup="dialog"]')
    await more.focus()
    await page.keyboard.press("Enter")
    await expect(page.locator(".web-message-details")).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(page.locator(".web-message-details")).toBeHidden()
  })
}
