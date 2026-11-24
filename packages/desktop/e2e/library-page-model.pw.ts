import { _electron, expect, test, type ElectronApplication, type Locator } from "@playwright/test"
import { captureLibraryWindow } from "./library-screenshot"
import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { relative, resolve } from "node:path"

const require = createRequire(import.meta.url)

async function checkPendingLayout(app: ElectronApplication, region: Locator, screenshot: string) {
  const status = region.getByRole("status")
  await expect(status).toHaveText("正在生成…")
  const clip = await region.evaluate((element) => {
    element.scrollIntoView({ block: "nearest" })
    const bounds = element.getBoundingClientRect()
    const x = Math.max(0, Math.floor(bounds.left) - 5)
    const y = Math.max(0, Math.floor(bounds.top) - 5)
    return { x, y, width: Math.min(innerWidth - x, Math.ceil(bounds.width) + 10), height: Math.min(innerHeight - y, Math.ceil(bounds.height) + 36) }
  })
  await captureLibraryWindow(app, screenshot, clip)
  const geometry = await status.evaluate((status) => {
    const region = status.closest("section")!
    const form = region.querySelector("form")!
    const prompt = form.querySelector("textarea")!
    const model = form.querySelector("button")!
    const send = form.querySelector("button[type=submit]")!
    const range = document.createRange()
    range.selectNodeContents(status)
    const text = range.getBoundingClientRect()
    const box = form.getBoundingClientRect()
    const controls = [prompt, model, send].map((element) => element.getBoundingClientRect())
    return {
      lines: range.getClientRects().length,
      clearance: box.top - text.bottom,
      contained: controls.every((rect) => rect.left >= box.left && rect.right <= box.right && rect.top >= box.top && rect.bottom <= box.bottom),
      distinct: controls.every((rect, index) => controls.slice(index + 1).every((other) => rect.right <= other.left || rect.bottom <= other.top)),
      overflow: region.scrollWidth - region.clientWidth,
    }
  })
  expect(geometry.lines).toBe(1)
  expect(geometry.clearance).toBeGreaterThanOrEqual(6)
  expect(geometry.contained && geometry.distinct).toBe(true)
  expect(geometry.overflow).toBeLessThanOrEqual(1)
}

test("native page picks a writing model and isolates drafts between the main editor and right-hand pages", async ({ request }, info) => {
  test.setTimeout(210_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  const project = info.outputPath("project")
  const windowID = "library-page-model"
  await Promise.all([mkdir(desktop, { recursive: true }), mkdir(project, { recursive: true })])
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: [windowID] })),
    writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) })),
  ])

  const providerID = "page-qa"
  const defaultModel = "page-unavailable"
  const selectedModel = "page-writer"
  const selectedName = "DeepSeek-V4.1-Flash"
  const modelError = `Model "${defaultModel}" is not available for this group`
  const generated = "春风吹开窗，微光照纸上。"
  const rightDraft = "右栏草稿只属于当前页。"
  const delayedDraft = "旧请求不得写回。"
  const delayedPrompt = "测试切换后的迟到响应"
  const promptText = "给我生成一段青春疼痛文学，风格是校园"
  const calls: { model: string; messages: { content: string }[] }[] = []
  let releaseDelayed: (() => void) | undefined
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const call = JSON.parse(Buffer.concat(chunks).toString("utf8")) as (typeof calls)[number]
    calls.push(call)
    if (call.model !== selectedModel) {
      res.writeHead(403, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: modelError, type: "invalid_request_error", code: "model_not_available" } }))
      return
    }
    const prompt = call.messages.map((message) => message.content).join("\n")
    const delayed = prompt.includes(delayedPrompt)
    if (delayed || prompt.includes(promptText)) await new Promise<void>((release) => { releaseDelayed = release })
    if (res.destroyed) return
    const content = delayed ? delayedDraft : prompt.includes("右栏写作请求") ? rightDraft : generated
    const event = (delta: object, finish_reason: "stop" | null = null) => `data: ${JSON.stringify({
      id: "page-model", object: "chat.completion.chunk", created: 1, model: call.model,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(event({ role: "assistant", content }) + event({}, "stop") + "data: [DONE]\n\n")
  })
  await new Promise<void>((ready) => provider.listen(0, "127.0.0.1", ready))
  const address = provider.address()
  if (!address || typeof address === "string") throw new Error("Could not start the local writing provider")

  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])],
    env: {
      ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1",
      STODEX_CONFIG_CONTENT: JSON.stringify({
        enabled_providers: [providerID], model: `${providerID}/${defaultModel}`,
        provider: { [providerID]: {
          name: "Page QA", npm: "@ai-sdk/openai-compatible",
          options: { apiKey: "local-only", baseURL: `http://127.0.0.1:${address.port}/v1` },
          models: {
            [defaultModel]: { name: "Unavailable writer", limit: { context: 32000, output: 2048 } },
            [selectedModel]: { name: selectedName, limit: { context: 32000, output: 2048 } },
          },
        } },
      }),
    },
    timeout: 60_000,
  }).catch((error) => { provider.close(); throw error })

  try {
    const page = await app.firstWindow()
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible({ timeout: 60_000 })
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const projectHeaders = { authorization, "x-stodex-directory": project }
    const session = await request.post(`${server.url}/session`, {
      headers: projectHeaders, data: { title: "页面模型验收" },
    })
    expect(session.ok(), await session.text()).toBe(true)
    const { id } = await session.json() as { id: string }
    const runtime = await request.post(`${server.url}/api/session/${id}/runtime/open`, { headers: projectHeaders })
    expect(runtime.ok(), await runtime.text()).toBe(true)
    const initialized = await request.post(`${server.url}/web/workbench/library/initialize`, {
      headers: { authorization }, data: {},
    })
    expect(initialized.ok(), await initialized.text()).toBe(true)
    const { directory } = await initialized.json() as { directory: string }
    const headers = { authorization, "x-stodex-directory": directory }
    const title = "页面模型验收页"
    const savedText = "保留原有正文。"
    const longPassage = "操场边的树荫落在长椅上。".repeat(70)
    const seedPage = async (title: string, content: string) => {
      const saved = await request.put(`${server.url}/web/workbench/item`, {
        headers, data: { title, description: "", data: { kind: "page", content } },
      })
      expect(saved.ok(), await saved.text()).toBe(true)
      return await saved.json() as { id: string; revision: string }
    }
    const childTitle = "右栏生成验收页"
    const childText = "保留右栏正文。"
    const otherTitle = "右栏隔离对照页"
    const child = await seedPage(childTitle, childText)
    const other = await seedPage(otherTitle, "对照页原文。")
    await seedPage(title, [savedText, longPassage, ...[{ id: child.id, title: childTitle }, { id: other.id, title: otherTitle }].map((entry) =>
      `<a href="#" data-page-reference="${entry.id}" data-page-reference-kind="page">${entry.title}</a>`
    )].join("\n\n"))
    await page.addInitScript(({ key, route }) => {
      if (window === window.top) localStorage.setItem(key, route)
    }, { key: `stodex.desktop.window.${windowID}.last-active-url`, route: `/server/${Buffer.from("sidecar").toString("base64url")}/session/${id}?activity=library` })
    await page.reload({ waitUntil: "domcontentloaded" })
    const library = page.locator('.wb-page[data-page="library"]')
    const main = library.locator(".wb-main")
    await main.getByRole("button", { name: title, exact: true }).click()
    const editor = main.locator(".wb-page-content")
    await editor.getByText(savedText, { exact: true }).click()
    await editor.press("Control+End")
    await editor.press("Enter")
    await editor.press("/")
    await main.getByRole("menuitem", { name: "用 AI 生成", exact: true }).click()
    const anchor = editor.locator(":scope > .wb-page-generate-anchor")
    const generate = anchor.getByRole("region", { name: "用 AI 生成", exact: true })
    const model = generate.getByRole("button", { name: "选择模型", exact: true })
    const prompt = generate.getByRole("textbox", { name: "您想写什么内容？", exact: true })
    const submit = generate.getByRole("button", { name: "生成草稿", exact: true })
    const send = async (button = submit) => {
      const outgoing = page.waitForRequest((entry) => entry.method() === "POST" &&
        new URL(entry.url()).pathname === "/web/workbench/library/proposal")
      await button.click()
      const sent = await outgoing
      const routedDirectory = new URL(sent.url()).searchParams.get("directory") ??
        decodeURIComponent(sent.headers()["x-stodex-directory"] ?? "")
      expect(routedDirectory).not.toBe("")
      expect(relative(project, routedDirectory)).toBe("")
      return sent.postDataJSON()
    }

    await expect(model).toHaveText("默认模型")
    await prompt.fill(promptText)
    const original = await send()
    expect(original).toMatchObject({ action: "generate", text: promptText })
    expect(original).not.toHaveProperty("model")
    await expect(generate.getByRole("alert")).toContainText(modelError)
    await expect(prompt).toHaveValue(promptText)
    expect(calls.map((call) => call.model)).toEqual([defaultModel])

    await model.click()
    await expect(page.getByRole("menuitemradio", { name: /Unavailable writer/ })).toBeVisible()
    await page.getByRole("menuitemradio", { name: new RegExp(selectedName, "i") }).click()
    await expect(model).toHaveText(selectedName)
    await expect(prompt).toHaveValue(promptText)
    expect(calls.map((call) => call.model)).toEqual([defaultModel])

    expect(await send()).toMatchObject({ action: "generate", text: promptText, model: { providerID, modelID: selectedModel } })
    await expect.poll(() => Boolean(releaseDelayed)).toBe(true)
    await checkPendingLayout(app, generate, info.outputPath("Generation-main.png"))
    releaseDelayed?.()
    releaseDelayed = undefined
    const review = anchor.getByRole("region", { name: "审阅草稿", exact: true })
    await expect(review.getByRole("textbox", { name: "建议内容", exact: true })).toHaveValue(generated)
    expect(calls.map((call) => call.model)).toEqual([defaultModel, selectedModel])
    expect(calls[1].messages.map((message) => message.content).join("\n")).toContain(promptText)
    await expect(editor.getByText(generated, { exact: true })).toHaveCount(0)
    await review.getByRole("button", { name: "应用", exact: true }).click()
    await expect(anchor).toHaveCount(0)
    await expect(editor.getByText(generated, { exact: true })).toBeVisible()
    await editor.press("Escape")
    await expect(main.getByRole("textbox", { name: "标题", exact: true })).toHaveValue(title)
    await expect(editor.getByText(generated, { exact: true })).toBeVisible()

    await test.step("separate the selected passage, request and model actions in the revision dialog", async () => {
      for (const passage of [savedText, longPassage]) {
        await editor.getByText(passage, { exact: true }).evaluate((element, length) => {
          element.scrollIntoView({ block: "center" })
          const range = document.createRange()
          const node = element.firstChild!
          range.setStart(node, 0)
          range.setEnd(node, length)
          const selection = getSelection()!
          selection.removeAllRanges()
          selection.addRange(range)
        }, passage === savedText ? 1 : passage.length)
        await main.getByRole("button", { name: "请求修改", exact: true }).click()
        const dialog = page.getByRole("dialog", { name: "请求修改", exact: true })
        await expect(dialog.getByText("所选原文", { exact: true })).toBeVisible()
        await expect(dialog.locator("blockquote")).toHaveText(passage === savedText ? savedText[0] : passage)
        const requirement = dialog.getByRole("textbox", { name: "要求", exact: true })
        const model = dialog.getByRole("button", { name: "选择模型", exact: true })
        const submit = dialog.getByRole("button", { name: "生成草稿", exact: true })
        await expect(requirement).toBeFocused()
        if (passage === savedText) {
          for (const scheme of ["dark", "light"] as const) {
            await page.emulateMedia({ colorScheme: scheme })
            await expect(page.locator("html")).toHaveAttribute("data-color-scheme", scheme)
            await expect(requirement).toHaveCSS("outline-style", "none")
            await expect(requirement).toHaveCSS("border-top-width", "1px")
            await expect(requirement).toHaveCSS("border-top-color", scheme === "dark" ? "rgb(170, 170, 170)" : "rgb(136, 136, 136)")
          }
          await page.emulateMedia({ forcedColors: "active" })
          await expect(requirement).toHaveCSS("outline-style", "solid")
          await expect(requirement).toHaveCSS("outline-offset", "-1px")
          await page.emulateMedia({ forcedColors: "none" })
        }
        await expect(submit).toBeDisabled()
        await requirement.fill("措辞更简洁")
        await expect(submit).toBeEnabled()
        await expect(model).toHaveText(selectedName)
        const [field, picker, action] = await Promise.all([requirement.boundingBox(), model.boundingBox(), submit.boundingBox()])
        expect(action!.y - field!.y - field!.height).toBeGreaterThanOrEqual(12)
        expect(picker!.x + picker!.width).toBeLessThan(action!.x)
        expect(Math.abs(action!.x + action!.width - field!.x - field!.width)).toBeLessThanOrEqual(2)
        if (passage === longPassage) expect(await dialog.locator("blockquote").evaluate((quote) => quote.scrollHeight > quote.clientHeight)).toBe(true)
        await captureLibraryWindow(app, info.outputPath("Revision-" + (passage === savedText ? "short" : "long") + ".png"))
        await dialog.getByRole("button", { name: "取消", exact: true }).click()
      }
    })

    await test.step("keep right-pane generation with its own page and discard closed requests", async () => {
      const readPage = async (id: string) => {
        const saved = await request.get(`${server.url}/web/workbench/item`, { headers, params: { id } })
        expect(saved.ok(), await saved.text()).toBe(true)
        return await saved.json() as { revision: string; data: { content: string } }
      }
      const pane = library.getByRole("complementary", { name: "右侧资料", exact: true })
      const childLink = editor.getByRole("link", { name: childTitle, exact: true })
      const panel = pane.getByRole("tabpanel", { name: childTitle, exact: true })
      const right = panel.locator(".wb-page-content")
      const closeChild = pane.getByRole("tab", { name: childTitle, exact: true }).locator("..")
        .getByRole("button", { name: "关闭标签页", exact: true })
      const rightReview = panel.getByRole("region", { name: "审阅草稿", exact: true })
      await childLink.click()
      const beginRight = async (text: string) => {
        await right.getByText(childText, { exact: true }).click()
        await right.press("End")
        await right.press("Enter")
        await right.press("/")
        await panel.getByRole("menuitem", { name: "用 AI 生成", exact: true }).click()
        const generation = panel.getByRole("region", { name: "用 AI 生成", exact: true })
        const model = generation.getByRole("button", { name: "选择模型", exact: true })
        if (await model.textContent() !== selectedName) {
          await expect(model).toHaveText("默认模型")
          await model.click()
          await page.getByRole("menuitemradio", { name: new RegExp(selectedName, "i") }).click()
        }
        await generation.getByRole("textbox", { name: "您想写什么内容？", exact: true }).fill(text)
        const sent = await send(generation.getByRole("button", { name: "生成草稿", exact: true }))
        expect(sent).toMatchObject({ title: childTitle, action: "generate", text, model: { providerID, modelID: selectedModel } })
      }

      await beginRight("右栏写作请求，生成后取消")
      await expect(rightReview.getByRole("textbox", { name: "建议内容", exact: true })).toHaveValue(rightDraft)
      await expect(editor).not.toContainText(rightDraft)
      await expect.poll(async () => (await readPage(child.id)).data.content).toBe(childText)
      await rightReview.getByRole("button", { name: "取消", exact: true }).click()
      await expect(rightReview).toHaveCount(0)
      await expect(right).not.toContainText(rightDraft)

      await beginRight("右栏写作请求，生成后应用")
      await expect(rightReview.getByRole("textbox", { name: "建议内容", exact: true })).toHaveValue(rightDraft)
      await rightReview.getByRole("button", { name: "应用", exact: true }).click()
      await expect(right).toContainText(rightDraft)
      await expect.poll(async () => (await readPage(child.id)).data.content).toContain(rightDraft)
      const current = await readPage(child.id)
      await closeChild.click()
      await childLink.click()
      await expect(right).toContainText(rightDraft)

      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(960, 760))
      await beginRight(delayedPrompt + "。请写出午后走廊和操场边发生的故事。".repeat(7))
      await expect.poll(() => Boolean(releaseDelayed)).toBe(true)
      const narrow = panel.getByRole("region", { name: "用 AI 生成", exact: true })
      expect((await narrow.boundingBox())!.width).toBeLessThanOrEqual(360)
      await checkPendingLayout(app, narrow, info.outputPath("Generation-right.png"))
      await editor.getByRole("link", { name: otherTitle, exact: true }).click()
      const otherPanel = pane.getByRole("tabpanel", { name: otherTitle, exact: true })
      await expect(otherPanel).toContainText("对照页原文。")
      await closeChild.click()
      releaseDelayed?.()
      await expect(otherPanel).not.toContainText(delayedDraft)
      await childLink.click()
      await expect(right).toContainText(rightDraft)
      await expect(right).not.toContainText(delayedDraft)
      await expect(rightReview).toHaveCount(0)
      expect((await readPage(child.id)).data.content.split("\n").map((line) => line.trim()).filter(Boolean))
        .toEqual(current.data.content.split("\n").map((line) => line.trim()).filter(Boolean))
      expect((await readPage(other.id)).revision).toBe(other.revision)
      expect(calls).toHaveLength(5)
    })
  } finally {
    releaseDelayed?.()
    await app.close()
    provider.close()
  }
})
