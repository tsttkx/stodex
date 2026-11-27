import { _electron, expect, test } from "@playwright/test"
import { createRequire } from "node:module"
import { mkdir, writeFile } from "node:fs/promises"
import { parse, resolve } from "node:path"

const require = createRequire(import.meta.url)

test("native workspace entries keep their layout through cold loads, repeated switches and project failures", async ({
  request,
}, info) => {
  test.setTimeout(180_000)
  const root = info.outputPath("profile")
  const directory = info.outputPath("project")
  await mkdir(resolve(root, "desktop"), { recursive: true })
  await mkdir(directory, { recursive: true })
  await writeFile(resolve(root, "desktop/stodex.settings"), JSON.stringify({ windowIds: ["workspace-motion"] }))
  await writeFile(
    resolve(root, "desktop/stodex.global.dat"),
    JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }),
  )
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: [
      ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")]),
      "--disable-features=CalculateNativeWinOcclusion",
    ],
    env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1" },
    timeout: 60000,
  })
  const trace = []
  try {
    const page = await app.firstWindow()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const headers = {
      authorization: `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`,
      "x-stodex-directory": directory,
    }
    // A drive root is a legitimate project and must not break the aggregated workflow list.
    const drive = await request.get(`${server.url}/web/workbench?kind=workflow`, {
      headers: { ...headers, "x-stodex-directory": parse(directory).root },
    })
    expect(drive.ok(), await drive.text()).toBe(true)
    const created = await request.post(`${server.url}/session`, {
      headers,
      data: { title: "Workspace motion regression" },
    })
    expect(created.ok()).toBe(true)
    const session = (await created.json()) as { id: string }
    expect((await request.post(`${server.url}/api/session/${session.id}/runtime/open`, { headers })).ok()).toBe(true)
    await page.addInitScript(
      (value) => localStorage.setItem("stodex.desktop.window.workspace-motion.last-active-url", value),
      `/server/${Buffer.from("sidecar").toString("base64url")}/session/${session.id}`,
    )
    await page.reload()
    await expect(page.locator('[data-component="session-timeline"]')).toBeVisible()
    await page.route(url => url.pathname.endsWith("/web/workbench/library/initialize"), async route => {
      await new Promise(resolve => setTimeout(resolve, 300))
      await route.continue()
    })
    await page.route(
      (url) => url.pathname === "/web/workbench" && url.searchParams.get("kind") === "workflow",
      async (route) => {
        const response = await route.fetch()
        await new Promise((resolve) => setTimeout(resolve, 250))
        await route.fulfill({ response })
      },
    )
    for (const [width, reducedMotion] of [
      [1440, "no-preference"],
      [820, "no-preference"],
      [800, "no-preference"],
      [1440, "reduce"],
    ] as const) {
      await app.evaluate(async ({ BrowserWindow }, width) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.webContents.setBackgroundThrottling(false)
        // Chromium throttles animation frames in hidden windows. Measure actual visible frames.
        window.showInactive()
        if (window.isMaximized())
          await new Promise<void>((resolve) => {
            window.once("unmaximize", () => resolve())
            window.unmaximize()
          })
        window.setContentSize(width, 1000)
        window.moveTop()
      }, width)
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
      await page.emulateMedia({ reducedMotion })
      const visited = new Set<string>()
      let previous = "chat"
      if (!trace.length) {
        await page.locator('[data-action="activity-usage"]').click()
        await expect(page.locator(".web-activity-surface h1")).toBeVisible()
        previous = "usage"
      }
      for (const name of ["library", "workflows", "experience", "library", "experience", "workflows"]) {
        if (!(await page.locator(`[data-action="activity-${name}"]`).isVisible()))
          await page.locator(".desktop-toolbar").getByRole("button", { name: "切换侧边栏", exact: true }).click()
        const recording = await page.evaluateHandle((name) => {
          const samples: {
            t: number
            visible: boolean
            viewport: number
            heading?: { x: number; y: number; width: number }
            loading: boolean
            surface?: string
            overflow: number
            layout?: { name: string; x: number; width: number; client: number; scroll: number; gutter: string }[]
          }[] = []
          const done = new Promise<typeof samples>((resolve) => {
            document.querySelector(`[data-action="activity-${name}"]`)!.addEventListener(
              "pointerdown",
              () => {
                const start = performance.now()
                const capture = () => {
                  const root = document.querySelector(`.wb-page[data-page="${name}"]`)
                  const heading = root?.querySelector(".wb-heading h1")
                  const isPainted = (node: Element | null | undefined) =>
                    !!node?.getClientRects().length && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
                  const rect = isPainted(heading) ? heading!.getBoundingClientRect() : undefined
                  const presented = [...document.querySelectorAll(".wb-page .wb-heading h1")].find(isPainted)
                  const chat = document.querySelector('.web-conversation-surface [data-component="session-timeline"]')
                  samples.push({
                    t: performance.now() - start,
                    visible: document.visibilityState === "visible",
                    viewport: innerWidth,
                    heading: rect && { x: rect.x, y: rect.y, width: rect.width },
                    layout: rect
                      ? [
                          heading,
                          heading?.closest(".wb-column"),
                          heading?.closest(".wb-main"),
                          root,
                          document.getElementById("stodex-web-application-surface"),
                          document.querySelector(".web-main"),
                          document.body,
                          document.documentElement,
                        ]
                          .filter((node): node is HTMLElement => node instanceof HTMLElement)
                          .map((node) => ({
                            name: node.id || node.className || node.tagName,
                            x: node.getBoundingClientRect().x,
                            width: node.getBoundingClientRect().width,
                            client: node.clientWidth,
                            scroll: node.scrollWidth,
                            gutter: getComputedStyle(node).scrollbarGutter,
                          }))
                      : undefined,
                    surface: presented?.closest<HTMLElement>(".wb-page")?.dataset.page
                      ?? (isPainted(document.querySelector(".web-activity-surface h1")) ? "usage" : isPainted(chat) ? "chat" : undefined),
                    loading: [...document.querySelectorAll('[data-component="web-application-loading"]')].some(isPainted),
                    overflow: document.documentElement.scrollWidth - innerWidth,
                  })
                  const elapsed = performance.now() - start
                  if ((elapsed < 600 || samples.length < 20) && elapsed < 4000) requestAnimationFrame(capture)
                  else resolve(samples)
                }
                requestAnimationFrame(capture)
              },
              { once: true },
            )
          })
          return { done }
        }, name)
        await page.locator(`[data-action="activity-${name}"]`).click()
        const samples = await recording.evaluate(async (recording) => recording.done)
        await recording.dispose()
        trace.push({ width, reducedMotion, name, samples })
        expect(
          [...new Set(samples.map((sample) => sample.viewport))],
          "the native viewport stayed at the requested width",
        ).toEqual([width])
        const current = page.locator(`.wb-page[data-page="${name}"]`)
        await expect(current.locator(".wb-heading h1")).toBeVisible()
        await expect(page.locator(".wb-page:visible")).toHaveCount(1)
        await expect(current.locator(".wb-error")).toHaveCount(0)
        await expect(current.locator("..")).toHaveCSS("animation-name", "none")
        expect(samples.length, `${width}px ${name} animation frames`).toBeGreaterThan(10)
        // Cover the time before the destination heading first appears as well as its final layout.
        expect(samples.filter(sample => sample.loading || (sample.surface !== previous && sample.surface !== name)),
          `${width}px ${previous} → ${name} exposed an intermediate frame`).toEqual([])
        const first = samples.findIndex(sample => sample.surface === name)
        if (previous === "usage") expect(samples.slice(0, first).some(sample => sample.surface === "usage")).toBe(true)
        expect(first).toBeGreaterThanOrEqual(0)
        expect(samples.slice(first).every(sample => sample.surface === name)).toBe(true)
        expect(Math.max(...samples.map((sample) => sample.overflow))).toBeLessThanOrEqual(1)
        const headings = samples.flatMap((sample) => (sample.heading ? [sample.heading] : []))
        expect(headings.length).toBeGreaterThan(0)
        for (const key of ["x", "y", "width"] as const)
          expect(
            Math.max(...headings.map((heading) => heading[key])) - Math.min(...headings.map((heading) => heading[key])),
            `${width}px ${name} heading ${key}`,
          ).toBeLessThan(1)
        if (width === 1440 && reducedMotion === "no-preference" && !visited.has(name))
          await page.screenshot({ path: info.outputPath(`${name}-verified.png`) })
        visited.add(name)
        previous = name
      }
      if (width === 1440 && reducedMotion === "no-preference") {
        const frames = await page.evaluate(async () => {
          const frames: string[][] = []
          for (const name of ["experience", "library", "workflows", "experience", "library"]) {
            document.querySelector<HTMLButtonElement>(`[data-action="activity-${name}"]`)!.click()
            await new Promise(requestAnimationFrame)
            frames.push([...document.querySelectorAll<HTMLElement>(".wb-page .wb-heading h1")]
              .filter(el => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
              .map(el => el.closest<HTMLElement>(".wb-page")!.dataset.page!))
          }
          return frames
        })
        expect(frames.every(surfaces => surfaces.length === 1), JSON.stringify(frames)).toBe(true)
        await expect(page.locator(".wb-page:visible")).toHaveAttribute("data-page", "library")
      }
      await page.keyboard.press("Escape")
      await expect(page.locator('[data-action="activity-home"]')).toHaveAttribute("aria-pressed", "true")
      await expect(page.locator(".wb-page:visible")).toHaveCount(0)
      await expect(page.locator('[data-component="session-timeline"]')).toBeVisible()
      if (width === 1440 && reducedMotion === "no-preference") {
        const refreshes: string[] = []
        const record = (req: import("@playwright/test").Request) => {
          const url = new URL(req.url())
          if (url.pathname === "/web/workbench") refreshes.push(url.search)
        }
        page.on("request", record)
        await page.evaluate(() => window.dispatchEvent(new Event("focus")))
        await page.waitForTimeout(600)
        page.off("request", record)
        expect(refreshes, "hidden workbench pages must stay idle when chat regains focus").toEqual([])
      }
    }
    const initialized = await request.post(`${server.url}/web/workbench/library/initialize`, { headers, data: {} })
    expect(initialized.ok()).toBe(true)
    const libraryDirectory = (await initialized.json()).directory as string
    const saved = await request.put(`${server.url}/web/workbench/item`, {
      headers: { ...headers, "x-stodex-directory": libraryDirectory },
      data: { title: "导航回归检查", description: "", data: { kind: "page", content: "已保存的页面内容。" } },
    })
    expect(saved.ok(), await saved.text()).toBe(true)
    await page.locator('[data-action="activity-library"]').click()
    const library = page.locator('.wb-page[data-page="library"]')
    const catalog = library.getByRole("table", { name: "资料空间", exact: true })
    await catalog.getByRole("button", { name: "导航回归检查", exact: true }).click()
    await expect(library.getByRole("textbox", { name: "正文", exact: true })).toContainText("已保存的页面内容。")
    await page.locator('[data-action="activity-home"]').click()
    await page.locator('[data-action="activity-library"]').click()
    await expect(library.locator(".wb-heading h1")).toHaveText("全部")
    await catalog.getByRole("button", { name: "导航回归检查", exact: true }).click()
    await expect(library.getByRole("textbox", { name: "正文", exact: true })).toContainText("已保存的页面内容。")
    expect(errors).toEqual([])
  } finally {
    await app.close()
    await writeFile(info.outputPath("workspace-motion-frames.json"), JSON.stringify(trace, null, 2))
  }
})
