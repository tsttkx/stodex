import { expect, test } from "@playwright/test"
import { assistantMessage, setupTimeline, toolPart, userMessage } from "../performance/timeline-stability/fixture"

for (const profile of [
  { locale: "de", label: "Lesen ×1 · Glob ×1" },
  { locale: "ar", label: "قراءة ×1 · Glob ×1" },
] as const) {
  test(`projects translated context labels and counts in ${profile.locale}`, async ({ page }) => {
    const ids = [`prt_locale_${profile.locale}_01_read`, `prt_locale_${profile.locale}_02_glob`]
    await setupTimeline(page, {
      messages: [
        userMessage(),
        assistantMessage([
          toolPart(ids[0]!, "read", "completed", { filePath: "src/a.ts" }),
          toolPart(ids[1]!, "glob", "completed", { path: ".", pattern: "**/*.ts" }),
        ]),
      ],
      locale: profile.locale,
    })

    await page.locator(".assistant-process-header").click()
    const group = page.locator(".web-context-group")
    await expect(group.locator(":scope > .web-tool-row")).toHaveAccessibleName(profile.label)
    await group.locator(":scope > .web-tool-row").click()
    await expect(group.locator(`[data-timeline-part-id="${ids[0]}"]`)).toBeVisible()
    await expect(group.locator(`[data-timeline-part-id="${ids[1]}"]`)).toBeVisible()
    await expect(page.locator("html")).toHaveAttribute("lang", profile.locale)
  })
}
