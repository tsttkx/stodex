import { expect, test } from "@playwright/test"
import type { DynamicWorkflowRunProgress, WorkbenchSummary } from "@stodex-ai/sdk/v2"
import { assistantMessage, session, sessionID, setupTimeline, textPart, userMessage, userText } from "../performance/timeline-stability/fixture"

test("the chat card and right dock show the approved draft, running and completed workflow layout", async ({ page }, info) => {
  const messages = [
    userMessage([userText("汇总本周提交和问题单，先生成周报草稿。")]),
    assistantMessage([textPart("prt_canvas_report", "草稿已保存，工作流运行到第 3 步。")]),
  ]
  await setupTimeline(page, {
    messages,
    locale: "zh",
    viewport: { width: 1586, height: 990 },
    settings: { newLayoutDesigns: true },
    sessions: [
      session({ title: "发布周报" }),
      ...["周报自动汇总", "周报汇总", "发布检查"].map((title, index) => session({ id: `ses_canvas_context_${index}`, title })),
    ],
  })

  const [report, check] = ["周报汇总", "发布检查"].map((title, index): WorkbenchSummary => ({
    id: `wsi_018bcfe56801_00000000-0000-4000-8000-00000000000${index}`,
    revision: index ? "v1" : "v4",
    kind: "workflow",
    title,
    description: "自动汇总本周提交和问题单，生成周报草稿",
    sourceSessionID: index ? undefined : sessionID,
    createdAt: 1700000000500,
    updatedAt: 1700000001500 - index,
    nodes: 5,
  }))
  const steps = ["收集数据", "整理分析", "生成草稿", "生成文件", "等待审核"].map((title, index) => ({ id: `n_step_${index}`, title }))
  const makeRun = (runId: string, active: boolean): DynamicWorkflowRunProgress => ({
    runId,
    hostSessionID: sessionID,
    workflowName: "weekly-report",
    status: active ? "running" : "completed",
    startedAt: 1700000000600,
    updatedAt: 1700000001300,
    canvas: { itemID: report.id, revision: active ? "v3" : "v2", title: report.title, steps },
    phases: [],
    declaredPhases: [],
    currentPhase: null,
    agents: [],
    agentCount: 0,
    nodeTrace: steps.slice(0, active ? 3 : 5).map((step, index) => ({
      node: step.id, title: step.title, scope: "root", time: 1700000001000 + index,
      status: active && index === 2 ? "running" : "completed",
    })),
    ...(active ? {} : { returnValue: { deliverable: "本周周报已生成" } }),
  })
  const runs = [makeRun("42", true), makeRun("41", false)]
  await page.route((url) => url.pathname === "/web/workbench", (route) => route.fulfill({ json: { items: [report, check] } }))
  await page.route((url) => url.pathname === "/web/workbench/workflow/runs", (route) => {
    const runID = new URL(route.request().url()).searchParams.get("runId")
    return route.fulfill({ json: { runs: runID ? runs.filter((run) => run.runId === runID) : runs } })
  })
  await page.reload()
  const chat = page.locator(`[data-canvas-card="${report.id}"]`)
  await expect(chat).toBeVisible()
  const disclosure = chat.locator(".canvas-card-heading")
  await expect(disclosure).toContainText("3/5")
  await expect(disclosure).toHaveAttribute("aria-expanded", "false")
  await disclosure.click()
  await expect(disclosure).toHaveAttribute("aria-expanded", "true")
  await expect(chat.locator(".canvas-step-list li")).toHaveCount(5)
  await expect(chat.locator('.canvas-step-list li[data-state="running"]')).toContainText("生成草稿")
  const reply = await page.getByText("草稿已保存，工作流运行到第 3 步。", { exact: true }).boundingBox()
  const card = await chat.boundingBox()
  expect(card?.y).toBeGreaterThanOrEqual((reply?.y ?? 0) + (reply?.height ?? 0))
  await expect(page.locator(".canvas-rail-badge")).toHaveText("2")
  await page.locator('[data-action="subagents-menu"]').click()
  await page.locator('[data-action="session-card-canvas"]').click()
  const panel = page.locator('[data-component="canvas-workflow-panel"]')
  await expect(panel.locator(".canvas-panel-item")).toHaveCount(4)
  await expect(panel.locator(".canvas-panel-item").first()).toHaveAttribute("data-state", "running")
  await expect(panel.getByRole("button", { name: "新建", exact: true })).toBeVisible()
  await expect(panel.getByRole("heading", { name: "画布工作流" })).toHaveCount(0)
  const layout = page.locator('[data-component="session-conversation"]')
  await expect.poll(async () => {
    const [conversation, dock, header, composer, heading, paragraph] = await Promise.all([
      layout.boundingBox(), panel.boundingBox(), page.locator(".web-workbench-header").boundingBox(),
      layout.locator('[data-component="session-composer"]').boundingBox(), disclosure.boundingBox(),
      layout.getByText("草稿已保存，工作流运行到第 3 步。", { exact: true }).boundingBox(),
    ])
    if (!conversation || !dock || !header || !composer || !heading || !paragraph) return Infinity
    return Math.max(
      Math.abs(dock.x - conversation.x - conversation.width), Math.abs(dock.x - header.x),
      Math.abs(dock.width - header.width), Math.abs(heading.x - paragraph.x),
      conversation.x - composer.x, composer.x + composer.width - dock.x,
    )
  }).toBeLessThanOrEqual(1)
  await page.mouse.move(1, 1)
  await page.screenshot({ path: info.outputPath("画布工作流-会话与右侧栏.png"), animations: "disabled" })
  const dockWidth = (await panel.boundingBox())!.width
  await page.locator('[data-component="session-conversation"] [role="separator"]').press("ArrowLeft")
  await expect.poll(async () => (await panel.boundingBox())?.width ?? 0).toBeGreaterThan(dockWidth + 12)

  await disclosure.click()
  await expect(disclosure).toHaveAttribute("aria-expanded", "false")
  await expect(chat.getByRole("button", { name: "运行详情" })).toHaveCount(0)
  await disclosure.click()
  await expect(chat.getByRole("button", { name: "运行详情" })).toBeVisible()
  const finished = panel.locator('[data-canvas-group="canvasFinished"]')
  const finishedHeading = finished.getByRole("button", { name: "已结束 · 1" })
  await finishedHeading.click()
  await expect(finished.locator(".canvas-panel-item")).toBeHidden()
  await finishedHeading.click()
  await finished.locator(".canvas-panel-item").click()
  await expect(panel).toContainText("本周周报已生成")
  await page.getByRole("button", { name: "收起工作台", exact: true }).click()
  await expect(panel).toBeHidden()
})
