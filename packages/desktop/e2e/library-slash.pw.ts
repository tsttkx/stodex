import { _electron, expect, test } from "@playwright/test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)

test("native page slash menu inserts formatting, saves media, and previews a generated visualization", async ({ request }, info) => {
  test.setTimeout(180_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  await mkdir(desktop, { recursive: true })
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: ["library-slash"] })),
    writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) })),
  ])

  const visualizationRequest = "显示一个可以切换状态的面板。"
  const visualizationHtml = [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>验收可视化</title></head><body>',
    '<h1>交互可视化验收</h1><button type="button" onclick="this.textContent=\'已切换\'">切换状态</button>',
    "</body></html>",
  ].join("\n")
  const calls: { messages: { content: string }[]; tools?: unknown[] }[] = []
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const call = JSON.parse(Buffer.concat(chunks).toString("utf8")) as (typeof calls)[number]
    calls.push(call)
    const content = call.messages.some((message) => JSON.stringify(message.content).includes(visualizationRequest))
      ? `\`\`\`html\n${visualizationHtml}\n\`\`\`` : "生成内容待审阅。"
    const event = (delta: object, finish_reason: "stop" | null = null) => `data: ${JSON.stringify({
      id: "page-blocks", object: "chat.completion.chunk", created: 1, model: "page-writer",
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
    const page = await app.firstWindow({ timeout: 60_000 })
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible({ timeout: 60_000 })
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const initialized = await request.post(`${server.url}/web/workbench/library/initialize`, {
      headers: { authorization }, data: {},
    })
    expect(initialized.ok(), await initialized.text()).toBe(true)
    const { directory } = await initialized.json() as { directory: string }
    const headers = { authorization, "x-stodex-directory": directory }
    const title = "行内命令验收页"
    const seeded = await request.put(`${server.url}/web/workbench/item`, {
      headers, data: { title, description: "", data: { kind: "page", content: "" } },
    })
    expect(seeded.ok(), await seeded.text()).toBe(true)
    await page.locator('[data-action="activity-library"]').click()
    const library = page.locator('.wb-page[data-page="library"]')
    const main = library.locator(".wb-main")
    const navigation = library.locator(".wb-navigation")
    await navigation.getByRole("button", { name: "页面", exact: true }).click()
    await main.getByRole("button", { name: title, exact: true }).click()
    const editor = main.locator(".wb-page-content")
    const slashMenu = main.locator('.wb-page-slash-menu[role="menu"]')
    const chooseSlash = async (command: string) => {
      const caret = await editor.evaluate((element) => {
        const selection = window.getSelection()
        return {
          node: selection?.anchorNode?.nodeName,
          offset: selection?.anchorOffset,
          text: selection?.anchorNode?.textContent?.slice(-60),
          collapsed: selection?.isCollapsed,
          documentEnd: element.innerHTML.slice(-350),
        }
      })
      await editor.press("/")
      await expect(slashMenu, `Opening ${command} at ${JSON.stringify(caret)}`).toBeVisible()
      await slashMenu.getByRole("menuitem", { name: command, exact: true }).click()
      await expect(slashMenu).toBeHidden()
    }
    const nextLine = async () => {
      await editor.press("Control+End")
      await editor.press("Enter")
    }
    await test.step("same-content pages have independent inline writing prompts", async () => {
      await editor.click()
      await chooseSlash("用 AI 生成")
      const draft = editor.getByRole("region", { name: "用 AI 生成", exact: true })
      await draft.getByRole("textbox", { name: "您想写什么内容？", exact: true }).fill("这个请求只属于原页面")
      await navigation.getByRole("button", { name: "创建", exact: true }).click()
      await page.getByRole("menuitem", { name: "创建页面", exact: true }).click()
      const pageTitle = main.getByRole("textbox", { name: "标题", exact: true })
      await expect(pageTitle).toHaveValue("无标题页")
      await expect(draft).toHaveCount(0)
      await navigation.getByRole("button", { name: title, exact: true }).click()
      await expect(pageTitle).toHaveValue(title)
      await expect(draft).toHaveCount(0)
    })
    await editor.click()
    await editor.press("/")
    await expect(slashMenu).toHaveRole("menu")
    for (const [group, commands] of [
      ["生成", ["用 AI 生成", "创建可视化"]],
      ["创建", ["页面"]],
      ["媒体", ["图像", "视频", "音频", "文件"]],
      ["基础", ["助手说明", "标题 1", "二级标题", "三级标题", "无序列表", "有序列表", "任务清单", "引用"]],
    ] as const) {
      const section = slashMenu.getByRole("group", { name: group, exact: true })
      for (const command of commands) await expect(section.getByRole("menuitem", { name: command, exact: true })).toBeVisible()
    }
    await editor.press("Escape")
    await expect(slashMenu).toBeHidden()
    for (const [command, selector] of [
      ["标题 1", "h1"], ["二级标题", "h2"], ["三级标题", "h3"],
      ["无序列表", "ul > li"], ["有序列表", "ol > li"], ["任务清单", 'li:has(input[type="checkbox"])'], ["引用", "blockquote"],
    ]) {
      await editor.fill("")
      await chooseSlash(command)
      await page.keyboard.insertText("格式验收文字")
      await expect(editor.locator(selector)).toContainText("格式验收文字")
    }

    await editor.fill("保留原有正文。")
    await expect(main.locator('[role="status"]')).toHaveText("已保存")
    await nextLine()
    await chooseSlash("助手说明")
    const instructions = page.getByRole("dialog", { name: "智能体指令", exact: true })
    await instructions.getByRole("textbox", { name: "要求", exact: true }).fill("在结论前列出证据。")
    await instructions.getByRole("button", { name: "插入内容", exact: true }).click()
    await expect(editor.locator("[data-page-agent-instructions]")).toHaveText("在结论前列出证据。")

    await nextLine()
    await chooseSlash("页面")
    const child = page.getByRole("dialog", { name: "创建子页面", exact: true })
    await child.getByRole("textbox", { name: "标题", exact: true }).fill("行内命令子页")
    await child.getByRole("button", { name: "插入内容", exact: true }).click()
    await expect(editor.getByRole("link", { name: "行内命令子页", exact: true })).toBeVisible()

    await nextLine()
    await chooseSlash("图像")
    await editor.getByRole("button", { name: "添加图片", exact: true }).click()
    await page.getByRole("dialog", { name: "插入图片", exact: true }).locator('input[type="file"]')
      .setInputFiles(fileURLToPath(new URL("./fixtures/library/预览插图.png", import.meta.url)))
    const image = editor.getByRole("img", { name: "预览插图.png", exact: true })
    await expect(image).toHaveAttribute("src", /^data:image\/png;base64,/)
    await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(760)

    await nextLine()
    await chooseSlash("文件")
    await page.getByRole("dialog", { name: "附件", exact: true }).locator('input[type="file"]')
      .setInputFiles({ name: "简单资料.txt", mimeType: "text/plain", buffer: Buffer.from("文件上传验收") })
    await expect(editor.getByRole("link", { name: "简单资料.txt", exact: true })).toBeVisible()

    const audio = editor.locator('audio[data-page-library-media][controls]')
    const video = editor.locator('video[data-page-library-media][controls]')
    for (const media of [
      { command: "音频", label: "上传音频", node: audio, file: {
        name: "验收音频.mp3", mimeType: "audio/mpeg", buffer: await readFile(new URL("../../ui/src/assets/audio/yup-01.mp3", import.meta.url)),
      } },
      { command: "视频", label: "上传视频", node: video, file: {
        name: "验收视频.webm", mimeType: "video/webm", buffer: await readFile(new URL("./fixtures/slash/encoded-video.webm", import.meta.url)),
      } },
    ]) {
      await nextLine()
      await chooseSlash(media.command)
      const upload = page.getByRole("dialog", { name: media.command, exact: true })
      await upload.getByLabel(media.label, { exact: true }).setInputFiles(media.file)
      await expect(upload).toBeHidden()
      await expect(media.node).toHaveAttribute("src", /^blob:/)
      await expect.poll(() => media.node.evaluate((element: HTMLMediaElement) => element.readyState), {
        message: `${media.command} decodes its uploaded media`,
      }).toBeGreaterThan(0)
    }
    await expect(main.locator('[role="status"]')).toHaveText("已保存")
    await page.reload()
    await expect(audio).toHaveAttribute("src", /^blob:/)
    await expect(video).toHaveAttribute("src", /^blob:/)
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.videoWidth)).toBe(16)

    await nextLine()
    await editor.press("/")
    await editor.press("ArrowDown")
    await expect(slashMenu.getByRole("menuitem", { name: "创建可视化", exact: true })).toHaveAttribute("aria-current", "true")
    await editor.press("Enter")
    const anchor = editor.locator(":scope > .wb-page-generate-anchor")
    const generate = anchor.getByRole("region", { name: "创建可视化", exact: true })
    await generate.getByRole("textbox", { name: "您想创建什么可视化？", exact: true }).fill(visualizationRequest)
    await generate.getByRole("button", { name: "生成草稿", exact: true }).click()
    const review = anchor.getByRole("region", { name: "审阅草稿", exact: true })
    await expect(review.getByRole("textbox", { name: "可视化 HTML", exact: true })).toHaveValue(/<!doctype html>[\s\S]*切换状态/)
    const visualization = editor.getByRole("link", { name: "可视化.html", exact: true })
    await expect(visualization).toHaveCount(0)
    await expect(editor).toContainText("保留原有正文。")
    await review.getByRole("button", { name: "应用", exact: true }).click()
    await expect(anchor).toHaveCount(0)
    await expect(visualization).toBeVisible()
    const pane = library.getByRole("complementary", { name: "右侧资料", exact: true })
    const panel = pane.getByRole("tabpanel", { name: "可视化.html", exact: true })
    const html = panel.frameLocator(".web-html-preview > iframe").frameLocator("iframe")
    await expect(html.getByRole("heading", { name: "交互可视化验收", exact: true })).toBeVisible()
    await html.getByRole("button", { name: "切换状态", exact: true }).press("Enter")
    await expect(html.getByRole("button", { name: "已切换", exact: true })).toBeVisible()
    const visualizationID = await visualization.getAttribute("data-page-reference")
    expect(visualizationID).toBeTruthy()
    const savedHtml = await request.get(`${server.url}/web/workbench/item?id=${visualizationID}`, { headers })
    expect(savedHtml.ok(), await savedHtml.text()).toBe(true)
    const savedFile = await savedHtml.json() as { data: { path: string } }
    const bytes = await readFile(resolve(directory, savedFile.data.path), "utf8")
    expect(bytes).toMatch(/^<!doctype html>\n<html lang="zh-CN">/)
    expect(bytes).toContain("切换状态")
    expect(calls).toHaveLength(1)
    expect(calls[0].tools?.length ?? 0).toBe(0)
  } finally {
    await app.close()
    provider.close()
  }
})
