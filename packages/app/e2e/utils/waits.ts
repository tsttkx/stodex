import { expect, type Locator, type Page } from "@playwright/test"

export const APP_READY_TIMEOUT = 30_000

export async function expectAppVisible(locator: Locator) {
  await expect(locator).toBeVisible({ timeout: APP_READY_TIMEOUT })
}

export async function expectSessionTitle(page: Page, title: string) {
  const heading = page
    .getByRole("heading", { name: title, exact: true })
    .or(page.locator(".web-conversation-heading > span").filter({ hasText: title }))
    .first()
  await expectAppVisible(heading)
  await expect(heading).toHaveText(title)
}
