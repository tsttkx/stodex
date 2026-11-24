import { expect, test } from "@playwright/test"
import {
  assistantMessage,
  messageUpdated,
  partDelta,
  partUpdated,
  setupTimeline,
  textPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

const source = [
  "### 数学公式",
  String.raw`勾股定理：$a^2+b^2=c^2$，中文正文。分式：\(\frac{a+b}{c}\)。`,
  String.raw`$$\sum_{i=1}^{n}i=\frac{n(n+1)}{2}$$`,
  "\\[\n" + String.raw`\begin{bmatrix}1 & 2 \\ 3 & 4\end{bmatrix}` + "\n\\]",
  "$$\n" + String.raw`\begin{aligned} f(x)&=x^2+2x+1 \\ &= (x+1)^2\end{aligned}` + "\n$$",
  "代码保留：`$x^2$`。价格保持原样：$5 and $10。",
].join("\n\n")

for (const width of [1400, 390]) {
  test(`LaTeX renders fractions, matrices and aligned equations at ${width}px`, async ({ page }, info) => {
    await setupTimeline(page, {
      messages: [userMessage(), assistantMessage([textPart("prt_latex_complete", source)])],
      settings: { newLayoutDesigns: true },
      viewport: { width, height: 1100 },
    })
    const markdown = page.locator('[data-timeline-part-id="prt_latex_complete"] [data-component="markdown"]')
    await expect(markdown.locator(".katex")).toHaveCount(5)
    await expect(markdown.locator(".katex-display")).toHaveCount(3)
    await expect(markdown.locator(".katex-error")).toHaveCount(0)
    await expect(markdown.locator(".katex-mathml math")).toHaveCount(5)
    await expect(markdown.locator("code")).toHaveText("$x^2$")
    await expect(markdown).toContainText("价格保持原样：$5 and $10。")
    await expect(markdown.locator(".mathnormal").first()).toHaveCSS("font-family", /KaTeX_Math/)
    await page.evaluate(() => document.fonts.ready)
    expect(
      await page.evaluate(() =>
        [...document.fonts].some((font) => font.family === "KaTeX_Main" && font.status === "loaded"),
      ),
    ).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1)
    await page.screenshot({ path: info.outputPath("latex-formulas.png") })
  })
}

test("a streamed formula renders after the closing delimiter and a long equation scrolls inside its block", async ({
  page,
}) => {
  const timeline = await setupTimeline(page, {
    messages: [userMessage()],
    settings: { newLayoutDesigns: true },
    viewport: { width: 390, height: 950 },
  })
  const reply = assistantMessage([textPart("prt_latex_stream", String.raw`推导：$\frac{`)], { completed: false })
  await timeline.send(messageUpdated(reply.info))
  for (const part of reply.parts) await timeline.send(partUpdated(part))
  const markdown = page.locator('[data-timeline-part-id="prt_latex_stream"] [data-component="markdown"]')
  await timeline.send(partDelta("prt_latex_stream", String.raw`1}{2}x^2$。`, reply.info.id))
  await expect(markdown.locator(".katex")).toHaveCount(1)
  const equation = Array.from({ length: 26 }, (_, index) => `x_{${index}}`).join("+")
  await timeline.send(partDelta("prt_latex_stream", `\n\n$$${equation}$$`, reply.info.id))
  const display = markdown.locator(".katex-display")
  await expect(display).toHaveCount(1)
  await expect(display).toHaveCSS("overflow-x", "auto")
  await expect.poll(() => display.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeGreaterThan(200)
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  const before = await viewport.evaluate((element) => element.scrollTop)
  await display.hover()
  await page.mouse.wheel(220, 0)
  await expect.poll(() => display.evaluate((element) => element.scrollLeft)).toBeGreaterThan(50)
  expect(await viewport.evaluate((element) => element.scrollTop)).toBeCloseTo(before, 0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1)
})
