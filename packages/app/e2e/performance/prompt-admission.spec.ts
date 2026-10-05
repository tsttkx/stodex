import { expect, test } from "@playwright/test"
import { expectSessionTitle } from "../utils/waits"
import { fixture } from "./timeline/session-timeline-stress.fixture"
import {
  installStressSessionTabs,
  installTimelineSettings,
  mockStressTimeline,
  stressDraftHref,
  stressSessionHref,
} from "./timeline/timeline-test-helpers"

for (const scenario of ["repeat", "navigate", "navigate-reject"]) {
  test(`pending draft creation handles ${scenario} without duplicate or misdirected submission`, async ({ page }) => {
    await mockStressTimeline(page)
    await installTimelineSettings(page)
    const draftID = "draft_admission_review"
    await installStressSessionTabs(page, { draftID })
    const created = { ...fixture.sessions[0], id: "ses_admission_review", title: "Created review session" }
    const gate = Promise.withResolvers<void>()
    const creations: string[] = []
    const prompts: unknown[] = []
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.route(
      (url) => url.pathname === "/session",
      async (route) => {
        if (route.request().method() !== "POST") return route.fallback()
        creations.push(route.request().url())
        await gate.promise
        await route.fulfill({ contentType: "application/json", body: JSON.stringify(created) })
      },
    )
    await page.route(
      (url) => url.pathname === `/session/${created.id}`,
      (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify(created) }),
    )
    await page.route(
      (url) => url.pathname.endsWith("/prompt_async"),
      (route) => {
        prompts.push(route.request().postDataJSON())
        if (scenario === "navigate-reject") return route.fulfill({ status: 500, body: "Admission service unavailable" })
        return route.fulfill({ status: 204 })
      },
    )
    await page.goto(stressDraftHref(draftID))
    const input = page.locator('[data-component="prompt-input"]')
    await expect(input).toBeVisible()
    await input.fill("Submit original draft once")
    try {
      await input.press("Enter")
      await expect.poll(() => creations.length).toBe(1)
      if (scenario === "repeat") {
        await input.press("Enter")
        await page.evaluate(
          () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
        )
        expect(creations).toHaveLength(1)
      }
      if (scenario.startsWith("navigate")) {
        await page
          .locator(`[data-slot="titlebar-tabs"] a[href="${stressSessionHref(fixture.targetID)}"]`)
          .first()
          .click()
        await expectSessionTitle(page, fixture.expected.targetTitle)
        await input.fill("Keep the other session draft")
      }
      gate.resolve()
      await expect.poll(() => prompts.length).toBe(1)
      if (scenario.startsWith("navigate")) {
        await expect(page).toHaveURL(new RegExp(`/session/${fixture.targetID}$`))
        await expect(input).toHaveText("Keep the other session draft")
        await expect(
          page.locator(`[data-slot="titlebar-tabs"] a[href="${stressSessionHref(created.id)}"]`).first(),
        ).toBeVisible()
        await expect(page.locator(`[data-slot="titlebar-tabs"] a[href="${stressDraftHref(draftID)}"]`)).toHaveCount(0)
        if (scenario === "navigate-reject") {
          await expect(page.getByText("Admission service unavailable", { exact: true })).toBeVisible()
          await expect(input).toHaveText("Keep the other session draft")
          await page
            .locator(`[data-slot="titlebar-tabs"] a[href="${stressSessionHref(created.id)}"]`)
            .first()
            .click()
          await expect(input).toHaveText("Submit original draft once")
        }
      }
      expect(errors).toEqual([])
      expect(prompts).toMatchObject([{ parts: [{ type: "text", text: "Submit original draft once" }] }])
    } finally {
      gate.resolve()
    }
  })
}
