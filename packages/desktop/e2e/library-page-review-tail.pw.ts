import { _electron, expect, test } from "@playwright/test"
import { mkdir, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"

const require = createRequire(import.meta.url)

test("native page restores history, reopens nested comments, and keeps sidebar destinations stable", async ({ request }, info) => {
  test.setTimeout(240_000)
  const root = info.outputPath("profile")
  const project = info.outputPath("project")
  const desktop = resolve(root, "desktop")
  const windowID = "library-page-review-tail"
  await Promise.all([mkdir(desktop, { recursive: true }), mkdir(project, { recursive: true })])
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: [windowID] })),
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
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    const visible = await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.setContentSize(1569, 861)
      window.emit("focus")
      return window.isVisible()
    })
    expect(visible).toBe(false)
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const session = await request.post(`${server.url}/session`, {
      headers: { authorization, "x-stodex-directory": project }, data: { title: "资料空间验收" },
    })
    expect(session.ok(), await session.text()).toBe(true)
    const { id } = await session.json() as { id: string }
    const runtime = await request.post(`${server.url}/api/session/${id}/runtime/open`, {
      headers: { authorization, "x-stodex-directory": project },
    })
    expect(runtime.ok(), await runtime.text()).toBe(true)
    const init = await request.post(`${server.url}/web/workbench/library/initialize`, { headers: { authorization }, data: {} })
    expect(init.ok(), await init.text()).toBe(true)
    const { directory } = await init.json() as { directory: string }
    const title = "历史版本验收"
    const parent = await request.put(`${server.url}/web/workbench/item`, {
      headers: { authorization, "x-stodex-directory": directory },
      data: { title, description: "", data: { kind: "page", content: "第一版" } },
    })
    expect(parent.ok(), await parent.text()).toBe(true)
    const parentID = (await parent.json() as { id: string }).id
    await page.addInitScript(({ key, route }) => {
      if (window === window.top) localStorage.setItem(key, route)
    }, { key: `stodex.desktop.window.${windowID}.last-active-url`, route: `/server/${Buffer.from("sidecar").toString("base64url")}/session/${id}?activity=library` })
    await page.reload({ waitUntil: "domcontentloaded" })
    const library = page.locator('.wb-page[data-page="library"]')
    const navigation = library.locator(".wb-navigation")
    const editor = library.getByLabel("正文", { exact: true })
    const actions = library.getByRole("button", { name: "资料操作", exact: true })
    const saved = library.locator('.wb-detail-toolbar [role="status"]')
    await library.locator(".wb-main").getByRole("button", { name: title, exact: true }).click()
    await expect(editor).toHaveText("第一版")

    await test.step("restore a real version and keep its new revision", async () => {
      await editor.fill("第二版")
      await expect(saved).toHaveText("已保存")
      await actions.click()
      await page.getByRole("menuitem", { name: "版本历史记录", exact: true }).click()
      const history = library.getByRole("complementary", { name: "版本历史记录", exact: true })
      const versions = history.getByRole("button", { name: /当前版本|已保存版本|初始版本/ })
      const restore = history.getByRole("button", { name: "恢复此版本", exact: true })
      await expect(versions).toHaveCount(2)
      await expect(restore).toBeDisabled()
      await history.getByRole("button", { name: /已保存版本|初始版本/ }).click()
      await expect(library.locator(".wb-history-preview")).toContainText("第一版")
      await restore.click()
      await page.getByRole("dialog", { name: "恢复此版本？", exact: true })
        .getByRole("button", { name: "恢复此版本", exact: true }).click()
      await expect(versions).toHaveCount(3)
      await history.getByRole("button", { name: "关闭", exact: true }).click()
      await expect(editor).toHaveText("第一版")
    })

    await test.step("navigate a child page and reopen a comment on selected text", async () => {
      await actions.click()
      await page.getByRole("menuitem", { name: "创建子页面", exact: true }).click()
      const childTitle = library.getByLabel("标题", { exact: true })
      await expect(childTitle).toHaveValue("无标题页")
      await childTitle.click()
      await childTitle.fill("子页面验收")
      await expect(library.getByRole("heading", { name: "子页面验收", exact: true })).toBeVisible()
      await expect(saved).toHaveText("已保存")
      const childID = await page.evaluate((key) => {
        const route = localStorage.getItem(key)
        return route ? new URL(route, location.href).searchParams.get("workbenchItem") : null
      }, `stodex.desktop.window.${windowID}.last-active-url`)
      expect(childID).toMatch(/^wsi_/)
      const child = await request.get(`${server.url}/web/workbench/item`, {
        headers: { authorization, "x-stodex-directory": directory }, params: { id: childID! },
      })
      expect(child.ok(), await child.text()).toBe(true)
      expect(await child.json()).toMatchObject({ title: "子页面验收", parentID })
      const parentPage = navigation.getByRole("button", { name: title, exact: true })
      const childPage = navigation.getByRole("button", { name: "子页面验收", exact: true })
      await parentPage.click()
      await expect(childPage).toBeVisible()
      await expect(library.getByText("子页面", { exact: true })).toHaveCount(0)
      await childPage.click()
      const quote = "要评论的文字"
      const note = "检查这段文字的来源"
      await editor.fill(`保留的文字 ${quote}`)
      await editor.press("Control+End")
      for (const _ of quote) await page.keyboard.press("Shift+ArrowLeft")
      await library.getByRole("group", { name: "文字格式", exact: true })
        .getByRole("button", { name: "评论", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "添加评论", exact: true })
      const text = dialog.getByRole("textbox", { name: "评论", exact: true })
      await text.fill(note)
      await dialog.getByRole("button", { name: "保存", exact: true }).click()
      await expect(dialog).toBeHidden()
      await expect(saved).toHaveText("已保存")
      const mark = editor.locator("[data-page-comment]")
      await expect(mark).toHaveText(quote)
      await parentPage.click()
      await childPage.click()
      await expect(mark).toHaveText(quote)
      await mark.dblclick()
      await expect(text).toHaveValue(note)
      await page.keyboard.press("Escape")
      await expect(dialog).toBeHidden()
    })

    await test.step("sidebar destinations keep their positions during entry", async () => {
      const routes = [
        ["activity-workflows", '.wb-page[data-page="workflows"] h1'],
        ["activity-experience", '.wb-page[data-page="experience"] h1'],
        ["activity-library", '.wb-page[data-page="library"] h1'],
        ["activity-plugins", '[data-component="plugin-market"] h1'],
        ["activity-usage", '.activity-page[data-page="usage"] h1'],
        ["activity-settings", ".settings-v2-page"],
        ["agent-manager", '[data-component="web-agent-manager"]'],
        ["activity-home", ".web-conversation-surface"],
      ] as const
      for (const [action, selector] of routes) {
        const recorder = await page.evaluateHandle((selector) => {
          const samples: { x: number; y: number; width: number }[] = []
          const timer = setInterval(() => {
            const element = document.querySelector(selector)
            if (element && getComputedStyle(element).visibility !== "hidden" && !element.closest("[inert]")) {
              const rect = element.getBoundingClientRect()
              if (rect.width > 0 && rect.height > 0) samples.push({ x: rect.x, y: rect.y, width: rect.width })
            }
          }, 16)
          return { samples, stop: () => clearInterval(timer) }
        }, selector)
        await page.locator(`[data-action="${action}"]`).click()
        await expect(page.locator(selector).first()).toBeVisible()
        await expect.poll(() => recorder.evaluate((probe) => probe.samples.length), { message: action }).toBeGreaterThan(3)
        const samples = await recorder.evaluate((probe) => { probe.stop(); return probe.samples })
        await recorder.dispose()
        for (const key of ["x", "y", "width"] as const) {
          const values = samples.map((sample) => sample[key])
          expect.soft(Math.max(...values) - Math.min(...values), `${action} ${key}`).toBeLessThanOrEqual(1)
        }
      }
    })
    expect(errors).toEqual([])
  } finally {
    await app.close()
  }
})
