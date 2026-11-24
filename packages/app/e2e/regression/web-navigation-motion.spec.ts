import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { historyMessages, session } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`sidebar disclosures and header menus preserve the conversation with motion ${reducedMotion}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 1000 })
    await page.emulateMedia({ reducedMotion })
    const current = session()
    await mockStodexServer(page.context(), {
      sessions: [current],
      directory: current.directory,
      project: fixture.project,
      provider: fixture.provider,
      pageMessages: () => ({ items: historyMessages(30) }),
    })
    await page.addInitScript((server) => {
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    }, fixture.serverKey)
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${current.id}`)
    const editor = page.locator('[data-component="prompt-input"]')
    await editor.fill("Keep this draft through every animation")
    const timeline = page.locator('[data-component="session-timeline"]')
    const original = await timeline.elementHandle()
    const recent = page.locator('[data-action="history-recent"]')
    const projects = page.locator('[data-action="history-projects"]')
    for (const trigger of [projects, recent]) {
      for (const expanded of [true, false, true, false]) {
        const opened = (await trigger.getAttribute("aria-expanded")) === "true"
        if (opened !== expanded) await trigger.click()
        await expect(trigger).toHaveAttribute("aria-expanded", String(expanded))
        const content = page.locator(trigger === projects ? ".web-history-projects" : ".web-history-recent")
        if (expanded) await expect(content).toBeVisible()
        if (!expanded) {
          await expect(content).toBeHidden()
          await expect(content).toHaveAttribute("inert", "")
        }
      }
    }
    const toggle = page.getByRole("button", { name: "Toggle menu", exact: true })
    const layout = page.locator('[data-component="web-layout"]')
    for (const collapsed of [true, false, true, false]) {
      await toggle.click()
      await expect(layout).toHaveAttribute("data-sidebar-collapsed", String(collapsed))
      await page.locator(".web-main").evaluate(async (element) => {
        await Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => {})))
      })
      await expect(editor).toHaveText("Keep this draft through every animation")
      expect(await timeline.evaluate((element, prior) => element === prior, original)).toBe(true)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
    }
    const header = page.locator('[data-component="web-session-header"]')
    for (const [name, popup] of [
      ["More options", ".web-session-menu"],
      ["Session details", ".web-session-card-popup"],
    ]) {
      const trigger = header.getByRole("button", { name, exact: true })
      const card = page.locator(popup)
      const before = (await timeline.boundingBox())!
      const anchor = (await trigger.boundingBox())!
      await trigger.click()
      await expect(card).toBeVisible()
      await expect(card).toHaveCSS("animation-name", reducedMotion === "reduce" ? "none" : "web-session-pop-in")
      const box = (await card.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.y).toBeGreaterThanOrEqual(anchor.y)
      expect(box.x + box.width).toBeLessThanOrEqual(1440)
      expect((await timeline.boundingBox())!).toEqual(before)
      await page.keyboard.press("Escape")
      await expect(card).toBeHidden()
      await expect(trigger).toBeFocused()
    }
    await header.getByRole("button", { name: "Session details", exact: true }).click()
    const details = page.locator(".web-session-card-popup")
    await details.evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => {})))
    })
    const closing = await details.evaluateHandle((element) => {
      const positions: number[] = []
      let frame = 0
      const sample = () => {
        if (!element.isConnected) return
        if (Number(getComputedStyle(element).opacity) <= 0.01) return
        positions.push(element.getBoundingClientRect().left)
        frame = requestAnimationFrame(sample)
      }
      sample()
      return () => {
        cancelAnimationFrame(frame)
        return positions
      }
    })
    await header.getByRole("button", { name: "Session details", exact: true }).click()
    await expect(details).toBeHidden()
    const positions = await closing.evaluate((stop) => stop())
    expect(Math.max(...positions) - Math.min(...positions), JSON.stringify(positions)).toBeLessThan(1)
    await header.getByRole("button", { name: "Session details", exact: true }).click()
    const project = details.locator(".web-session-card-project")
    if ((await project.getAttribute("aria-expanded")) === "false") await project.click()
    await details.locator('[data-action="session-card-review"]').click()
    await page.getByRole("button", { name: "Collapse workbench", exact: true }).click()
    await header.locator('[data-action="open-workbench-tabs"]').hover()
    const tabs = page.locator(".web-open-tabs-menu")
    await expect(tabs).toBeVisible()
    await expect(tabs).toHaveCSS("animation-name", reducedMotion === "reduce" ? "none" : "web-session-pop-in")
    await expect(tabs.getByRole("button", { name: "Changes", exact: true })).toBeVisible()
    await page.locator('[data-component="prompt-input"]').hover()
    await expect(tabs).toBeHidden()
    await header.getByRole("button", { name: "Session details", exact: true }).click()
    await expect(details).toBeVisible()
    await page.keyboard.press("Escape")
    await editor.fill("/mcp")
    await expect(details).toHaveCount(0)
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    await expect(editor).toBeFocused()
    await expect(page.locator('[data-slash-id="mcp.toggle"]')).toBeVisible()
    await editor.fill("Keep this draft through every animation")
    await expect(editor).toHaveText("Keep this draft through every animation")
  })
}
