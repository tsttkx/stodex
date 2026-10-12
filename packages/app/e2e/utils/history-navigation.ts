import { expect, type Locator } from "@playwright/test"

export async function expandHistorySession(row: Locator) {
  await expect(row).toHaveCount(1)
  const toggle = row
    .locator('xpath=ancestor::*[@data-component="web-history-directory"]')
    .locator('[data-action="history-directory-toggle"]')
  if ((await toggle.count()) && (await toggle.getAttribute("aria-expanded")) === "false") await toggle.click()
  await expect(row).toBeVisible()
}
