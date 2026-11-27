import { _electron, expect, test } from "@playwright/test"
import { createRequire } from "node:module"
import { createServer } from "node:http"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { captureLibraryWindow } from "./library-screenshot"

const require = createRequire(import.meta.url)

test("create a plugin in a real chat, install it, use all contributions and uninstall it", async ({ request }, info) => {
  test.setTimeout(330_000)
  const root = info.outputPath("profile")
  const home = resolve(root, "home")
  await Promise.all([mkdir(home, { recursive: true }), mkdir(resolve(root, "desktop"), { recursive: true })])
  await writeFile(resolve(root, "desktop/stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }))
  const plugin = { id: "notes-qa", name: "会议笔记助手", description: "核对日期并整理会议笔记" }
  const resources = [
    { kind: "skill", name: "check", description: "核对会议日期", content: "使用日期核对规则 QA-SKILL-452。" },
    { kind: "prompt", name: "brief", description: "生成会议摘要", content: "QA-PROMPT-813 归纳会议 $ARGUMENTS" },
    { kind: "agent", name: "review", description: "独立复核会议记录", content: "你是会议记录审阅员。角色标记 QA-AGENT-627。" },
  ]
  const create = "帮我创建一个会议笔记插件，里面要有核对日期的技能、摘要提示词、独立审阅记录的子智能体。"
  const extend = "给刚才的会议笔记助手再加一个提取行动项的提示词。"
  const useSkill = "请使用会议笔记助手的日期核对技能。"
  const useAgent = "请让会议笔记助手的审阅员独立核对记录。"
  const calls: { id: string; name: string; turn: string; output?: string }[] = []
  const observed = new Set<string>()
  const errors: string[] = []
  let count = 0
  const provider = createServer(async (req, res) => {
    try {
      if (++count > 45) throw new Error("Unexpected number of model requests")
      const buffers: Buffer[] = []
      for await (const chunk of req) buffers.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(buffers).toString()) as {
        tools?: { function: { name: string; parameters?: { properties?: Record<string, unknown> } } }[]
        messages: { role: string; content: unknown; tool_call_id?: string }[]
      }
      for (const message of body.messages) {
        const call = message.role === "tool" && calls.find((item) => item.id === message.tool_call_id)
        if (call) call.output = JSON.stringify(message.content)
      }
      const user = JSON.stringify(body.messages.findLast((item) => item.role === "user")?.content ?? "")
      const system = body.messages.filter((item) => ["system", "developer"].includes(item.role)).map((item) => JSON.stringify(item.content)).join("\n")
      const functions = (body.tools ?? []).map((tool) => tool.function)
      const child = system.includes("QA-AGENT-627") && user.includes("复核本次笔记")
      const notification = user.includes("子任务复核完成") && user.includes("task-notification")
      const turn = !functions.length && !child ? "" : child ? "child" : notification ? "notification" : user.includes(create) ? "create"
        : user.includes(extend) ? "extend" : user.includes(useSkill) ? "skill" : user.includes(useAgent) ? "agent"
        : user.includes("QA-ACTION-729") && user.includes("交付计划") ? "actions"
        : user.includes("QA-PROMPT-813") && user.includes("春季发布会") ? "prompt" : ""
      if (turn) observed.add(turn)
      const publishing = turn === "create" || turn === "extend"
      const names = publishing ? ["publish_plugin"] : turn === "skill" ? ["skill", "Skill"] : turn === "agent" ? ["Agent", "task", "Task"] : []
      const leaf = functions.find((tool) => names.includes(tool.name))
      const result = calls.find((item) => item.turn === turn && names.includes(item.name) && item.output)
      const expected = publishing ? plugin.id : turn === "skill" ? "QA-SKILL-452" : "子任务复核完成"
      const background = turn === "agent" && result?.output?.includes("Async agent launched successfully")
      if (result && !background && !result.output?.includes(expected)) throw new Error("Unexpected " + turn + " result: " + result.output?.slice(0, 480))
      const id = "call_" + crypto.randomUUID()
      const next = !result && names.length ? leaf?.name ?? "ToolSearch" : undefined
      if (next === "ToolSearch" && (!functions.some((tool) => tool.name === next) || calls.some((call) => call.turn === turn && call.name === next)))
        throw new Error("Missing chat tool " + names[0] + " in " + functions.map((item) => item.name).join(","))
      const args = next === "ToolSearch" ? { query: "select:" + names[0] } : turn === "create" ? { ...plugin, resources }
        : turn === "extend" ? { ...plugin, resources: [{ kind: "prompt", name: "actions", description: "提取行动项", content: "QA-ACTION-729 提取 $ARGUMENTS" }] }
        : turn === "agent" ? { description: "独立复核", prompt: "请复核本次笔记", subagent_type: "notes-qa:review" }
        : leaf?.parameters?.properties?.skill ? { skill: "notes-qa:check" } : { name: "notes-qa:check" }
      const answer = turn === "create" ? "已发布会议笔记助手。" : turn === "skill" ? "日期核对规则已执行。"
        : turn === "extend" ? "已加入行动项提示词。" : turn === "actions" ? "已提取交付计划的行动项。"
        : turn === "prompt" ? "已整理春季发布会摘要。" : turn === "child" ? "子任务复核完成" : background ? "已交给独立审阅员。"
        : turn === "agent" || notification ? "独立审阅员已完成核对。" : "会议笔记"
      const event = (delta: object, finish_reason: string | null = null) => "data: " + JSON.stringify({
        id, object: "chat.completion.chunk", created: 1, model: "market", choices: [{ index: 0, delta, finish_reason }],
      }) + "\n\n"
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(event({ role: "assistant" }))
      if (next) {
        calls.push({ id, name: next, turn })
        res.write(event({ tool_calls: [{ index: 0, id, type: "function", function: { name: next, arguments: JSON.stringify(args) } }] }))
      } else res.write(event({ content: answer }))
      res.end(event({}, next ? "tool_calls" : "stop") + "data: [DONE]\n\n")
    } catch (error) {
      errors.push(String(error))
      res.writeHead(400).end(JSON.stringify({ error: { message: String(error) } }))
    }
  })
  await new Promise<void>((done) => provider.listen(0, "127.0.0.1", done))
  const address = provider.address()
  if (!address || typeof address === "string") throw new Error("No local provider address")
  const config = { model: "qa/market", small_model: "qa/market", enabled_providers: ["qa"], permission: { "*": "allow" },
    provider: { qa: { name: "Local QA", npm: "@ai-sdk/openai-compatible",
      options: { apiKey: "local-test", baseURL: "http://127.0.0.1:" + address.port + "/v1" },
      models: { market: { name: "Marketplace QA", tool_call: true, limit: { context: 120000, output: 4096 } } } } } }
  const executablePath = process.env.STODEX_ELECTRON_EXECUTABLE
  const app = await _electron.launch({
    executablePath: executablePath ?? require("electron"), cwd: home,
    args: [...(executablePath ? [] : [resolve(".")]), "--disable-features=CalculateNativeWinOcclusion"],
    env: { ...process.env, HOME: home, USERPROFILE: home, STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1", STODEX_TEST_ONBOARDING: "1",
      STODEX_DISABLE_MODELS_FETCH: "1", STODEX_CONFIG_CONTENT: JSON.stringify(config), npm_config_cache: resolve(root, "npm-cache") },
    timeout: 60_000,
  }).catch((error) => { provider.close(); throw error })
  try {
    const page = await app.firstWindow()
    page.on("pageerror", (error) => errors.push(error.message))
    const rail = page.locator('[data-action="activity-plugins"]')
    const market = page.locator('[data-component="plugin-market"]')
    const editor = page.locator('[data-component="prompt-input"][contenteditable="true"]:visible')
    const send = page.locator('[data-action="prompt-submit"]:visible')
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const headers = { authorization: "Basic " + Buffer.from(server.username + ":" + server.password).toString("base64"), "x-stodex-directory": encodeURIComponent(home) }
    const runtime = async () => (await Promise.all(["command", "skill", "agent"].map(async (kind) => {
      const response = await request.get(server.url + "/" + kind, { headers })
      expect(response.ok()).toBe(true)
      return (await response.json() as { name: string }[]).map((item) => item.name).filter((name) => name.startsWith(plugin.id + ":"))
    }))).flat()
    const submit = async (message: string, answer: string) => {
      await editor.fill(message)
      await send.click()
      const completed = page.locator('[data-component="session-timeline"]').getByText(answer, { exact: true })
      await expect(async () => {
        if (errors.length) throw new Error(errors.join("\n"))
        const allow = page.getByRole("button", { name: "允许一次", exact: true })
        if (await allow.isVisible()) await allow.click()
        await expect(completed).toBeVisible({ timeout: 800 })
      }).toPass({ timeout: 55_000 })
      await expect(send).not.toHaveAttribute("data-stopping", "true")
    }
    await expect(editor).toBeVisible()
    await submit(create, "已发布会议笔记助手。")
    expect(calls.find((call) => call.name === "publish_plugin")?.output).toContain(plugin.id)
    await rail.click()
    await market.getByRole("button", { name: "个人", exact: true }).click()
    const row = market.locator(".market-row").filter({ hasText: plugin.name })
    await row.locator(".market-summary").click()
    const detail = market.getByRole("article")
    for (const [group, name] of [["skills", "notes-qa:check"], ["prompts", "/notes-qa:brief"], ["agents", "notes-qa:review"]])
      await expect(detail.locator('[data-contribution="' + group + '"]')).toContainText(name)
    expect(await runtime()).toEqual([])
    await captureLibraryWindow(app, info.outputPath("chat-created-plugin.png"))
    await detail.getByRole("button", { name: "安装", exact: true }).click()
    await expect(detail.getByRole("button", { name: "移除" })).toBeEnabled({ timeout: 60_000 })
    await expect.poll(runtime).toEqual(expect.arrayContaining(["notes-qa:brief", "notes-qa:check", "notes-qa:review"]))
    await page.locator('[data-action="activity-home"]').click()
    await submit(useSkill, "日期核对规则已执行。")
    await submit("/notes-qa:brief 春季发布会", "已整理春季发布会摘要。")
    await submit(extend, "已加入行动项提示词。")
    await submit("/notes-qa:actions 交付计划", "已提取交付计划的行动项。")
    await submit(useAgent, "独立审阅员已完成核对。")
    expect([...observed]).toEqual(expect.arrayContaining(["create", "extend", "actions", "skill", "prompt", "child", "agent"]))
    await rail.click()
    await market.getByRole("button", { name: "个人", exact: true }).click()
    await row.locator(".market-summary").click()
    await detail.getByRole("button", { name: "移除" }).click()
    await expect(detail.getByRole("button", { name: "安装", exact: true })).toBeEnabled()
    await expect.poll(runtime).toEqual([])
    await page.reload()
    await page.locator('[data-action="activity-home"]').click()
    await rail.click()
    await market.getByRole("button", { name: "个人", exact: true }).click()
    await row.locator(".market-summary").click()
    await expect(detail.getByRole("heading", { name: plugin.name, exact: true })).toBeVisible()
    await detail.getByRole("button", { name: "从个人列表删除" }).click()
    await market.getByRole("button", { name: "个人", exact: true }).click()
    await expect(row).toHaveCount(0)
    await market.getByRole("button", { name: "添加", exact: true }).click()
    await page.getByRole("menuitem", { name: "创建插件" }).click()
    await expect(editor).toHaveText("帮我创建一个个人插件，功能是")
    expect(errors).toEqual([])
  } finally {
    await writeFile(info.outputPath("chat-plugin-results.json"), JSON.stringify({ observed: [...observed], calls, errors }, null, 2))
    await app.close().finally(() => provider.close())
  }
})

test("open the marketplace from Home and manage a real plugin without a session", async ({ request }, info) => {
  test.setTimeout(process.env.STODEX_TEST_PUBLIC_PLUGIN === "1" ? 600_000 : 360_000)
  const root = info.outputPath("profile")
  const home = resolve(root, "home")
  const source = resolve(home, "plugins", "示例 #1")
  await Promise.all([mkdir(resolve(root, "desktop"), { recursive: true }), mkdir(source, { recursive: true })])
  await writeFile(resolve(root, "desktop/stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }))
  await writeFile(resolve(source, "package.json"), JSON.stringify({ name: "marketplace-acceptance", type: "module", main: "index.js", author: { name: "QA Studio" }, version: "0.2.1" }))
  await writeFile(resolve(source, "index.js"), "export const plugin = async () => ({})\n")
  await Promise.all(["skills/release-check", "commands", "agents"].map((path) => mkdir(resolve(source, path), { recursive: true })))
  await Promise.all([
    [".mcp.json", JSON.stringify({ mcpServers: { "release-notes": { type: "http", url: "https://example.invalid/notes" } } })],
    ["skills/release-check/SKILL.md", "---\nname: release-check\ndescription: 核对发行清单。\n---\n"],
    ["commands/changelog.md", "---\ndescription: 整理版本说明。\n---\n"],
    ["agents/notes-reviewer.md", "---\nmode: subagent\ndescription: 审阅变更说明。\n---\n"],
    ["agents/primary.md", "---\nmode: primary\n---\n"],
  ].map(([file, text]) => writeFile(resolve(source, file), text)))
  const executablePath = process.env.STODEX_ELECTRON_EXECUTABLE
  const app = await _electron.launch({
    executablePath: executablePath ?? require("electron"),
    cwd: home,
    args: [...(executablePath ? [] : [resolve(".")]), "--disable-features=CalculateNativeWinOcclusion"],
    env: {
      ...process.env, HOME: home, USERPROFILE: home, npm_config_cache: resolve(root, "npm-cache"),
      STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1",
    },
    timeout: 60_000,
  })
  const errors: string[] = []
  const requests: string[] = []
  try {
    const page = await app.firstWindow()
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("response", (response) => {
      const path = new URL(response.url()).pathname
      if (path === "/plugin" || path.startsWith("/plugin/")) requests.push(response.status() + " " + path)
    })
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.webContents.setBackgroundThrottling(false)
      window.setContentSize(1280, 900)
    })
    const rail = page.locator(".web-rail")
    const entry = rail.locator('[data-action="activity-plugins"]')
    await expect(entry).toBeEnabled()
    await expect(rail.locator('[data-action="activity-tasks"]')).toHaveCount(0)
    await entry.click()
    const market = page.locator('[data-component="plugin-market"]')
    await expect(market.getByRole("heading", { name: "插件广场", exact: true })).toBeVisible()
    await expect(market.locator('[data-plugin-id="skill:computer-control"] .market-summary')).toBeVisible()
    await market.locator('[data-plugin-id="builtin:browser-control"] .market-summary').click()
    const sheet = market.getByRole("dialog")
    const detail = market.getByRole("article")
    const checkCentered = async () => {
      const layout = await detail.evaluate((article) => {
        const panel = article.parentElement!.getBoundingClientRect()
        const body = article.getBoundingClientRect()
        const title = article.querySelector("h1")!.getBoundingClientRect()
        const install = article.querySelector(".market-detail-action")!.getBoundingClientRect()
        return {
          width: body.width, left: body.left - panel.left, right: panel.right - body.right,
          leftOffsets: [...article.querySelectorAll(".market-detail-hero > .market-tile, h1, .market-detail-intro, .market-detail-section")]
            .map((element) => Math.abs(element.getBoundingClientRect().left - body.left)),
          installRight: Math.abs(install.right - body.right),
          sameLine: title.top < install.bottom && install.top < title.bottom,
        }
      })
      expect(layout.width).toBeLessThanOrEqual(848)
      expect(Math.max(Math.abs(layout.left - layout.right), ...layout.leftOffsets, layout.installRight)).toBeLessThanOrEqual(1)
      expect(layout.sameLine).toBe(true)
      console.log("Plugin detail layout in CSS pixels", layout)
    }
    await expect(detail.getByRole("heading", { name: "浏览器控制" })).toBeVisible()
    await expect(detail).toContainText("会话侧栏 › ＋ › 浏览器")
    await expect(detail.getByRole("button", { name: /安装|移除/ })).toHaveCount(0)
    await page.keyboard.press("Escape")
    await expect(market.locator('[data-plugin-id="skill:customize-stodex"], [data-plugin-id="skill:ultracode"]')).toHaveCount(0)
    await expect(market.locator('[data-group="claude"],[data-group="zcode"],[data-group="openai"]')).toHaveCount(0)
    const group = market.locator('[data-group="stodex"]')
    await expect(group.locator('[data-plugin-id="market:stodex/video-agent-kit"]')).toBeVisible()
    const grid = group.locator(".market-grid")
    expect(await grid.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length)).toBe(2)
    await market.evaluate((element) => { element.scrollTop = 0 })
    await captureLibraryWindow(app, info.outputPath("marketplace-wide.png"))
    await market.getByRole("searchbox").fill("Video Agent Kit")
    const plan = market.locator('[data-plugin-id="market:stodex/video-agent-kit"] .market-summary')
    await plan.click()
    for (const [key, count] of [["mcp", 2], ["commands", 2], ["skills", 14], ["agents", 7]] as const) {
      await expect(detail.locator(`[data-contribution="${key}"] li`)).toHaveCount(count)
    }
    await checkCentered()
    await captureLibraryWindow(app, info.outputPath("marketplace-detail.png"))
    await market.getByRole("button", { name: "返回插件广场" }).click()
    await expect(plan).toBeFocused()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(750, 850))
    await expect.poll(() => grid.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length)).toBe(1)
    expect(await market.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    await market.evaluate((element) => { element.scrollTop = 0 })
    await captureLibraryWindow(app, info.outputPath("marketplace-narrow.png"))
    await plan.click()
    expect(await detail.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    await checkCentered()
    await captureLibraryWindow(app, info.outputPath("marketplace-detail-narrow.png"))
    await market.getByRole("button", { name: "返回插件广场" }).click()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 900))
    const search = market.getByRole("searchbox")
    await search.fill("控制")
    await expect(market.locator(".market-row")).toHaveCount(2)
    await captureLibraryWindow(app, info.outputPath("marketplace-controls.png"))
    await search.fill("Video Agent Kit")
    await expect(market.locator('[data-plugin-id="market:stodex/video-agent-kit"]')).toBeVisible()
    await search.fill("no such plugin qyz")
    await expect(market.getByText("没有找到匹配的插件")).toBeVisible()
    await market.getByRole("button", { name: "清除搜索" }).click()
    await market.getByRole("button", { name: "市场源" }).click()
    await expect(sheet.getByRole("radio", { name: "所有项目" })).toBeChecked()
    await sheet.getByRole("button", { name: "导入已有插件" }).click()
    await sheet.getByRole("textbox", { name: "名称", exact: true }).fill("本地验收插件")
    await sheet.getByRole("textbox", { name: /软件包名或本地路径/ }).fill(source)
    await sheet.getByRole("textbox", { name: /简介/ }).fill("插件广场安装验收")
    await sheet.getByRole("button", { name: "导入", exact: true }).click()
    const personal = market.locator(".market-row").filter({ hasText: "本地验收插件" })
    await personal.locator(".market-summary").click()
    for (const [group, name] of [["mcp", "release-notes"], ["skills", "release-check"], ["commands", "changelog"], ["agents", "notes-reviewer"]]) {
      const rows = detail.locator(`[data-contribution="${group}"] li`)
      await expect(rows).toHaveCount(1)
      await expect(rows).toContainText(name)
    }
    await expect(detail.getByText("QA Studio")).toBeVisible()
    await expect(detail.getByText("0.2.1")).toBeVisible()
    expect(requests).toContain("200 /plugin/details")
    expect(await detail.locator("[data-contribution]").evaluateAll((sections) =>
      sections.map((section) => section.getAttribute("data-contribution")),
    )).toEqual(["mcp", "skills", "commands", "agents"])
    await captureLibraryWindow(app, info.outputPath("marketplace-contributions.png"))
    await detail.getByRole("button", { name: "安装", exact: true }).click()
    await expect(detail.locator(".market-install-state")).toBeVisible()
    await market.getByRole("button", { name: "返回插件广场" }).click()
    await expect(personal.locator(".market-summary")).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const headers = {
      authorization: "Basic " + Buffer.from(server.username + ":" + server.password).toString("base64"),
      "x-stodex-directory": encodeURIComponent(home),
    }
    const configured = async () => {
      // In a fresh profile, listing runtime errors can resolve the plugin SDK from npm.
      const response = await request.get(server.url + "/plugin", { headers, timeout: 240_000 })
      expect(response.ok()).toBe(true)
      const data = await response.json()
      expect(data.errors).toEqual([])
      return data.entries as { spec: string; source: string; scope: string; options?: { marketplace?: string } }[]
    }
    const configuredSource = (await configured()).find((item) => item.spec === pathToFileURL(source).href)
    expect(configuredSource?.scope).toBe("global")
    expect(await readFile(configuredSource!.source, "utf8")).toContain(pathToFileURL(source).href)
    await page.reload()
    if (!(await market.isVisible())) await entry.click()
    await market.getByRole("button", { name: "个人", exact: true }).click()
    await personal.locator(".market-summary").click()
    await detail.getByRole("button", { name: "移除", exact: true }).click()
    await expect(detail.getByRole("button", { name: "安装", exact: true })).toBeEnabled()
    expect((await configured()).some((entry) => entry.spec === configuredSource!.spec)).toBe(false)
    await detail.getByRole("button", { name: "从个人列表删除" }).click()
    await expect(personal).toHaveCount(0)
    await market.getByRole("button", { name: "Stodex", exact: true }).click()
    if (process.env.STODEX_TEST_PUBLIC_PLUGIN === "1") {
      const pkg = "market:stodex/video-agent-kit"
      await market.getByRole("searchbox").fill("Video Agent Kit")
      const row = market.locator(`[data-plugin-id="${pkg}"]`)
      await row.locator(".market-summary").click()
      const started = performance.now()
      const [response] = await Promise.all([
        page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/plugin/install", { timeout: 420_000 }),
        detail.getByRole("button", { name: "安装", exact: true }).click(),
      ])
      await writeFile(info.outputPath("public-install.json"), JSON.stringify({ pkg, status: response.status(), coldInstallMs: Math.round(performance.now() - started) }))
      expect(response.ok()).toBe(true)
      await expect(detail.locator(".market-install-state")).toBeVisible()
      expect((await configured()).some((entry) => entry.options?.marketplace === pkg)).toBe(true)
      await detail.getByRole("button", { name: "移除", exact: true }).click()
      await expect(detail.getByRole("button", { name: "安装", exact: true })).toBeEnabled()
      expect((await configured()).some((entry) => entry.options?.marketplace === pkg)).toBe(false)
      await page.keyboard.press("Escape")
      await market.getByRole("searchbox").fill("")
    }
    await market.locator('[data-plugin-id="skill:computer-control"] .market-summary').click()
    await expect(detail.locator('[data-contribution="mcp"] li')).toHaveCount(1)
    await expect(detail.locator('[data-contribution="skills"] li')).toHaveCount(1)
    await detail.getByRole("button", { name: "预览操控效果" }).click()
    await expect(sheet.locator(".market-demo-cursor")).toBeVisible()
    await sheet.getByRole("button", { name: "接管控制" }).click()
    await expect(sheet.locator(".market-demo-cursor")).toHaveCount(0)
    await expect(sheet.getByRole("status")).toHaveText("你已接管")
    await page.keyboard.press("Escape")
    await detail.getByRole("button", { name: "打开设置" }).click()
    await expect(page.locator('[data-component="settings-computer-control"]')).toBeVisible()
    await page.keyboard.press("Escape")
    await rail.locator('[data-action="activity-home"]').click()
    await expect(market).toHaveCount(0)
    expect(errors).toEqual([])
  } catch (error) {
    const page = app.windows()[0]
    if (page && !page.isClosed()) {
      const market = page.locator('[data-component="plugin-market"]')
      if (await market.isVisible()) {
        await writeFile(info.outputPath("market-state.txt"), [page.url(), ...requests, ...errors, (await market.innerText()).slice(0, 4000)].join("\n"))
        await captureLibraryWindow(app, info.outputPath("market-error.png")).catch(() => {})
      }
    }
    throw error
  } finally {
    await app.close()
  }
})
