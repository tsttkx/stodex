import { expect, test } from "@playwright/test"
import { expectSessionTitle } from "../utils/waits"
import { fixture } from "./timeline/session-timeline-stress.fixture"
import {
  installStressSessionTabs,
  installTimelineSettings,
  mockStressTimeline,
  stressSessionHref,
} from "./timeline/timeline-test-helpers"

const requestID = "question-composition"

test.beforeEach(async ({ page }) => {
  await mockStressTimeline(page)
  await page.route(
    (url) => url.pathname === "/question",
    (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify([
          {
            id: requestID,
            sessionID: fixture.sourceID,
            questions: [
              {
                header: "Choice",
                question: "Which option?",
                options: [{ label: "First", description: "First option" }],
              },
            ],
          },
        ]),
      }),
  )
  await installTimelineSettings(page)
  await installStressSessionTabs(page)
  await page.goto(stressSessionHref(fixture.sourceID))
  await expectSessionTitle(page, fixture.expected.sourceTitle)
  await expect(page.locator('[data-component="session-question-dock"]')).toBeVisible()
})

for (const event of [
  { key: "Enter" },
  { key: "Escape" },
  { key: "Enter", ctrlKey: true },
  { key: "Enter", metaKey: true },
]) {
  test(`question answer preserves IME ${JSON.stringify(event)}`, async ({ page }) => {
    const sent: unknown[] = []
    await page.route(
      (url) => url.pathname.startsWith(`/question/${requestID}/`),
      (route) => {
        sent.push(route.request().postDataJSON())
        return route.fulfill({ contentType: "application/json", body: "true" })
      },
    )
    const dock = page.locator('[data-component="session-question-dock"]')
    await dock.locator('button[data-custom="true"]').click()
    const input = dock.locator("textarea")
    await input.fill("中文答案")
    await input.dispatchEvent("keydown", { ...event, isComposing: true, bubbles: true, cancelable: true })
    await expect(input).toBeVisible()
    await expect(input).toHaveValue("中文答案")
    expect(sent).toEqual([])
    await input.press("Enter")
    await expect(input).toHaveCount(0)
    await dock.getByRole("button", { name: "Submit", exact: true }).click()
    await expect.poll(() => sent).toEqual([{ answers: [["中文答案"]] }])
  })
}

for (const action of ["Submit", "Dismiss"]) {
  test(`question ${action} failure reports the error and allows retry`, async ({ page }) => {
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    let attempts = 0
    await page.route(
      (url) => url.pathname.startsWith(`/question/${requestID}/`),
      (route) => {
        attempts += 1
        return route.fulfill({
          status: attempts === 1 ? 500 : 200,
          contentType: "application/json",
          body: attempts === 1 ? JSON.stringify({ message: "Question service unavailable" }) : "true",
        })
      },
    )
    const dock = page.locator('[data-component="session-question-dock"]')
    await dock.getByRole("radio", { name: "First First option" }).click()
    const button = dock.getByRole("button", { name: action, exact: true })
    await button.click()
    await expect.poll(() => attempts).toBe(1)
    await expect(page.getByText("Request failed", { exact: true })).toBeVisible()
    await expect(button).toBeEnabled()
    expect(errors).toEqual([])
    await button.click()
    await expect.poll(() => attempts).toBe(2)
    await expect(button).toBeEnabled()
    expect(errors).toEqual([])
  })
}
