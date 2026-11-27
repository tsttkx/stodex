import { _electron, expect, test } from "@playwright/test"
import { createRequire } from "node:module"
import { execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { mkdir, stat, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

const require = createRequire(import.meta.url)

test("opens saved conversations while the project list is visible", async ({ request }, info) => {
  test.setTimeout(150_000)
  const root = info.outputPath("profile")
  const projects = Array.from({ length: 16 }, (_, index) => ({
    worktree: info.outputPath("project-" + String(index + 1).padStart(2, "0")),
    expanded: false,
  }))
  await Promise.all(projects.map((project) => mkdir(project.worktree, { recursive: true })))
  execFileSync("git", ["init", "--quiet", projects[0].worktree])
  execFileSync("git", ["-C", projects[0].worktree, "-c", "user.name=Stodex QA", "-c", "user.email=qa@localhost",
    "commit", "--quiet", "--allow-empty", "-m", "Fixture"])
  execFileSync("git", ["-C", projects[0].worktree, "remote", "add", "origin", "https://example.test/demo/sidebar-project.git"])
  await mkdir(resolve(root, "desktop"), { recursive: true })
  await writeFile(resolve(root, "desktop/stodex.settings"), JSON.stringify({ windowIds: ["project-session-load"] }))
  await writeFile(resolve(root, "desktop/stodex.global.dat"), JSON.stringify({
    language: JSON.stringify({ locale: "en" }),
    server: JSON.stringify({ projects: { local: projects } }),
  }))
  const provider = createServer(async (req, res) => {
    for await (const _ of req) { /* Consume the prompt body. */ }
    const event = (delta: object, finish_reason: "stop" | null = null) => "data: " + JSON.stringify({
      id: "project-load-reply", object: "chat.completion.chunk", created: 1, model: "local-ui",
      choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n"
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(event({ role: "assistant", content: "Saved conversation response." }) + event({}, "stop") + "data: [DONE]\n\n")
  })
  await new Promise<void>((ready) => provider.listen(0, "127.0.0.1", ready))
  const address = provider.address()
  if (!address || typeof address === "string") throw new Error("Failed to start the local fixture provider")
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])],
    cwd: projects[0].worktree,
    env: {
      ...process.env,
      STODEX_TEST_ONBOARDING: "1",
      STODEX_TEST_ROOT: root,
      STODEX_CONFIG_CONTENT: JSON.stringify({
        enabled_providers: ["ui"],
        model: "ui/local-ui",
        small_model: "ui/local-ui",
        provider: {
          ui: {
            name: "Local UI",
            npm: "@ai-sdk/openai-compatible",
            options: { apiKey: "local-only", baseURL: `http://127.0.0.1:${address.port}/v1` },
            models: { "local-ui": { name: "Local UI", limit: { context: 64000, output: 2048 } } },
          },
        },
      }),
    },
  }).catch((error) => { provider.close(); throw error })
  try {
    const page = await app.firstWindow()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 920))
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const port = new URL(server.url!).port
    const headers = {
      authorization: `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`,
      "x-stodex-directory": projects[0].worktree,
    }
    const chats: string[] = []
    for (let i = 0; i < 4; i++) {
      const created = await request.post(server.url + "/session", { headers, data: { title: `Saved chat ${i}` } })
      expect(created.ok()).toBe(true)
      const id = (await created.json()).id as string
      const sent = await request.post(`${server.url}/api/session/${id}/prompt`, {
        headers, data: { prompt: { text: `Local benchmark prompt ${i}` } },
      })
      expect(sent.ok()).toBe(true)
      chats.push(id)
    }
    const last = chats[0]
    await expect.poll(async () => {
      const persisted = await Promise.all(chats.map(async (id) => {
        const messages = await request.get(`${server.url}/api/session/${id}/message?limit=10`, { headers })
        return (await messages.text()).includes("Saved conversation response.")
      }))
      return persisted.every(Boolean)
    }).toBe(true)
    const route = `/server/${Buffer.from("sidecar").toString("base64url")}/session/${last}`
    await page.evaluate((route) => localStorage.setItem("stodex.desktop.window.project-session-load.last-active-url", route), route)
    const sidebar = page.locator('[data-action="history-projects"]')
    const backgroundDirectories = new Set(projects.slice(1).map((project) => project.worktree.replaceAll("\\", "/").toLowerCase()))
    const paths = new Set<string>()
    const messageReads: { chat: number; api: string; start: number; duration: number; waiting: number }[] = []
    page.on("requestfinished", (req) => {
      const url = new URL(req.url())
      const match = /^(\/api)?\/session\/([^/]+)\/message$/.exec(url.pathname)
      const chat = match ? chats.indexOf(match[2]) : -1
      if (url.port !== port || chat < 0) return
      const timing = req.timing()
      messageReads.push({ chat, api: match?.[1] ? "projected" : "legacy", start: timing.startTime,
        duration: timing.responseEnd, waiting: timing.responseStart })
    })
    page.on("request", (req) => {
      const url = new URL(req.url())
      if (url.port !== port || url.pathname !== "/path") return
      const path = decodeURIComponent(url.searchParams.get("directory") ?? req.headers()["x-stodex-directory"] ?? "")
        .replaceAll("\\", "/").toLowerCase()
      if (backgroundDirectories.has(path)) paths.add(path)
    })
    await page.reload()
    const timeline = page.locator('[data-component="session-timeline"]')
    await expect(timeline.getByText("Local benchmark prompt 0", { exact: true })).toBeVisible()
    await expect(page.locator('[data-component="prompt-input"]')).toBeEditable()
    const recent = page.locator(".web-history-recent")
    const chat = (index: number) => recent.locator(`a[data-session-id="${chats[index]}"]`)
    await expect(chat(3)).toBeVisible()
    if ((await sidebar.getAttribute("aria-expanded")) !== "true") await sidebar.click()
    await expect(page.locator(".web-history-directory")).toHaveCount(projects.length)
    const measurements = []
    const hoverMs = Number(process.env.STODEX_DESKTOP_HOVER_MS ?? 0)
    for (const index of [1, 2, 3, 1]) {
      const link = chat(index)
      const name = (await link.innerText()).trim()
      if (hoverMs > 0) {
        const priorTitle = await page.title()
        await link.hover()
        await page.waitForTimeout(hoverMs)
        expect(await page.title()).toBe(priorTitle)
      }
      const timing = await page.evaluateHandle(({ name, index }) => {
        const result = { clicked: 0, title: 0, body: 0, input: 0 }
        let started: number | undefined
        let frame = 0
        function sample() {
          if (started === undefined) return
          const elapsed = performance.now() - started
          if (!result.title && document.title.includes(name))
            result.title = elapsed
          const timeline = document.querySelector('[data-component="session-timeline"]')
          if (!result.body && timeline?.textContent?.includes(`Local benchmark prompt ${index}`))
            result.body = elapsed
          if (!result.input && result.title && document.querySelector('[data-component="prompt-input"][contenteditable="true"]'))
            result.input = elapsed
          if (!result.title || !result.body || !result.input) frame = requestAnimationFrame(sample)
        }
        window.addEventListener("click", () => {
          started = performance.now()
          result.clicked = performance.timeOrigin + started
          frame = requestAnimationFrame(sample)
        }, { capture: true, once: true })
        return () => { cancelAnimationFrame(frame); return result }
      }, { name, index })
      await link.click()
      await expect(page.locator('[data-component="session-timeline"]').getByText(`Local benchmark prompt ${index}`, { exact: true })).toBeVisible()
      await expect(page.locator('[data-component="prompt-input"]')).toBeEditable()
      await page.evaluate(() => new Promise(requestAnimationFrame))
      measurements.push(await timing.evaluate((stop) => stop()))
      await timing.dispose()
    }
    const result = { measurements, backgroundPathRequests: paths.size, hoverMs }
    await writeFile(info.outputPath("session-loading.json"), JSON.stringify(result, null, 2))
    await writeFile(info.outputPath("message-requests.json"), JSON.stringify(messageReads, null, 2))
    console.log("SESSION_LOAD", JSON.stringify(result))
    expect(measurements.every((sample) => sample.body > 0 && sample.title > 0 && sample.input > 0)).toBe(true)
    if (process.env.STODEX_DESKTOP_MEASURE_ONLY === "1") return
    expect.soft(paths.size).toBe(0)

    const directory = projects[0].worktree.replaceAll("\\", "/").toLowerCase()
    const first = page.locator(`.web-history-directory[data-directory="${directory}"]`)
    const folder = first.locator(".web-history-directory-toggle")
    const menu = first.locator('[data-action="history-directory-menu"]')
    const newChat = first.locator('[data-action="history-directory-new"]')
    const options = page.locator(".web-project-menu").getByRole("menuitem")
    await test.step("inspect project metadata and both controls at the minimum sidebar width", async () => {
      const resize = page.locator(".web-navigation > .web-column-resize")
      await resize.press("Home")
      await expect(resize).toHaveAttribute("aria-valuenow", (await resize.getAttribute("aria-valuemin"))!)
      await resize.evaluate((element) => (element as HTMLElement).blur())
      await folder.hover()
      const details = page.locator(".web-project-details")
      await expect(details).toBeVisible()
      await expect(details.getByText("4 chats", { exact: true })).toBeVisible()
      await expect(details.getByText("demo/sidebar-project", { exact: true })).toBeVisible()
      await expect(details.getByText(projects[0].worktree, { exact: true })).toBeVisible()
      const sidebarBounds = (await page.locator(".web-navigation").boundingBox())!
      expect.soft((await details.boundingBox())!.x).toBeGreaterThanOrEqual(sidebarBounds.x + sidebarBounds.width)
      await page.screenshot({ path: info.outputPath("project-details.png") })
      const bounds = await first.locator(".web-history-directory-heading").boundingBox()
      const actions = await Promise.all([menu.boundingBox(), newChat.boundingBox()])
      for (const action of actions) {
        expect(action!.x).toBeGreaterThan(bounds!.x)
        expect(action!.x + action!.width).toBeLessThanOrEqual(bounds!.x + bounds!.width)
        expect(await page.evaluate(({ x, y }) =>
          document.elementFromPoint(x, y)?.closest("button")?.hasAttribute("data-action"),
          { x: action!.x + action!.width / 2, y: action!.y + action!.height / 2 },
        )).toBe(true)
      }
      await page.keyboard.press("Escape")
      await expect(details).toHaveCount(0)
      await folder.press("F2")
      await expect(details.getByRole("button", { name: "Pin", exact: true })).toBeFocused()
      await page.keyboard.press("Escape")
      await expect(folder).toBeFocused()
      await menu.click()
      await page.screenshot({ path: info.outputPath("project-menu.png") })
      await expect(options).toHaveText(["Pin", "Edit", "Section", "Reveal in File Explorer", "Archive chats", "Remove project"])
      await options.filter({ hasText: /^Edit$/ }).click()
      const edit = page.getByRole("dialog", { name: "Edit project" })
      await edit.getByRole("textbox", { name: "Name", exact: true }).fill("Sidebar acceptance")
      await edit.getByRole("button", { name: "Save", exact: true }).click()
      await expect(folder).toHaveText("Sidebar acceptance")
      await newChat.click()
      await expect(page.locator(".web-welcome h1")).toContainText("Sidebar acceptance")
      await expect(page.locator('[data-component="prompt-input"]')).toBeEditable()
      const saved = await request.get(server.url + "/experimental/session?hasConversation=true", { headers })
      expect((await saved.json()).filter((item: { id: string }) => chats.includes(item.id))).toHaveLength(4)
    })
    if (process.platform === "win32") {
      await test.step("open the project in Windows Explorer", async () => {
        const probe = await app.evaluateHandle(({ shell }) => {
          const open = shell.openPath
          const calls: { path: string; error: string }[] = []
          shell.openPath = async (path) => {
            const error = await open(path)
            calls.push({ path, error })
            return error
          }
          return calls
        })
        await menu.click()
        await options.filter({ hasText: /^Reveal in File Explorer$/ }).click()
        await expect.poll(() => probe.jsonValue()).toEqual([{ path: projects[0].worktree, error: "" }])
        await probe.dispose()
      })
    }
    await test.step("pin and move a project into a section", async () => {
      const other = page.locator(".web-history-directory").nth(1)
      const otherMenu = other.locator('[data-action="history-directory-menu"]')
      const otherName = await other.getAttribute("data-directory")
      await otherMenu.click()
      await options.filter({ hasText: /^Pin$/ }).click()
      await expect(page.locator(".web-history-directory").first()).toHaveAttribute("data-directory", otherName!)
      const pinned = page.locator(".web-history-directory").first()
      await pinned.locator('[data-action="history-directory-menu"]').click()
      await options.filter({ hasText: /^Unpin$/ }).click()
      await expect(page.locator(".web-history-directory").first()).toHaveAttribute("data-directory", directory)
      await menu.click()
      await options.filter({ hasText: /^Section$/ }).press("ArrowRight")
      await options.filter({ hasText: /^New section$/ }).click()
      const section = page.getByRole("dialog", { name: "New section" })
      await section.getByRole("textbox", { name: "Section name" }).fill("QA section")
      await section.getByRole("button", { name: "Save", exact: true }).click()
      await expect(page.locator(".web-history-section")).toHaveText("QA section")
      await expect(first.locator("xpath=preceding-sibling::*[1]")).toHaveText("QA section")
      await page.reload()
      await expect(sidebar).toBeVisible()
      if ((await sidebar.getAttribute("aria-expanded")) !== "true") await sidebar.click()
      await expect(first.locator("xpath=preceding-sibling::*[1]")).toHaveText("QA section")
    })
    await test.step("archive test chats and remove the project from the sidebar", async () => {
      await menu.click()
      await options.filter({ hasText: /^Archive chats$/ }).click()
      const archive = page.getByRole("dialog", { name: "Archive chats" })
      await archive.getByRole("button", { name: "Cancel", exact: true }).click()
      await menu.click()
      await options.filter({ hasText: /^Archive chats$/ }).click()
      await archive.getByRole("button", { name: "Archive", exact: true }).click()
      await expect(archive).toHaveCount(0)
      const data = await Promise.all(chats.map((id) => request.get(server.url + "/session/" + id, { headers })))
      for (const session of data) expect((await session.json()).time.archived).toBeGreaterThan(0)
      await menu.click()
      await options.filter({ hasText: /^Remove project$/ }).click()
      await expect(first).toHaveCount(0)
      expect((await stat(projects[0].worktree)).isDirectory()).toBe(true)
    })
    expect(errors).toEqual([])
  } finally {
    await app.close()
    provider.close()
  }
})
