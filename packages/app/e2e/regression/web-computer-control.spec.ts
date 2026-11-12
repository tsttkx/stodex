import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

test("computer control confirms project-scoped enable and disable through MCP", async ({ page }) => {
  await mockStodexServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  let enabled = false
  await page.route(
    (url) => url.pathname === "/mcp",
    (route) => route.fulfill({ json: { "computer-control": { status: enabled ? "connected" : "disabled" } } }),
  )
  await page.route(
    (url) => url.pathname === "/mcp/project",
    (route) => route.fulfill({ json: { pending: [], errors: [] } }),
  )
  await page.route(
    (url) => url.pathname === "/mcp/computer-control/enabled",
    (route) => {
      const request = route.request()
      const directory = request.headers()["x-stodex-directory"] || new URL(request.url()).searchParams.get("directory")
      expect(decodeURIComponent(directory ?? "")).toBe(fixture.directory)
      enabled = request.postDataJSON().enabled
      return route.fulfill({ json: true })
    },
  )
  await page.addInitScript(() => {
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: false } }))
  })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`)
  async function open() {
    await page.locator(".web-rail button").last().click()
    await expect(page.locator('[data-action="settings-new-layout-designs"]')).toHaveCount(0)
    await page.getByRole("tab", { name: "电脑控制" }).click()
  }
  await open()
  const panel = page.locator('[data-component="settings-computer-control"]')
  const toggle = panel.getByRole("switch")
  await expect(toggle).not.toBeChecked()
  await panel.locator('[data-slot="switch-control"]').click()
  await expect(toggle).toBeChecked()
  await expect(panel.getByRole("status")).toHaveAttribute("data-connected", "true")
  await page.getByRole("button", { name: "关闭", exact: true }).click()
  await open()
  await expect(toggle).toBeChecked()
  await toggle.focus()
  await page.keyboard.press("Space")
  await expect(toggle).not.toBeChecked()
  expect(enabled).toBe(false)
})
