import { benchmark, expect } from "../benchmark"
import { historyMessages, setupTimeline, waitForVisualSettle } from "../timeline-stability/fixture"

benchmark("scrolls both ways through a long formatted conversation", async ({ page, report }) => {
  const turns = 400
  const messages = historyMessages(turns)
  for (const message of messages) {
    const part = message.parts[0]
    if (message.info.role !== "assistant" || part?.type !== "text") continue
    part.text += "\n\n| 文件 | 状态 |\n| --- | --- |\n" + "| example.ts | 已验证 |\n".repeat(Number(process.env.HISTORY_TABLE_ROWS ?? 8))
  }
  await setupTimeline(page, { messages, settings: { newLayoutDesigns: true }, viewport: { width: 1280, height: 720 } })
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await expect(viewport.locator('[data-timeline-row="bottom-spacer"]')).toBeInViewport()
  await waitForVisualSettle(page, ['[data-timeline-part-id="prt_00399_history_text"]'])
  const rect = (await viewport.boundingBox())!
  await page.mouse.move(rect.x + 8, rect.y + rect.height / 2)
  const client = await page.context().newCDPSession(page)
  const finish = await page.evaluateHandle(() => {
    const intervals: number[] = []
    const start = performance.now()
    let last = 0
    let frame = 0
    const sample = (now: number) => {
      if (last) intervals.push(now - last)
      last = now
      frame = requestAnimationFrame(sample)
    }
    frame = requestAnimationFrame(sample)
    return () => {
      cancelAnimationFrame(frame)
      intervals.sort((a, b) => a - b)
      return { elapsedMs: performance.now() - start, frames: intervals.length, p95Ms: intervals[Math.floor(intervals.length * .95)], maxMs: intervals.at(-1),
        over50Ms: intervals.filter(ms => ms > 50).length }
    }
  })
  await client.send("Performance.enable")
  const before = (await client.send("Performance.getMetrics")).metrics
  const positions: number[] = [await viewport.evaluate(el => el.scrollTop)]
  const spacing = Number(process.env.HISTORY_WHEEL_INTERVAL_MS ?? 0)
  const started = performance.now()
  let count = 0
  for (const steps of [-40, 30, -30, 20]) {
    for (let step = 0; step < Math.abs(steps); step++) {
      const delay = started + count++ * spacing - performance.now()
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
      await page.mouse.wheel(0, Math.sign(steps) * 160)
    }
    positions.push(await viewport.evaluate(el => el.scrollTop))
  }
  const after = (await client.send("Performance.getMetrics")).metrics
  const metrics = await finish.evaluate(stop => stop())
  // Newly measured tables change the absolute offsets; verify each direction
  // without assuming the estimated document height stays constant.
  for (let i = 1; i < positions.length; i++) {
    expect((positions[i]! - positions[i - 1]!) * (i % 2 ? -1 : 1), JSON.stringify(positions)).toBeGreaterThan(0)
  }
  const counters = Object.fromEntries(["TaskDuration", "LayoutDuration", "RecalcStyleDuration", "ScriptDuration", "LayoutCount"].map(name =>
    [name, after.find(item => item.name === name)!.value - before.find(item => item.name === name)!.value]))
  report({ ...metrics, ...counters, positions }, { turns, wheelIntervalMs: spacing })
})
