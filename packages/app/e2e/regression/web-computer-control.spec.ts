import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture, pageMessages } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

test("switching from another settings tab keeps the chat visible throughout a pending computer status read", async ({ page }) => {
  await mockStodexServer(page, { ...fixture, pageMessages })
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`)
  const message = page.locator('[data-slot="user-message-text"]').last()
  await expect(message).toBeVisible()
  await page.locator(".web-rail button").last().click()
  const dialog = page.getByRole("dialog")
  const panel = dialog.getByRole("tabpanel", { name: "电脑控制", exact: true })
  for (const previous of ["模型", "通用"]) {
    await dialog.getByRole("tab", { name: previous, exact: true }).click()
    await expect(dialog.getByRole("tabpanel", { name: previous, exact: true })).toBeVisible()
    await dialog.evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished))
    })
    const sample = await message.evaluateHandle((original) => {
      const overlay = document.querySelector('[data-component="dialog-overlay"]')!
      const opacity = getComputedStyle(overlay).opacity
      const y = original.getBoundingClientRect().y
      let dropped = 0
      let frame = 0
      const tick = () => {
        if (!original.isConnected || !original.checkVisibility({ opacityProperty: true })
          || Math.abs(original.getBoundingClientRect().y - y) > 1
          || !overlay.isConnected || getComputedStyle(overlay).opacity !== opacity) dropped++
        frame = requestAnimationFrame(tick)
      }
      tick()
      return () => { cancelAnimationFrame(frame); return dropped }
    })
    const match = (url: URL) => url.pathname === "/mcp"
    const gate = Promise.withResolvers<void>()
    await page.route(match, async (route) => {
      await gate.promise
      await route.fulfill({ json: { "computer-control": { status: "connected" } } })
    })
    const read = page.waitForRequest(request => match(new URL(request.url())))
    await dialog.getByRole("tab", { name: "电脑控制" }).click()
    await read
    const samples: boolean[] = []
    try {
      await expect(panel).toBeVisible({ timeout: 2000 })
      await expect(panel.getByRole("heading", { name: "查看窗口" })).toBeVisible()
      samples.push(...await panel.evaluate(async (element) => {
        const samples = []
        for (let i = 0; i < 8; i++) {
          await new Promise(requestAnimationFrame)
          samples.push(element.checkVisibility({ opacityProperty: true }) && getComputedStyle(element).opacity === "1")
        }
        return samples
      }))
    } finally {
      gate.resolve()
    }
    await expect(panel.getByRole("switch")).toBeChecked()
    expect(await sample.evaluate(stop => stop())).toBe(0)
    await sample.dispose()
    expect(samples).not.toContain(false)
    await expect(panel).toHaveCSS("animation-name", "none")
    await page.unroute(match)
  }
})

test("computer control confirms project-scoped enable and disable through MCP", async ({ page }) => {
  await mockStodexServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  let enabled = false
  let rejectWrite = false
  const save = Promise.withResolvers<void>()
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
    async (route) => {
      const request = route.request()
      const directory = request.headers()["x-stodex-directory"] || new URL(request.url()).searchParams.get("directory")
      expect(decodeURIComponent(directory ?? "")).toBe(fixture.directory)
      await save.promise
      if (rejectWrite) return route.fulfill({ status: 500, json: { message: "Save failed" } })
      enabled = request.postDataJSON().enabled
      return route.fulfill({ json: true })
    },
  )
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: false } }))
  }, fixture.serverKey)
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
  try {
    await expect(toggle).toBeChecked()
    await expect(panel.getByRole("status")).toHaveText("保存中...")
    await expect(panel.locator('[data-slot="switch-control"]')).toHaveCSS("opacity", "1")
    await expect(panel.locator('[data-component="switch"]')).toHaveCSS("opacity", "1")
  } finally {
    save.resolve()
  }
  await expect(panel.getByRole("status")).toHaveAttribute("data-connected", "true")
  await page.getByRole("button", { name: "关闭", exact: true }).click()
  await open()
  await expect(toggle).toBeChecked()
  await toggle.focus()
  await page.keyboard.press("Space")
  await expect(toggle).not.toBeChecked()
  await expect(panel.getByRole("status")).toHaveText("已禁用")
  expect(enabled).toBe(false)
  rejectWrite = true
  await panel.locator('[data-slot="switch-control"]').click()
  await expect(page.getByText(/Save failed|Failed to enable/i).first()).toBeVisible()
  await expect(toggle).not.toBeChecked()
  await expect(panel.getByRole("status")).toHaveText("已禁用")
})
