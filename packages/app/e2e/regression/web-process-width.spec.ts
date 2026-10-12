import { expect, test } from "@playwright/test"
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

const phase = "Static Workflow static-audit-review 当前处于 paused，等待原提问中的蓝图确认。".repeat(24)

for (const width of [1036, 390]) {
  test(`Long phase descriptions keep every process header within the message and clickable at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 })
    await mockStodexServer(page, {
      sessions: [session()],
      directory: session().directory,
      project: fixture.project,
      provider: fixture.provider,
      sessionStatus: { [sessionID]: { type: "idle" } },
      pageMessages: () => ({
        items: [
          userMessage(),
          assistantMessage([
            textPart("prt_width_01_phase", phase),
            toolPart(
              "prt_width_02_task",
              "task",
              "completed",
              { subagent_type: "coordinator", description: "Run static audit review" },
              { output: "The existing coordinator returned its audit evidence." },
            ),
            toolPart(
              "prt_width_03_read",
              "read",
              "completed",
              { filePath: "src/audit.ts" },
              { output: "export const audit = 'read-only'" },
            ),
            textPart("prt_width_99_final", "The audit evidence is ready for review."),
          ]),
        ],
      }),
    })
    await page.addInitScript(() =>
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
    )
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const process = page.locator(".assistant-process")
    await process.locator(".assistant-process-header").click()
    const outer = process.locator(".assistant-process-steps-outer")
    await outer.evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => undefined)))
    })
    const headers = process.locator(".assistant-process-step-label, .web-tool-row")
    await expect(headers).toHaveCount(2)
    const geometry = await process.evaluate((element) => {
      const rect = (node: Element) => {
        const bounds = node.getBoundingClientRect()
        return { left: bounds.left, right: bounds.right, width: bounds.width }
      }
      return {
        message: rect(element),
        outer: rect(element.querySelector(".assistant-process-steps-outer")!),
        rows: [...element.querySelectorAll(".assistant-process-step-label, .web-tool-row")].map(rect),
        pageWidth: document.documentElement.scrollWidth,
        viewport: innerWidth,
      }
    })
    await testInfo.attach("process-width-before-click", {
      body: JSON.stringify(geometry, null, 2),
      contentType: "application/json",
    })
    expect(geometry.message.left).toBeGreaterThanOrEqual(0)
    expect(geometry.message.right).toBeLessThanOrEqual(width)
    for (const bounds of [geometry.outer, ...geometry.rows]) {
      expect(bounds.left).toBeGreaterThanOrEqual(geometry.message.left - 1)
      expect(bounds.right).toBeLessThanOrEqual(geometry.message.right + 1)
      expect(bounds.width).toBeGreaterThan(0)
    }
    expect(geometry.pageWidth).toBeLessThanOrEqual(geometry.viewport)

    await expect(page.locator('[data-component="text-part"]').filter({ hasText: phase })).toBeVisible()
    const task = process.locator('[data-tool-part-id="prt_width_02_task"]')
    await task.locator(":scope > .web-tool-heading > .web-tool-row").click()
    await expect(task.locator('[data-component="task-tool-card"]')).toBeVisible()
    await expect(task.locator(".web-tool-output > pre")).toHaveText(
      "The existing coordinator returned its audit evidence.",
    )
    await task.locator(":scope > .web-tool-heading > .web-tool-row").click()
    await expect(task.locator(":scope > .web-tool-heading > .web-tool-row")).toHaveAttribute("aria-expanded", "false")

    const read = process.locator('[data-timeline-part-id="prt_width_03_read"]')
    await read.locator(".web-tool-row").click()
    await expect(read.locator("pre")).toHaveText("export const audit = 'read-only'")
    for (const header of await process.locator(".assistant-process-step-label, .web-tool-row").all()) {
      await header.scrollIntoViewIfNeeded()
      const bounds = (await header.boundingBox())!
      expect(bounds.x).toBeGreaterThanOrEqual(geometry.message.left - 1)
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(geometry.message.right + 1)
      await header.click({ trial: true })
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}
