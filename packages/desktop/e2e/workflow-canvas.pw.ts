import { _electron, expect, test } from "@playwright/test"
import { createRequire } from "node:module"
import { captureLibraryWindow } from "./library-screenshot"
import { once } from "node:events"
import { mkdir, writeFile } from "node:fs/promises"
import http from "node:http"
import { resolve } from "node:path"
import type { WorkbenchItem } from "../../sdk/js/src/v2/gen/types.gen"

const require = createRequire(import.meta.url)

test("Windows client pans, zooms, and runs branches and configured HTTP nodes", async ({ request }, info) => {
  test.setTimeout(360_000)
  const root = info.outputPath("profile")
  const directory = info.outputPath("project")
  const windowID = "desktop-workflow-canvas"
  await mkdir(resolve(root, "desktop"), { recursive: true })
  await mkdir(directory, { recursive: true })
  await writeFile(resolve(root, "desktop/stodex.settings"), JSON.stringify({ windowIds: [windowID] }))
  await writeFile(
    resolve(root, "desktop/stodex.global.dat"),
    JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }),
  )
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [process.env.STODEX_ELECTRON_APP ?? resolve(".")])],
    cwd: directory,
    env: {
      ...process.env,
      STODEX_TEST_ONBOARDING: "1",
      STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1",
      STODEX_CONFIG_CONTENT: JSON.stringify({
        enabled_providers: ["openai"],
        model: "openai/gpt-4o-mini",
        provider: { openai: { options: { apiKey: "workflow-test-only", baseURL: "http://127.0.0.1:1/v1" } } },
      }),
    },
    timeout: 60_000,
  })
  const received: Array<{ body: unknown; method?: string; profile?: string }> = []
  const receiver = http.createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    received.push({
      body: JSON.parse(Buffer.concat(chunks).toString()),
      method: request.method,
      profile: request.headers["x-case"]?.toString(),
    })
    response.setHeader("content-type", "application/json")
    response.end('{"accepted":"本地服务收到请求"}')
  })
  try {
    receiver.listen(0, "127.0.0.1")
    await once(receiver, "listening")
    const address = receiver.address()
    if (address === null || typeof address === "string") throw new Error("HTTP fixture did not listen on TCP")
    const endpoint = `http://127.0.0.1:${address.port}/orders`
    const page = await app.firstWindow()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 900))
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const headers = {
      authorization: `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`,
      "x-stodex-directory": directory,
    }
    const created = await request.post(`${server.url}/session`, { headers, data: { title: "工作流画布验收" } })
    expect(created.ok()).toBe(true)
    const session = (await created.json()) as { id: string }
    const seed = await request.put(`${server.url}/web/workbench/item`, {
      headers,
      data: {
        title: "工单分流",
        description: "根据工单金额选择处理路径。",
        sourceSessionID: session.id,
        data: {
          kind: "workflow",
          name: "route-orders",
          nodes: [
            { id: "n_start", kind: "start", title: "开始", x: 40, y: 215, agent: "general", prompt: "",
              config: { fields: [
                { name: "amount", type: "number", required: true, default: 120 },
                { name: "title", type: "string", required: false },
              ] } },
            { id: "n_branch", kind: "condition", title: "金额分流", x: 340, y: 215, agent: "general", prompt: "",
              config: { branches: [
                { id: "priority", label: "优先", match: "all", rules: [{ input: "task.amount", operator: "gte", value: 100 }] },
                { id: "regular", label: "一般", match: "all", rules: [{ input: "task.amount", operator: "gt", value: 0 }] },
              ] } },
            { id: "n_priority", kind: "template", title: "优先处理", x: 640, y: 85, agent: "general", prompt: "优先-{{task.amount}}" },
            { id: "n_regular", kind: "template", title: "一般处理", x: 640, y: 215, agent: "general", prompt: "一般-{{task.amount}}" },
            { id: "n_other", kind: "http", title: "补单通知", x: 640, y: 345, agent: "general", prompt: endpoint,
              config: { http: { method: "GET" } } },
            { id: "n_end", kind: "output", title: "结束", x: 940, y: 215, agent: "general", prompt: "" },
          ],
          edges: [
            { source: "n_start", target: "n_branch" },
            { source: "n_branch", target: "n_priority", branch: "priority" },
            { source: "n_branch", target: "n_regular", branch: "regular" },
            { source: "n_branch", target: "n_other", branch: "else" },
            { source: "n_priority", target: "n_end" },
            { source: "n_regular", target: "n_end" },
            { source: "n_other", target: "n_end" },
          ],
        },
      },
    })
    expect(seed.ok()).toBe(true)
    const saved = (await seed.json()) as { id: string; revision: string }
    await page.addInitScript(
      (input) => localStorage.setItem(input.key, input.url),
      {
        key: `stodex.desktop.window.${windowID}.last-active-url`,
        url: `/server/${Buffer.from("sidecar").toString("base64url")}/session/${session.id}?activity=workflows&workbenchItem=${saved.id}`,
      },
    )
    await page.reload()
    const view = page.locator('.wb-page[data-page="workflows"]')
    const canvas = view.locator(".wb-studio-edit-canvas").getByLabel("工作流画布", { exact: true })
    const start = view.locator('[data-node-id="n_start"]')
    const control = (name: string) => view.getByRole("button", { name, exact: true })
    const geometry = async (element: typeof canvas) => {
      const rect = await element.boundingBox()
      if (!rect) throw new Error("Missing canvas target")
      return rect
    }
    await expect(start).toBeVisible()
    for (const mode of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: mode })
      await expect(view.locator(".wb-studio-toolbar")).toHaveCSS("background-color", mode === "light" ? "rgb(255, 255, 255)" : "rgb(32, 32, 32)")
      await expect(view.locator(".wb-studio-nav [aria-current=page]")).toHaveCSS("background-color", mode === "light" ? "rgb(239, 239, 239)" : "rgb(53, 53, 53)")
      await expect(view.locator(".wb-studio-publish").first()).toHaveCSS("border-radius", "999px")
    }
    const addNode = view.locator(".wb-toolgroup-add > button[aria-expanded]")
    await addNode.click()
    const picker = view.locator(".wb-node-palette")
    const columns = await picker.locator(".wb-palette-item").evaluateAll((items) =>
      items.map((item) => Array.from(item.children, (child) => child.getBoundingClientRect().x)),
    )
    expect(columns.length).toBeGreaterThan(4)
    for (const column of columns) expect(column).toEqual(columns[0])
    await captureLibraryWindow(app, info.outputPath("workflow-native-node-picker.png"))
    await addNode.click()
    await control("适应画布").click()
    await view.locator('[data-node-id="n_branch"] .wb-node-body').click()
    const parameters = view.locator(".wb-inspector")
    await expect(parameters.getByRole("spinbutton", { name: "值", exact: true }).first()).toHaveValue("100")
    const suggestions = await parameters.locator("datalist").first().locator("option").evaluateAll(options =>
      options.map(option => (option as HTMLOptionElement).value))
    expect(suggestions).toContain("task.amount")
    expect(suggestions).not.toContain("n_priority")
    await parameters.locator("header button").last().click()
    await expect(parameters).toBeHidden()
    await control("适应画布").click()
    await control("手模式").click()
    await expect(control("手模式")).toHaveAttribute("aria-pressed", "true")
    const viewport = await geometry(canvas)
    const before = await geometry(start)
    await page.mouse.move(viewport.x + 57, viewport.y + 66)
    await page.mouse.down()
    await page.mouse.move(viewport.x + 120, viewport.y + 113, { steps: 9 })
    await page.mouse.up()
    expect((await geometry(start)).x - before.x).toBeCloseTo(63, 0)
    expect((await geometry(start)).y - before.y).toBeCloseTo(47, 0)
    await page.keyboard.press("v")
    await expect(control("指针模式")).toHaveAttribute("aria-pressed", "true")
    await control("适应画布").click()
    const at = await geometry(start)
    const anchor = { x: at.x + at.width / 2, y: at.y + at.height / 2 }
    await page.mouse.move(anchor.x, anchor.y)
    await page.mouse.wheel(0, -160)
    await expect.poll(async () => (await geometry(start)).width).toBeGreaterThan(at.width)
    const after = await geometry(start)
    expect(after.x + after.width / 2).toBeCloseTo(anchor.x, 0)
    expect(after.y + after.height / 2).toBeCloseTo(anchor.y, 0)
    await control("适应画布").click()
    await page.keyboard.press("h")
    await expect(control("手模式")).toHaveAttribute("aria-pressed", "true")
    await captureLibraryWindow(app, info.outputPath("workflow-native-canvas.png"))
    const reload = await request.get(`${server.url}/web/workbench/item?id=${saved.id}`, { headers })
    expect(((await reload.json()) as { id: string; revision: string }).revision).toBe(saved.revision)

    await canvas.focus()
    await page.keyboard.press("Alt+r")
    const run = view.getByRole("region", { name: "测试运行", exact: true })
    await expect(run.getByRole("tab", { name: "输入", exact: true })).toHaveAttribute("aria-selected", "true")
    await expect(run.getByRole("tab", { name: "结果", exact: true })).toBeDisabled()
    await expect(run.getByRole("spinbutton", { name: /amount/ })).toHaveValue("120")
    await run.getByRole("button", { name: "测试运行", exact: true }).click()
    const allow = run.getByRole("button", { name: /允许一次|Allow once/i })
    try {
      await expect(allow).toBeVisible({ timeout: 16_000 })
    } catch (error) {
      await captureLibraryWindow(app, info.outputPath("native-run-diagnostic.png"))
      const pending = await request.get(`${server.url}/api/session/${session.id}/permission`, { headers })
      const messages = await page.getByRole("alert").allTextContents()
      const status = pending.ok() ? (await pending.json()).data.map((entry: { action: string }) => entry.action) : []
      console.log("Workflow launch diagnostic", { permissionStatus: pending.status(), pending: status, alerts: messages })
      throw error
    }
    const permission = await request.get(`${server.url}/api/session/${session.id}/permission`, { headers })
    expect(permission.ok()).toBe(true)
    await allow.click()
    await expect(canvas).toBeVisible()
    await expect(view.getByRole("heading", { name: "运行日志", exact: true })).toHaveCount(0)
    await expect(view.locator(".wb-run-detail")).toContainText("优先-120", { timeout: 20_000 })
    const drawer = view.getByRole("complementary", { name: "日志详情", exact: true })
    await drawer.getByRole("tab", { name: "详情", exact: true }).click()
    await expect(drawer.getByRole("region", { name: "输入", exact: true })).toContainText("120")
    await expect(drawer.getByRole("region", { name: "输出", exact: true })).toContainText("优先-120")
    await expect(drawer).toContainText(session.id)
    await captureLibraryWindow(app, info.outputPath("workflow-log-details.png"))
    await drawer.getByRole("tab", { name: "追踪", exact: true }).click()
    const steps = drawer.locator("button.wb-log-step")
    await expect(steps).toHaveCount(6)
    for (const step of await steps.all()) {
      await step.click()
      await expect(step).toHaveAttribute("aria-expanded", "true")
      const node = step.locator("..")
      await expect(node.getByRole("region", { name: "输入", exact: true })).toBeVisible()
      await expect(node.getByRole("region", { name: "输出", exact: true })).toBeVisible()
      if (await step.getByLabel("已跳过", { exact: true }).count()) await expect(node).toContainText("此节点所在的分支未执行")
      await step.press("Enter")
      await expect(step).toHaveAttribute("aria-expanded", "false")
    }
    await captureLibraryWindow(app, info.outputPath("workflow-native-run.png"))
    expect(received).toEqual([])

    await drawer.getByRole("button", { name: "关闭", exact: true }).click()
    await control("指针模式").click()
    await control("适应画布").click()
    await view.locator('[data-node-id="n_other"]').click()
    const inspector = view.locator(".wb-http-config")
    await expect(inspector.getByLabel("请求方法", { exact: true })).toHaveValue("GET")
    await expect.poll(async () => {
      const area = await geometry(canvas)
      const item = await geometry(view.locator('[data-node-id="n_other"]'))
      return item.x >= area.x && item.x + item.width <= area.x + area.width
    }).toBe(true)
    await inspector.getByRole("button", { name: "导入 cURL", exact: true }).click()
    await inspector.getByRole("textbox", { name: "导入 cURL", exact: true }).fill(
      `curl -X POST '${endpoint}' -H 'Content-Type: application/json' -d '{"amount": {{task.amount}}, "title": "{{task.title}}"}'`,
    )
    await inspector.getByRole("button", { name: "应用请求配置", exact: true }).click()
    await expect(inspector.getByLabel("请求方法", { exact: true })).toHaveValue("POST")
    await inspector.getByRole("button", { name: /添加/ }).first().click()
    const header = inspector.getByLabel("键", { exact: true }).last()
    await header.pressSequentially("X-Case")
    await expect(header).toHaveValue("X-Case")
    await inspector.getByLabel("值", { exact: true }).last().fill("strict")
    await captureLibraryWindow(app, info.outputPath("workflow-native-http.png"))

    await control("运行").click()
    await expect(inspector).toBeVisible()
    await expect(run).toBeVisible()
    const settingsPane = await geometry(parameters)
    const runPane = await geometry(run)
    expect(settingsPane.x + settingsPane.width).toBeLessThanOrEqual(runPane.x + 1)
    await captureLibraryWindow(app, info.outputPath("workflow-native-side-by-side.png"))
    await run.getByRole("button", { name: "关闭", exact: true }).click()
    await expect(run).toBeHidden()
    await expect(inspector).toBeVisible()
    await control("运行").click()
    await run.getByRole("button", { name: "JSON", exact: true }).click()
    await run.getByRole("textbox", { name: "输入参数" }).fill(JSON.stringify({ amount: -1, title: '待补"金额"' }))
    await run.getByRole("button", { name: "测试运行", exact: true }).click()
    await expect(allow).toBeVisible({ timeout: 16_000 })
    await allow.click()
    const detail = view.locator(".wb-run-detail")
    await expect(detail).toContainText(`POST ${endpoint}`, { timeout: 20_000 })
    expect(received).toEqual([])
    await detail.getByRole("button", { name: /允许一次|Allow once/i }).click()
    await expect(detail).toContainText("本地服务收到请求", { timeout: 20_000 })
    expect(received).toEqual([{ body: { amount: -1, title: '待补"金额"' }, method: "POST", profile: "strict" }])
    await detail.getByRole("tab", { name: "追踪", exact: true }).click()
    const httpStep = steps.filter({ hasText: "补单通知" })
    await httpStep.click()
    const httpNode = httpStep.locator("..")
    const inputBlock = httpNode.getByRole("region", { name: "输入", exact: true })
    const outputBlock = httpNode.getByRole("region", { name: "输出", exact: true })
    await expect(inputBlock).toContainText("POST")
    await expect(inputBlock).toContainText("strict")
    await expect(outputBlock).toContainText("本地服务收到请求")
    await captureLibraryWindow(app, info.outputPath("workflow-log-trace.png"))
    await outputBlock.getByRole("button", { name: "放大查看" }).click()
    const expanded = page.getByRole("dialog", { name: "输出", exact: true })
    await expect(expanded).toContainText("status_code")
    await expanded.getByRole("button", { name: "复制内容" }).click()
    const feedback = expanded.getByRole("status")
    await expect(feedback).toHaveText(/^(已复制|复制失败)$/)
    if (await feedback.textContent() === "已复制") {
      const copied = await app.evaluate(({ clipboard }) => clipboard.readText())
      expect(JSON.parse(copied)).toMatchObject({ status_code: 200 })
    } else {
      // A locked or disconnected Windows desktop can deny even a native clipboard write.
      const writable = await app.evaluate(({ clipboard }) => {
        const probe = "Stodex clipboard verification " + Date.now()
        clipboard.writeText(probe)
        return clipboard.readText() === probe
      })
      expect(writable, "A writable Windows clipboard must receive the real node output").toBe(false)
      info.annotations.push({ type: "environment", description: "Windows clipboard unavailable. Verified failure feedback." })
    }
    await page.keyboard.press("Escape")
    await expect(expanded).not.toBeVisible()
    await expect(drawer).toBeVisible()
    await drawer.getByRole("button", { name: "关闭", exact: true }).click()
    await expect(drawer).not.toBeVisible()
    await expect(canvas).toBeVisible()
    await control("运行历史").click()
    const testRun = view.getByRole("region", { name: "运行历史", exact: true })
      .getByRole("button", { name: /测试运行 #1(?:\s|$)/ })
    await expect(testRun).toBeVisible()
    await captureLibraryWindow(app, info.outputPath("workflow-test-history.png"))
    await testRun.click()
    await expect(drawer).toContainText("优先-120")
    await expect(view.locator(".wb-studio-review-canvas").getByLabel("工作流画布", { exact: true })).toBeVisible()
    await expect(view.getByText("只读", { exact: true })).toBeVisible()
    await expect(canvas).toBeHidden()
    await control("返回编辑模式").click()
    await expect(addNode).toBeEnabled()
    await control("运行日志").click()
    const table = view.locator(".wb-log-table")
    await expect(table.locator("tbody tr")).toHaveCount(2)
    await view.getByLabel("搜索运行记录").fill("nonexistent-log")
    await expect(view).toContainText("没有匹配的运行记录")
    await view.getByLabel("搜索运行记录").fill("")
    await table.getByRole("button").last().click()
    await expect(drawer.getByRole("tab", { name: "结果", exact: true })).toHaveAttribute("aria-selected", "true")
    await expect(drawer).toContainText("优先-120")
    await drawer.getByRole("tab", { name: "结果", exact: true }).focus()
    await page.keyboard.press("End")
    await expect(drawer.getByRole("tab", { name: "追踪", exact: true })).toBeFocused()
    await app.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows()[0]
      if (main.isMaximized()) main.unmaximize()
      main.setContentSize(900, 720)
    })
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(901)
    await expect(steps.first()).toBeVisible()
    const bounds = await geometry(drawer)
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(901)
    await steps.first().focus()
    await page.keyboard.press("Escape")
    await expect(drawer).not.toBeVisible()
    await expect(table).toBeVisible()
    await control("编排").click()
    await control("指针模式").click()
    await control("适应画布").click()
    await view.locator('[data-node-id="n_priority"]').click()
    await control("运行此步骤").click()
    await run.getByRole("textbox", { name: "上游变量" }).fill(JSON.stringify({ task: { amount: 37 } }))
    await run.getByRole("button", { name: "测试运行", exact: true }).click()
    await expect(allow).toBeVisible({ timeout: 16_000 })
    await allow.click()
    await expect(drawer).toContainText("优先-37", { timeout: 20_000 })
    await drawer.getByRole("tab", { name: "追踪", exact: true }).click()
    await expect(steps).toHaveCount(1)
    await steps.first().click()
    await expect(drawer.getByRole("region", { name: "输入", exact: true })).toContainText("37")
    expect(received).toHaveLength(1)
    await captureLibraryWindow(app, info.outputPath("workflow-single-step.png"))
    await drawer.getByRole("button", { name: "关闭", exact: true }).click()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 960))
    const inspectorPanel = view.locator(".wb-inspector")
    for (const kind of ["llm", "knowledge", "classifier", "condition", "iteration", "loop", "code", "template",
      "aggregate", "document", "assign", "extract", "http", "list", "agent", "output"]) {
      await view.locator(".wb-toolbar-row button[aria-expanded]").click()
      await view.locator('[data-node-kind="' + kind + '"]').click()
      await expect(inspectorPanel.locator("header [data-kind]")).toHaveAttribute("data-kind", kind)
      await expect(inspectorPanel.getByRole("button", { name: "运行此步骤" })).toBeEnabled()
      if (kind === "aggregate") {
        const type = inspectorPanel.getByRole("combobox", { name: /^输出类型/ })
        await type.selectOption("object")
        await expect(type).toHaveValue("object")
      }
      if (kind === "iteration") {
        await inspectorPanel.getByLabel("并行处理数组元素").check()
        const parallelism = inspectorPanel.getByLabel(/最大并行度|并行数量/)
        await parallelism.fill("3")
        await parallelism.press("Tab")
        await inspectorPanel.getByLabel("单项出错时").selectOption("remove")
        await captureLibraryWindow(app, info.outputPath("workflow-iteration-config.png"))
      }
      if (kind === "loop") {
        const loop = canvas.locator('.wb-node[data-kind="loop"]')
        const scope = loop.locator("[data-loop-scope]")
        const entry = scope.locator('.wb-node[data-kind="start"]')
        const exit = scope.locator('.wb-node[data-kind="output"]')
        await expect(loop.locator("[data-add-loop-node]")).toBeVisible()
        await expect(entry).toBeVisible()
        await expect(exit).toBeVisible()
        await expect(inspectorPanel.getByRole("button", { name: "编辑子流程", exact: true })).toHaveCount(0)

        // Add between the loop's own entry and exit, while the parent canvas stays mounted.
        await entry.locator(".wb-port-out").click()
        await picker.locator('[data-node-kind="template"]').click()
        const child = scope.locator('.wb-node[data-kind="template"]')
        await expect(child).toBeVisible()
        await expect(entry).toBeVisible()
        await expect(exit).toBeVisible()
        await expect(start).toBeVisible()
        await expect(view.locator(".wb-flow-crumb")).toHaveCount(0)
        await expect(scope.locator(".wb-edge-line")).toHaveCount(2)
        await expect(inspectorPanel.locator("header [data-kind]")).toHaveAttribute("data-kind", "template")

        const [loopID, entryID, childID, exitID] = await Promise.all(
          [loop, entry, child, exit].map((node) => node.getAttribute("data-node-id")),
        )
        if (!loopID || !entryID || !childID || !exitID) throw new Error("Missing inline loop node IDs")
        await expect.poll(async () => {
          const response = await request.get(`${server.url}/web/workbench/item?id=${saved.id}`, { headers })
          if (!response.ok()) return
          const item = (await response.json()) as WorkbenchItem
          if (item.data.kind !== "workflow") return
          const savedScope = item.data.scopes?.[loopID]
          return {
            childInScope: savedScope?.nodes.some((node) => node.id === childID && node.kind === "template"),
            childAtRoot: item.data.nodes.some((node) => node.id === childID),
            links: savedScope?.edges.map((edge) => `${edge.source} → ${edge.target}`).sort(),
          }
        }, { timeout: 15_000 }).toEqual({
          childInScope: true,
          childAtRoot: false,
          links: [`${entryID} → ${childID}`, `${childID} → ${exitID}`].sort(),
        })
        await control("适应画布").click()
        await captureLibraryWindow(app, info.outputPath("workflow-inline-loop.png"))
      }
      if (kind === "code") {
        await inspectorPanel.locator('select').filter({ has: page.locator('option[value="python3"]') }).selectOption("python3")
        await inspectorPanel.locator(".wb-code-input").fill('def main(**inputs):\n    return {"result": "node-verified"}')
        await control("运行此步骤").click()
        await run.getByRole("button", { name: "测试运行", exact: true }).click()
        await expect(allow).toBeVisible({ timeout: 16_000 })
        await allow.click()
        await expect(drawer).toContainText("node-verified", { timeout: 20_000 })
        await drawer.getByRole("tab", { name: "追踪", exact: true }).click()
        await expect(steps).toHaveCount(1)
        await steps.first().click()
        await captureLibraryWindow(app, info.outputPath("workflow-python-result.png"))
        await drawer.getByRole("button", { name: "关闭", exact: true }).click()
      }
    }
    await view.locator(".wb-toolbar-row button[aria-expanded]").click()
    await view.locator(".wb-palette-tabs").getByRole("button", { name: "工具" }).click()
    await view.locator(".wb-palette-item").filter({ hasText: "读取资料空间" }).click()
    await expect(inspectorPanel.locator("header [data-kind]")).toHaveAttribute("data-kind", "tool")
    await expect.poll(async () => {
      const res = await request.get(`${server.url}/web/workbench/item?id=${saved.id}`, { headers })
      const flow = (await res.json()).data
      return flow.nodes.find((item: { kind: string }) => item.kind === "iteration")?.config
    }).toMatchObject({ parallel: true, parallelism: 3, iterationError: "remove" })
    expect(errors).toEqual([])
  } finally {
    receiver.close()
    receiver.closeAllConnections()
    await app.close()
  }
})
