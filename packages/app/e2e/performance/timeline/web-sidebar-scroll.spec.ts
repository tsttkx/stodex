import { benchmark, expect } from "../benchmark"
import { setupTimeline, session } from "../timeline-stability/fixture"

for (const count of [64, 768]) {
  benchmark(`scrolls the sidebar through ${count} saved conversations`, async ({ page, report }) => {
    await setupTimeline(page, {
      viewport: { width: 1305, height: 780 },
      sessions: Array.from({ length: count }, (_, index) =>
        session({
          id: index ? `ses_sidebar_scroll_${index}` : session().id,
          title: index ? `任务 ${index} · 审查长标题、生成报告并检查文件中的问题` : session().title,
        }),
      ),
    })
    const list = page.locator('[data-component="web-session-history"]')
    const recent = list.locator(".web-history-recent")
    await expect(recent.locator(".web-history-row")).toHaveCount(count)
    const rect = (await list.boundingBox())!
    await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2)
    const client = await page.context().newCDPSession(page)
    await client.send("Performance.enable")
    const finish = await page.evaluateHandle(() => {
      const intervals: number[] = []
      let previous = 0
      let frame = 0
      const tick = (now: number) => {
        if (previous) intervals.push(now - previous)
        previous = now
        frame = requestAnimationFrame(tick)
      }
      frame = requestAnimationFrame(tick)
      return () => {
        cancelAnimationFrame(frame)
        intervals.sort((a, b) => a - b)
        return {
          frames: intervals.length,
          p95Ms: intervals[Math.floor(intervals.length * 0.95)],
          maxMs: intervals.at(-1),
          over50Ms: intervals.filter((value) => value > 50).length,
        }
      }
    })
    const before = (await client.send("Performance.getMetrics")).metrics
    const positions: number[] = [await list.evaluate((element) => element.scrollTop)]
    for (const direction of [1, -1, 1, -1]) {
      for (let index = 0; index < 20; index++) await page.mouse.wheel(0, direction * 72)
      await page.waitForTimeout(150)
      positions.push(await list.evaluate((element) => element.scrollTop))
    }
    const after = (await client.send("Performance.getMetrics")).metrics
    const frames = await finish.evaluate((stop) => stop())
    for (let index = 1; index < positions.length; index++)
      expect((positions[index] - positions[index - 1]) * (index % 2 ? 1 : -1)).toBeGreaterThan(0)
    report(
      {
        ...frames,
        positions,
        domNodes: await recent.locator("*").count(),
        ...Object.fromEntries(
          ["TaskDuration", "LayoutDuration", "RecalcStyleDuration", "ScriptDuration", "LayoutCount"].map((name) => [
            name,
            after.find((metric) => metric.name === name)!.value - before.find((metric) => metric.name === name)!.value,
          ]),
        ),
      },
      { count },
    )
  })
}
