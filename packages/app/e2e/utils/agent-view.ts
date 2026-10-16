import { expect, type Page } from "@playwright/test"

// Exercise the existing command without depending on the removed navigation shortcut.
export async function configureAgentViewShortcut(page: Page) {
  await page.addInitScript(() => {
    const settings = JSON.parse(localStorage.getItem("settings.v3") ?? "{}")
    localStorage.setItem("settings.v3", JSON.stringify({
      ...settings,
      keybinds: { ...settings.keybinds, "web.agents.open": "ctrl+shift+y" },
    }))
  })
}

export async function openAgentView(page: Page) {
  await page.locator(".web-brand").focus()
  await page.keyboard.press("Control+Shift+Y")
  await expect(page.locator(".web-agents")).toBeVisible()
}
