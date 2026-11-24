import { _electron, expect, test } from "@playwright/test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)

test("native page persists image and writing blocks, exports Markdown, and opens a Codex task", async ({ request }, info) => {
  test.setTimeout(240_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  await mkdir(desktop, { recursive: true })
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: ["library-page-blocks"] })),
    writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) })),
  ])

  const calls: { messages: { content: string }[]; tools?: unknown[] }[] = []
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    calls.push(JSON.parse(Buffer.concat(chunks).toString("utf8")))
    const event = (delta: object, finish_reason: "stop" | null = null) => `data: ${JSON.stringify({
      id: "page-blocks", object: "chat.completion.chunk", created: 1, model: "page-writer",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(event({ role: "assistant", content: "生成内容待审阅。" }) + event({}, "stop") + "data: [DONE]\n\n")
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
        enabled_providers: ["page-qa"], model: "page-qa/page-writer",
        provider: { "page-qa": {
          name: "Page QA", npm: "@ai-sdk/openai-compatible",
          options: { apiKey: "local-only", baseURL: `http://127.0.0.1:${address.port}/v1` },
          models: { "page-writer": { name: "Page writer", limit: { context: 32000, output: 2048 } } },
        } },
      }),
    },
    timeout: 60_000,
  }).catch((error) => { provider.close(); throw error })

  try {
    const page = await app.firstWindow()
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const initialized = await request.post(`${server.url}/web/workbench/library/initialize`, {
      headers: { authorization }, data: {},
    })
    expect(initialized.ok(), await initialized.text()).toBe(true)
    const { directory } = await initialized.json() as { directory: string }
    const headers = { authorization, "x-stodex-directory": directory }
    const title = "页面块验收"
    const emphasis = "重要说明"
    const task = "核对项目准备情况"
    const guidance = "先引用页内证据，随后给出结论。"
    const created = await request.put(`${server.url}/web/workbench/item`, { headers, data: {
      title, description: "", data: { kind: "page", content: emphasis },
    } })
    expect(created.ok(), await created.text()).toBe(true)
    const { id } = await created.json() as { id: string }

    const openLibrary = page.locator('[data-action="activity-library"]')
    await openLibrary.click()
    const library = page.locator('.wb-page[data-page="library"]')
    const main = library.locator(".wb-main")
    await library.locator(".wb-navigation").getByRole("button", { name: "页面", exact: true }).click()
    await main.getByRole("button", { name: new RegExp(title) }).click()
    const editor = main.locator(".wb-page-content")
    const toolbar = main.getByRole("group", { name: "页面编辑工具", exact: true })
    const openInsert = toolbar.getByRole("button", { name: "插入内容", exact: true })
    const insert = async (name: string) => {
      await openInsert.click()
      await page.getByRole("menuitem", { name, exact: true }).click()
    }
    const endOfPage = async () => {
      await editor.getByText(emphasis, { exact: true }).click()
      await editor.press("Control+End")
    }
    const insertTextBlock = async (name: string, text: string) => {
      await endOfPage()
      await insert(name)
      const dialog = page.getByRole("dialog", { name, exact: true })
      await dialog.getByRole("textbox", { name: "要求", exact: true }).fill(text)
      await dialog.getByRole("button", { name: "插入内容", exact: true }).click()
      await expect(dialog).toBeHidden()
    }

    await editor.getByText(emphasis, { exact: true }).click()
    await editor.press("Control+Home")
    await editor.press("Shift+End")
    await insert("突出显示")
    await expect(editor.locator("mark")).toHaveText(emphasis)
    await endOfPage()
    await insert("分隔线")
    await expect(editor.locator("hr")).toBeVisible()

    await insertTextBlock("Codex 任务", task)
    await expect(editor.locator('[data-page-prompt="task"]')).toHaveText(task)
    await insertTextBlock("智能体指令", guidance)
    await expect(editor.locator("[data-page-agent-instructions]")).toHaveText(guidance)

    await endOfPage()
    await toolbar.getByRole("button", { name: "插入图片", exact: true }).click()
    await editor.getByRole("button", { name: "添加图片", exact: true }).click()
    const imageDialog = page.getByRole("dialog", { name: "插入图片", exact: true })
    await imageDialog.locator('input[type="file"]').setInputFiles(fileURLToPath(new URL("./fixtures/library/预览插图.png", import.meta.url)))
    await expect(imageDialog).toBeHidden()
    const image = editor.getByRole("img", { name: "预览插图.png", exact: true })
    await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(760)
    await expect(main.locator('[role="status"]')).toHaveText("已保存")

    const response = await request.get(`${server.url}/web/workbench/item?id=${id}`, { headers })
    expect(response.ok(), await response.text()).toBe(true)
    const stored = await response.json() as { revision: string; data: { content: string } }
    expect(stored.data.content).toContain('data-page-library-image=')
    expect(stored.data.content).not.toContain("blob:")
    const download = info.outputPath("page-blocks.md")
    await app.evaluate(({ BrowserWindow }, path) => {
      BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_event, item) => item.setSavePath(path))
    }, download)
    await main.getByRole("button", { name: "资料操作", exact: true }).click()
    await page.getByRole("menuitem", { name: "下载 Markdown", exact: true }).click()
    const original = await readFile(new URL("./fixtures/library/预览插图.png", import.meta.url), "base64")
    await expect.poll(async () => (await readFile(download, "utf8").catch(() => "")).includes(original)).toBe(true)
    const exported = await readFile(download, "utf8")
    const embedded = 'data:image/png;base64,' + original
    expect(exported).toBe(stored.data.content.replace(
      /<img\b[^>]*data-page-library-image[^>]*>/,
      `<img alt="预览插图.png" src="${embedded}">`,
    ))
    const width = await page.evaluate(async (src) => {
      const image = new Image()
      image.src = src
      await image.decode()
      return image.naturalWidth
    }, embedded)
    expect(width).toBe(760)

    await page.reload()
    await expect(editor.locator("mark")).toHaveText(emphasis)
    await expect(editor.locator("hr")).toBeVisible()
    await expect(editor.locator("[data-page-agent-instructions]")).toHaveText(guidance)
    await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(760)

    await test.step("open and cancel the inline AI prompt and its uncommitted draft", async () => {
      const anchor = editor.locator(":scope > .wb-page-generate-anchor")
      const generate = anchor.getByRole("region", { name: "用 AI 生成", exact: true })
      const prompt = generate.getByRole("textbox", { name: "您想写什么内容？", exact: true })
      const submit = generate.getByRole("button", { name: "生成草稿", exact: true })
      await endOfPage()
      await insert("用 AI 生成")
      await expect(generate).toBeVisible()
      await expect(page.getByRole("dialog", { name: "用 AI 生成", exact: true })).toHaveCount(0)
      await expect(submit).toBeDisabled()
      await prompt.fill("这个请求应被取消")
      await generate.getByRole("button", { name: "取消", exact: true }).click()
      await expect(anchor).toHaveCount(0)
      expect(calls).toHaveLength(0)

      await endOfPage()
      await insert("用 AI 生成")
      await prompt.fill("生成简短说明")
      await submit.click()
      const review = anchor.getByRole("region", { name: "审阅草稿", exact: true })
      await expect(review.getByRole("textbox", { name: "建议内容", exact: true })).toHaveValue("生成内容待审阅。")
      expect(calls).toHaveLength(1)
      expect(calls[0].tools?.length ?? 0).toBe(0)
      expect(calls[0].messages.map((message) => message.content).join("\n")).toContain(JSON.stringify({ writingGuidance: guidance }).slice(1, -1))
      await review.getByRole("button", { name: "取消", exact: true }).click()
      await expect(anchor).toHaveCount(0)
      await expect(editor.getByText("生成内容待审阅。", { exact: true })).toHaveCount(0)
      await expect(editor.locator("mark")).toHaveText(emphasis)
      const unchanged = await request.get(`${server.url}/web/workbench/item?id=${id}`, { headers })
      expect(unchanged.ok(), await unchanged.text()).toBe(true)
      expect(await unchanged.json()).toMatchObject({ revision: stored.revision, data: { content: stored.data.content } })
    })

    await test.step("restore a real page version and recover the saved page from trash", async () => {
      const menu = main.getByRole("button", { name: "资料操作", exact: true })
      const changed = "第二版新增的正文。"
      await endOfPage()
      await editor.press("Enter")
      await page.keyboard.insertText(changed)
      await expect(main.locator('[role="status"]')).toHaveText("已保存")
      await menu.click()
      await page.getByRole("menuitem", { name: "版本历史记录", exact: true }).click()
      const history = library.getByRole("complementary", { name: "版本历史记录", exact: true })
      const preview = library.locator(".wb-history-preview")
      const current = history.getByRole("button", { name: /当前版本/ })
      const restore = history.getByRole("button", { name: "恢复此版本", exact: true })
      await expect(current).toHaveAttribute("aria-pressed", "true")
      await expect(restore).toBeDisabled()
      await expect(editor).toContainText(changed)
      await history.getByRole("button", { name: /已保存版本|初始版本/ }).first().click()
      await expect(preview).toBeVisible()
      await expect(preview).not.toContainText(changed)
      await restore.click()
      const confirmation = page.getByRole("dialog", { name: "恢复此版本？", exact: true })
      await confirmation.getByRole("button", { name: "恢复此版本", exact: true }).click()
      await expect(confirmation).toBeHidden()
      await expect(current).toHaveAttribute("aria-pressed", "true")
      await expect(preview).toBeHidden()
      await history.getByRole("button", { name: "关闭", exact: true }).click()
      await expect(editor).not.toContainText(changed)
      await expect(editor.getByRole("link", { name: task, exact: true })).toBeVisible()

      await menu.click()
      await page.getByRole("menuitem", { name: "添加到收藏夹", exact: true }).click()
      await menu.click()
      await page.getByRole("menuitem", { name: "移入回收站", exact: true }).click()
      const trash = page.getByRole("dialog", { name: "移入回收站", exact: true })
      await trash.getByRole("button", { name: "移入回收站", exact: true }).click()
      const navigation = library.locator(".wb-navigation")
      await navigation.getByRole("button", { name: "回收站", exact: true }).click()
      const trashed = library.locator(".wb-library-rows li").filter({ hasText: title })
      await trashed.getByRole("button", { name: "恢复到资料空间", exact: true }).click()
      await expect(trashed).toHaveCount(0)
      await navigation.getByRole("button", { name: "收藏", exact: true }).click()
      await main.getByRole("button", { name: new RegExp(title) }).click()
      await expect(editor.locator("mark")).toHaveText(emphasis)
      await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(760)
    })

    await test.step("inserts a checklist through the slash menu on a new blank page", async () => {
      const navigation = library.locator(".wb-navigation")
      await navigation.getByRole("button", { name: "创建", exact: true }).click()
      await page.getByRole("menuitem", { name: "创建页面", exact: true }).click()
      await main.getByRole("textbox", { name: "标题", exact: true }).fill("待办验收页")
      await editor.click()
      await editor.press("/")
      await page.getByRole("menuitem", { name: "任务清单", exact: true }).click()
      await expect(editor.getByRole("checkbox")).toBeVisible()
      await page.keyboard.insertText("第一件待办")
      await expect(editor.locator("li")).toContainText("第一件待办")
      await navigation.getByRole("button", { name: "页面", exact: true }).click()
      await main.getByRole("button", { name: new RegExp(title) }).click()
    })

    await editor.getByRole("link", { name: task, exact: true }).click()
    await expect(page.locator('[data-component="prompt-workspace-context"]')).toContainText(title)
    await expect(page.locator('[data-component="prompt-input"]')).toContainText(task)
    expect(calls).toHaveLength(1)
  } finally {
    await app.close()
    provider.close()
  }
})
