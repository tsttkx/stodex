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

for (const width of [1400, 390]) {
  test(`Chinese emphasis renders in history and streaming replies at ${width}px`, async ({ page }, info) => {
    const source = [
      "### 哪些成果最值得看？",
      "1. **双边会晤是否有具体后续。**有没有明确的磋商机制。",
      "2. **贸易和投资政策是否变化。 **包括市场准入。",
      "但**“举办 APEC”本身不足以推出某个行业会立刻爆发。**",
      "`**保留代码。**`",
    ].join("\n\n")
    const timeline = await setupTimeline(page, {
      messages: [userMessage(), assistantMessage([textPart("prt_chinese_emphasis", source)], { completed: false })],
      settings: { newLayoutDesigns: true },
      viewport: { width, height: 1000 },
    })
    const markdown = page.locator('[data-timeline-part-id="prt_chinese_emphasis"] [data-component="markdown"]')
    await expect(markdown.locator("strong")).toHaveText([
      "双边会晤是否有具体后续。",
      "贸易和投资政策是否变化。",
      "“举办 APEC”本身不足以推出某个行业会立刻爆发。",
    ])
    await expect(markdown.locator("code")).toHaveText("**保留代码。**")
    const reply = assistantMessage([textPart("prt_streamed_emphasis", "新增：**中文加粗")], {
      id: "msg_1002_streamed_emphasis",
      completed: false,
    })
    await timeline.send(messageUpdated(reply.info))
    for (const part of reply.parts) await timeline.send(partUpdated(part))
    await timeline.send(partDelta("prt_streamed_emphasis", "。**后面继续正文。", reply.info.id))
    const streamed = page.locator('[data-timeline-part-id="prt_streamed_emphasis"] [data-component="markdown"]')
    await expect(streamed.locator("strong")).toHaveText("中文加粗。")
    await expect(streamed).not.toContainText("**")
    await page.screenshot({ path: info.outputPath("chinese-emphasis.png") })
  })
}
