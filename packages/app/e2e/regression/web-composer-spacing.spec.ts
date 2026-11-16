import { expect, test } from "@playwright/test"
import { assistantMessage, setupTimeline, textPart, userMessage } from "../performance/timeline-stability/fixture"

for (const changes of [false, true]) {
  test(`composer leaves room only for visible controls (changes: ${changes})`, async ({ page }) => {
    await setupTimeline(page, {
      seedHistory: true,
      messages: [
        userMessage(undefined, {
          summary: {
            diffs: changes
              ? [{ file: "example.ts", patch: "@@ -0,0 +1 @@\n+1\n", status: "added", additions: 1, deletions: 0 }]
              : [],
          },
        }),
        assistantMessage([textPart("prt_gap", "Checklist\n\n- Quality check\n- Final record")], { completed: false }),
      ],
    })
    const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
    const composer = page.locator('[data-component="session-composer"]')
    const pill = page.locator(".web-composer-changes")
    for (const width of [1400, 390]) {
      await page.setViewportSize({ width, height: 800 })
      await expect(composer).toBeVisible()
      await expect(pill).toHaveCount(changes ? 1 : 0)
      // Resizing preserves the reading position. Explicitly return to the latest
      // reply before measuring its distance from the composer.
      await viewport.hover()
      await page.mouse.wheel(0, -600)
      const jump = page.locator('[data-slot="session-jump-to-latest"] button')
      await expect(jump.locator("..")).toHaveCSS("opacity", "1")
      const jumpBox = (await jump.boundingBox())!
      await jump.click()
      await expect.poll(() => viewport.evaluate(el => Math.abs(el.scrollHeight - el.scrollTop - el.clientHeight))).toBeLessThan(2)
      const box = (await composer.boundingBox())!
      const scrollBox = (await viewport.boundingBox())!
      expect(Math.abs(box.y - scrollBox.y - scrollBox.height)).toBeLessThanOrEqual(1)
      await expect(viewport.getByText("Final record", { exact: true })).toBeInViewport()
      const last = (await viewport.getByText("Thinking", { exact: true }).last().boundingBox())!
      const control = changes ? (await pill.boundingBox())! : box
      const gap = control.y - last.y - last.height
      expect(gap).toBeGreaterThanOrEqual(0)
      // Virtual row measurements can land between CSS pixels after font layout.
      expect(Math.round(gap)).toBeLessThanOrEqual(20)
      if (changes) {
        expect(box.y - control.y - control.height).toBeCloseTo(8, 0)
        expect(control.x + control.width / 2).toBeCloseTo(box.x + box.width / 2, 0)
        expect(jumpBox.y + jumpBox.height).toBeLessThanOrEqual(control.y)
      }
    }
  })
}
