import { expect, type Locator, type Page } from "@playwright/test"

export async function dragColumn(page: Page, handle: Locator, delta: number) {
  await expect(handle).toBeVisible()
  const box = (await handle.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + delta, box.y + box.height / 2, { steps: 12 })
  await page.mouse.up()
}
