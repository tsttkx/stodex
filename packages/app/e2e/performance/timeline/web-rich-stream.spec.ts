import { benchmark, expect } from "../benchmark"
import { assistantMessage, historyMessages, partDelta, setupTimeline, textPart, userMessage } from "../timeline-stability/fixture"

benchmark("streams below completed Markdown without rebuilding the reader's content", async ({ page, report }) => {
  const prefix = Array.from({ length: 80 }, (_, i) =>
    `### 记录 ${i + 1}\n\n> **质量诊断**\n\n| 项目 | 结果 |\n| --- | --- |\n| 测试 | 已完成 |\n\n- [参考 ${i}](https://example.com/page/${i})\n`
  ).join("\n")
  const run = await setupTimeline(page, {
    messages: [...historyMessages(60), userMessage(), assistantMessage([textPart("prt_stream", prefix + "\n正在输出")], {completed: false})],
    settings: {newLayoutDesigns: true}, viewport: {width: 1280, height: 800},
  })
  const part = page.locator('[data-timeline-part-id="prt_stream"]')
  await expect(part.locator("table")).toHaveCount(80)
  const quote = part.locator("blockquote").first()
  expect(await quote.evaluate(el => {
    const body = el.querySelector("p")!
    return el.getBoundingClientRect().height - body.getBoundingClientRect().height
  })).toBeLessThan(2)
  await expect(quote).toHaveCSS("color", await part.locator('[data-component="markdown"]').first().evaluate(el => getComputedStyle(el).color))
  const first = await part.locator("blockquote").first().elementHandle()
  const probe = await page.evaluateHandle(() => {
    const samples: number[] = []
    let last = performance.now(), frame = 0
    const tick = (time: number) => {
      if (time > last) samples.push(time - last)
      last = time
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(frame)
      samples.sort((a,b) => a-b)
      return { frames: samples.length, p95Ms: samples[Math.floor(samples.length * .95)], maxMs: samples.at(-1), over50Ms: samples.filter(n => n > 50).length }
    }
  })
  for (let i = 1; i <= 80; i++) await run.send(partDelta("prt_stream", ` 更新${i}。`), 16)
  await expect(part).toContainText("更新80。")
  expect(await first!.evaluate(el => el.isConnected)).toBe(true)
  report(await probe.evaluate(stop => stop()), { sections: 80, deltas: 80, historyTurns: 60 })
})
