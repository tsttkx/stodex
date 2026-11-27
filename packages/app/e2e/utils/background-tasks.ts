import type { Page } from "@playwright/test"

export async function openBackgroundSessions(page: Page) {
  await page.keyboard.press("Control+Shift+P")
  await page.getByRole("dialog").locator("input").first().fill("Background tasks")
  await page.getByRole("option").filter({ hasText: "Background tasks" }).click()
  await page.getByRole("button", { name: "Server background sessions", exact: true }).click()
}
