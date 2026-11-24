import { _electron, expect, test } from "@playwright/test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"

const require = createRequire(import.meta.url)

test("native slideshow pages through a real PowerPoint and Escape keeps its editor open", async ({ request }, info) => {
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  await mkdir(desktop, { recursive: true })
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: ["library-slideshow"] })),
    writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) })),
  ])
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])],
    env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1" },
    timeout: 60_000,
  })
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.setContentSize(1400, 900)
      // Electron can show a hidden window when the document enters fullscreen.
      window.setOpacity(0)
      window.setIgnoreMouseEvents(true)
      window.emit("focus")
    })
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const init = await request.post(`${server.url}/web/workbench/library/initialize`, {
      headers: { authorization }, data: {},
    })
    expect(init.ok(), await init.text()).toBe(true)
    const { directory } = await init.json() as { directory: string }
    const upload = await request.post(`${server.url}/web/workbench/library/files`, {
      headers: { authorization, "x-stodex-directory": directory },
      data: {
        filename: "演示验收.pptx",
        base64: await readFile(new URL("./fixtures/library/交付演示.pptx", import.meta.url), "base64"),
      },
    })
    expect(upload.ok(), await upload.text()).toBe(true)
    await page.locator('[data-action="activity-library"]').click()
    const library = page.locator('.wb-page[data-page="library"]')
    await library.locator(".wb-navigation").getByRole("button", { name: "幻灯片", exact: true }).click()
    await library.locator(".wb-main").getByRole("button", { name: /演示验收/ }).click()

    const canvas = library.locator(".wb-slide-canvas")
    const slide = canvas.locator(":scope > img")
    const objects = canvas.locator(".wb-slide-objects")
    await expect(slide).toHaveAttribute("alt", "1 / 2")
    await library.getByRole("button", { name: "演示", exact: true }).click()
    const fullscreen = () => canvas.evaluate((element) => document.fullscreenElement === element)
    await expect.poll(fullscreen).toBe(true)
    await expect(objects).toBeAttached()
    await expect(objects).toBeHidden()
    await page.keyboard.press("ArrowRight")
    await expect(slide).toHaveAttribute("alt", "2 / 2")
    await expect.poll(async () => decodeURIComponent(await slide.getAttribute("src") ?? ""))
      .toContain("Review the second slide")
    await page.keyboard.press("ArrowLeft")
    await expect(slide).toHaveAttribute("alt", "1 / 2")
    await page.keyboard.press("ArrowRight")
    await expect(slide).toHaveAttribute("alt", "2 / 2")
    await page.keyboard.press("Escape")
    await expect.poll(fullscreen).toBe(false)
    await expect(slide).toHaveAttribute("alt", "2 / 2")
    await expect(objects).toBeVisible()
    await expect(library.locator(".wb-slide-error")).toHaveCount(0)
  } finally {
    await app.close()
  }
})
