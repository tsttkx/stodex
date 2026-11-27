import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { assistantMessage, session, sessionID, textPart, userMessage } from "../performance/timeline-stability/fixture"

for (const newLayoutDesigns of [true, false]) {
  test(`message size updates the transcript and survives reload (new layout: ${newLayoutDesigns})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await mockStodexServer(page, {
      directory: session().directory,
      project: fixture.project,
      provider: fixture.provider,
      sessions: [session()],
      pageMessages: () => ({
        items: [
          userMessage(),
          assistantMessage([
            textPart(
              "prt_font",
              "## Heading\n\nSample paragraph.\n\n- 标程最大实测约 `0.78` 秒\n- 变异测试：`8/8` 全部击杀\n\n| A | B |\n| --- | --- |\n| 1 | 2 |",
            ),
          ]),
        ],
      }),
    })
    await page.addInitScript(
      ({ enabled, server }) => {
        localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
        if (!localStorage.getItem("settings.v3"))
          localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: enabled } }))
        localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
      },
      { enabled: newLayoutDesigns, server: fixture.serverKey },
    )
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const prompt = page.locator('[data-slot="user-message-text"]').first()
    const paragraph = page.getByText("Sample paragraph.", { exact: true })
    const inline = page.locator('[data-component="markdown"] code').filter({ hasText: "0.78" })
    await expect(paragraph).toHaveCSS("font-size", "14px")
    await expect(inline).toHaveCSS("font-size", "14px")
    expect(await inline.evaluate((element) => getComputedStyle(element).fontFamily)).toBe(
      await paragraph.evaluate((element) => getComputedStyle(element).fontFamily),
    )
    async function choose(label: string) {
      await page.locator(".web-rail button").last().click()
      await expect(page.locator('[data-action="settings-new-layout-designs"]')).toHaveCount(0)
      await page.locator('[data-action="settings-message-font-size"]').click()
      await page.getByRole("option", { name: label, exact: true }).click()
      await page.getByRole("dialog").getByText("正文字号", { exact: true }).click()
      await page.getByRole("button", { name: "关闭", exact: true }).click()
      await expect(page.getByRole("dialog")).toHaveCount(0)
    }
    await choose("20 px")
    await expect(prompt).toHaveCSS("font-size", "20px")
    await expect(paragraph).toHaveCSS("font-size", "20px")
    await expect(inline).toHaveCSS("font-size", "20px")
    await expect(page.getByRole("heading", { name: "Heading" })).toHaveCSS("font-size", "22px")
    await expect(page.getByRole("cell", { name: "2", exact: true })).toHaveCSS("font-size", "19px")
    await page.reload()
    await expect(paragraph).toHaveCSS("font-size", "20px")
    await expect(inline).toHaveCSS("font-size", "20px")
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(prompt).toHaveCSS("font-size", "20px")
    await page.setViewportSize({ width: 1440, height: 900 })
    await choose("默认")
    await expect(paragraph).toHaveCSS("font-size", "14px")
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(paragraph).toHaveCSS("font-size", "16px")
    await expect(inline).toHaveCSS("font-size", "16px")
  })
}

for (const colorScheme of ["light", "dark"] as const) {
  for (const width of [1440, 768, 640, 639, 390, 320]) {
    test(`Web settings remain readable and keyboard accessible in ${colorScheme} mode at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 })
      await page.emulateMedia({ colorScheme })
      await mockStodexServer(page, {
        sessions: fixture.sessions,
        directory: fixture.directory,
        project: fixture.project,
        provider: fixture.provider,
        pageMessages: () => ({ items: [] }),
      })
      await page.addInitScript((server) => {
        localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
        localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
      }, fixture.serverKey)
      await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`)
      const editor = page.locator('[data-component="prompt-input"]')
      await expect(async () => {
        await expect(editor).toHaveAttribute("contenteditable", "true")
        await editor.fill("保留会话草稿")
        await expect(editor).toHaveText("保留会话草稿")
      }).toPass({ timeout: 10_000 })
      if (width < 1024) await page.locator('[data-slot="titlebar-v2"] button[aria-expanded]').first().click()
      await page.locator(".web-rail button").last().click()
      const dialog = page.getByRole("dialog", { name: "设置", exact: true })
      await expect(dialog).toBeVisible()
      const content = dialog.locator(".settings-v2-panel[data-selected]")
      await expect(content).toBeVisible()
      await expect
        .poll(() => content.evaluate((element) => element.scrollWidth - element.clientWidth))
        .toBeLessThanOrEqual(1)
      const rows = content.locator('[data-slot="settings-v2-row-copy"]')
      expect(await rows.evaluateAll((elements) => elements.every((element) => element.clientWidth >= 120))).toBe(true)
      const controls = content.locator('[data-slot="settings-v2-row-control"]')
      expect(
        await controls.evaluateAll((elements) =>
          elements.every((element) => element.scrollWidth <= element.clientWidth + 1),
        ),
      ).toBe(true)
      await content.evaluate((element) => element.scrollTo({ top: element.scrollHeight }))
      await expect(rows.last()).toBeInViewport()
      await expect(dialog.getByRole("button", { name: "关闭", exact: true })).toBeInViewport()
      await content.evaluate((element) => element.scrollTo({ top: 0 }))
      await page.screenshot({ path: test.info().outputPath(`settings-${width}-${colorScheme}.png`) })

      const tabs = dialog.getByRole("tab")
      const navigation = dialog.getByRole("tablist")
      if (width < 640) expect((await navigation.boundingBox())!.height).toBeLessThan(80)
      if (width >= 640) {
        const close = await dialog.getByRole("button", { name: "关闭", exact: true }).boundingBox()
        const column = await navigation.boundingBox()
        expect(close!.x).toBeGreaterThan(column!.x + column!.width)
        expect(close!.width).toBeGreaterThanOrEqual(31)
        await expect(dialog.getByRole("heading", { name: "设置", exact: true })).toHaveCSS("font-size", "18px")
        await expect(tabs.first()).toBeInViewport()
      }
      expect(
        await tabs
          .locator('[data-component="icon"]')
          .evaluateAll((icons) => icons.every((icon) => icon.getBoundingClientRect().width <= 24)),
      ).toBe(true)
      await tabs.first().focus()
      await page.keyboard.press(width < 640 ? "ArrowRight" : "ArrowDown")
      await expect(tabs.nth(1)).toBeFocused()
      await page.keyboard.press("Enter")
      await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true")
      await tabs.first().click()
      await expect(content).toBeVisible()
      for (const tab of await tabs.all()) {
        await tab.click()
        await expect(tab).toHaveAttribute("aria-selected", "true")
        await expect(content).toBeVisible()
        await expect
          .poll(() => content.evaluate((element) => element.scrollWidth - element.clientWidth))
          .toBeLessThanOrEqual(1)
        const name = (await tab.textContent())?.trim()
        if (width === 1440 && colorScheme === "light")
          await page.screenshot({ path: test.info().outputPath(`settings-tab-${name}.png`) })
        if (name === "服务器" && width === 320 && colorScheme === "light") {
          await content.getByRole("button", { name: "添加服务器", exact: true }).click()
          const form = page.getByRole("dialog", { name: "添加服务器", exact: true })
          await expect(form.getByLabel("服务器 URL")).toBeInViewport()
          await expect(form.getByRole("button", { name: "取消" })).toBeInViewport()
          await form.getByRole("button", { name: "取消" }).click()
          await expect(content).toBeVisible()
        }
        if (name !== "模型设置") continue
        await content.getByRole("button", { name: "添加供应商", exact: true }).click()
        await expect(content.locator(".model-detail h3")).toHaveText("新供应商")
        await expect(content.getByRole("combobox")).toBeVisible()
        await content.getByRole("button", { name: "添加模型", exact: true }).click()
        const model = page.locator("dialog.model-dialog[open]")
        await expect(model.getByLabel("视频", { exact: true })).toBeVisible()
        await expect(model.getByLabel("PDF", { exact: true })).toHaveCount(0)
        await model.getByRole("button", { name: "取消", exact: true }).click()
      }
      await dialog.getByRole("button", { name: "关闭", exact: true }).click()
      await expect(dialog).toHaveCount(0)
      await expect(editor).toHaveText("保留会话草稿")
      await expect(page).toHaveURL(`/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`)
    })
  }
}

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`settings animate only modal layers and tab changes with motion preference ${reducedMotion}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.emulateMedia({ reducedMotion })
    await mockStodexServer(page, {
      sessions: fixture.sessions,
      directory: fixture.directory,
      project: fixture.project,
      provider: fixture.provider,
      pageMessages: () => ({ items: [] }),
    })
    await page.addInitScript((server) => {
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
    }, fixture.serverKey)
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`)
    const editor = page.locator('[data-component="prompt-input"]')
    await expect(editor).toHaveAttribute("contenteditable", "true")
    await editor.fill("动画验收草稿")
    const before = await editor.boundingBox()
    await page.evaluate(() => {
      document.documentElement.dataset.modalAnimations = ""
      document.addEventListener("animationstart", (event) => {
        document.documentElement.dataset.modalAnimations += ` ${event.animationName}`
      })
    })
    const open = page.locator(".web-rail").getByRole("button", { name: "设置", exact: true })
    const dialog = page.getByRole("dialog", { name: "设置", exact: true })
    await open.click()
    await expect(dialog).toHaveCSS("animation-name", reducedMotion === "reduce" ? "none" : "web-modal-in")
    for (const name of ["快捷键", "模型设置", "通用"]) {
      await dialog.getByRole("tab", { name, exact: true }).click()
      const panel = dialog.getByRole("tabpanel", { name, exact: true })
      await expect(panel).toBeVisible()
      await expect(panel).toHaveCSS("animation-name", reducedMotion === "reduce" ? "none" : "web-settings-panel-in")
      const points = await panel.evaluate(async (element) => {
        const points: { top: number; height: number }[] = []
        const start = performance.now()
        await new Promise<void>((resolve) => {
          const sample = () => {
            const box = element.getBoundingClientRect()
            points.push({ top: box.top, height: box.height })
            if (performance.now() - start >= 200) return resolve()
            requestAnimationFrame(sample)
          }
          sample()
        })
        return points
      })
      for (const key of ["top", "height"] as const)
        expect(
          Math.max(...points.map((point) => point[key])) - Math.min(...points.map((point) => point[key])),
        ).toBeLessThan(1)
    }
    for (const dismiss of ["Escape", "button", "Escape"]) {
      if (dismiss === "button") await dialog.getByRole("button", { name: "关闭", exact: true }).click()
      if (dismiss === "Escape") await page.keyboard.press("Escape")
      await expect(dialog).toHaveCount(0)
      await expect(editor).toHaveText("动画验收草稿")
      await open.click()
      await expect(dialog).toBeVisible()
      await dialog.evaluate(async (element) => {
        await Promise.all(element.getAnimations().map((animation) => animation.finished))
      })
    }
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
    expect((await editor.boundingBox())!.y).toBeCloseTo(before!.y, 0)
    const events = await page.evaluate(() => document.documentElement.dataset.modalAnimations ?? "")
    if (reducedMotion === "reduce") expect(events).not.toMatch(/web-modal|web-settings-panel/)
    if (reducedMotion === "no-preference") {
      expect(events).toContain("web-modal-backdrop-in")
      expect(events).toContain("web-modal-fade-out")
      expect(events).toContain("web-settings-panel-in")
    }
  })
}
