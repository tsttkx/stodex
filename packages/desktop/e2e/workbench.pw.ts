import { _electron, expect, test } from "@playwright/test"
import { createRequire } from "node:module"
import { captureLibraryWindow } from "./library-screenshot"
import { mkdir, writeFile, readFile } from "node:fs/promises"
import { resolve } from "node:path"

const require = createRequire(import.meta.url)

test("packaged workspace persists pages, graphs and experience through its real native backend", async ({
  request,
}, info) => {
  test.setTimeout(180_000)
  const root = info.outputPath("profile")
  const directory = info.outputPath("project")
  await mkdir(resolve(root, "desktop"), { recursive: true })
  await mkdir(directory, { recursive: true })
  await writeFile(resolve(root, "desktop/stodex.settings"), JSON.stringify({ windowIds: ["desktop-workbench-test"] }))
  await writeFile(
    resolve(root, "desktop/stodex.global.dat"),
    JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }),
  )
  await writeFile(resolve(directory, "report.md"), "# Actual project report\n\nVerified local content.")
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")],
    env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1" },
    timeout: 60000,
  })
  try {
    const page = await app.firstWindow()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000))
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const headers = {
      authorization: `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`,
      "x-stodex-directory": directory,
    }
    const created = await request.post(`${server.url}/session`, { headers, data: { title: "工作台验收" } })
    expect(created.ok()).toBe(true)
    const session = (await created.json()) as { id: string }
    expect((await request.post(`${server.url}/api/session/${session.id}/runtime/open`, { headers })).ok()).toBe(true)
    await page.addInitScript(
      (value) => localStorage.setItem("stodex.desktop.window.desktop-workbench-test.last-active-url", value),
      `/server/${Buffer.from("sidecar").toString("base64url")}/session/${session.id}?activity=library`,
    )
    await page.reload()
    const library = page.locator('.wb-page[data-page="library"]')
    await expect(library.getByRole("heading", { name: "全部", level: 1, exact: true })).toBeVisible()
    await library.locator(".wb-heading").getByRole("button", { name: "创建", exact: true }).click()
    await page.getByRole("menuitem", { name: "创建页面", exact: true }).click()
    await library.getByLabel("标题", { exact: true }).fill("工作交付说明")
    const body = library.getByRole("textbox", { name: "正文", exact: true })
    await body.focus()
    await body.evaluate((element) => {
      const clipboardData = new DataTransfer()
      clipboardData.setData("text/plain", "## 真实页面\n\n客户端保存并重新读取。\n\n$x^2+y^2=z^2$")
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
    })
    await expect(library.locator(".wb-detail-toolbar [role=status]")).toHaveText("已保存")
    await expect(library.locator(".katex")).toBeVisible()
    await captureLibraryWindow(app, info.outputPath("native-workspace-page.png"))
    await page.locator('[data-action="activity-workflows"]').click()
    const workflows = page.locator('.wb-page[data-page="workflows"]')
    await workflows.locator(".wb-heading").getByRole("button", { name: "新建工作流", exact: true }).click()
    await workflows.getByLabel("标题", { exact: true }).fill("文档复核")
    await workflows.getByRole("button", { name: "添加节点", exact: true }).click()
    await workflows.getByRole("button", { name: "智能体任务", exact: true }).click()
    await workflows
      .getByLabel("用户提示词", { exact: true })
      .fill("核对输入资料，列出发现的问题及证据，然后整理交付。")
    await expect(workflows.locator(".wb-studio-status [role=status]")).toContainText("已保存")
    await captureLibraryWindow(app, info.outputPath("native-workspace-workflow.png"))
    await workflows.getByRole("button", { name: "发布", exact: true }).click()
    const publication = page.getByRole("dialog", { name: "发布", exact: true })
    await publication.getByLabel("工作流名称", { exact: true }).fill("native-review")
    await publication.getByRole("button", { name: "发布", exact: true }).click()
    await expect(workflows.locator(".wb-publish-state")).toHaveText("已发布")
    await workflows.getByRole("button", { name: "运行", exact: true }).click()
    await workflows.getByRole("region", { name: "测试运行", exact: true }).getByRole("button", { name: "在会话中使用", exact: true }).click()
    const modal = page.getByRole("dialog", { name: "这次希望工作流完成什么？", exact: true })
    await modal.getByRole("textbox").fill("核对 report.md，先准备请求，不自动执行模型。")
    await modal.getByRole("button", { name: "准备会话", exact: false }).click()
    await expect(page.locator('[data-component="prompt-input"]')).toContainText("canvas_workflow_run")
    const list = await request.get(`${server.url}/web/workbench`, { headers })
    expect(list.ok()).toBe(true)
    const records = (await list.json()) as { items: { id: string; kind: string; title: string }[] }
    expect(records.items.map(item => item.kind)).toEqual(["workflow"])
    const initialized = await request.post(server.url + "/web/workbench/library/initialize", { headers, data: {} })
    expect(initialized.ok()).toBe(true)
    const libraryDirectory = (await initialized.json()).directory
    const libraryRecords = await request.get(server.url + "/web/workbench", {
      headers: { ...headers, "x-stodex-directory": libraryDirectory },
    })
    expect((await libraryRecords.json()).items).toEqual(expect.arrayContaining([expect.objectContaining({ title: "工作交付说明" })]))
    const workflow = records.items.find((item) => item.kind === "workflow")!
    const graph = JSON.parse(
      await readFile(resolve(directory, ".stodex/workspace/items", `${workflow.id}.json`), "utf8"),
    ) as { data: { nodes: { prompt: string }[] } }
    expect(graph.data.nodes.some((node) => node.prompt.includes("核对输入资料"))).toBe(true)
    const script = await readFile(
      resolve(directory, ".stodex/workflows", `studio-native-review-${workflow.id.slice(-8)}.js`),
      "utf8",
    )
    expect(script).toContain(`// Stodex visual workflow ${workflow.id}`)
    expect(script).toContain("核对输入资料")
    await page.locator('[data-action="activity-experience"]').click()
    const experiences = page.locator('.wb-page[data-page="experience"]')
    await experiences.locator(".wb-heading").getByRole("button", { name: "记录经验", exact: true }).click()
    await experiences.getByLabel("标题", { exact: true }).fill("交付前打开成品")
    await experiences.getByLabel("什么时候用", { exact: true }).fill("生成文档后")
    await experiences.getByLabel("具体做法", { exact: true }).fill("打开导出的文件\n检查排版与内容\n核对交付路径")
    await experiences.getByLabel("例外与限制", { exact: true }).fill("程序代码需要实际运行测试")
    await experiences.getByRole("combobox").selectOption("ready")
    await experiences.getByRole("button", { name: "保存", exact: true }).click()
    await expect(experiences.locator(".wb-detail-toolbar [role=status]")).toHaveText("已保存")
    await captureLibraryWindow(app, info.outputPath("native-workspace-experience.png"))
    await page.locator('[data-action="activity-settings"]').click()
    await expect(page.locator(".settings-v2-page")).toBeVisible()
    await captureLibraryWindow(app, info.outputPath("native-workspace-settings.png"))
    await page.locator('[data-action="activity-tasks"]').click()
    await expect(page.locator('.activity-page[data-page="tasks"]')).toBeVisible()
    await captureLibraryWindow(app, info.outputPath("native-workspace-tasks.png"))
    await page.keyboard.press("Control+,")
    await expect(page.locator(".settings-v2-page")).toBeVisible()
    expect(errors).toEqual([])
  } finally {
    await app.close()
  }
})
