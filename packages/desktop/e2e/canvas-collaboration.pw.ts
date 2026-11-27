import { _electron, expect, test } from "@playwright/test"
import { execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { mkdir, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import type { WorkbenchItem, WorkbenchListing } from "../../sdk/js/src/v2/gen/types.gen"

const require = createRequire(import.meta.url)
const author = "协作验收甲：请分工，由资料员创建周报画布。"
const child = "协作验收乙：创建资料及周报画布，并把实际草稿交给主会话。"
const childAnswer = "协作周报草稿已保存，已核对两项交付。"
const launch = "协作验收丙：发布并运行刚才制作的周报画布。"
const deliver = "协作验收丁：把本次结果交付到资料空间，另存一条工作经验草稿。"
const graph = {
  title: "协作周报", description: "汇总已复核事项",
  data: {
    kind: "workflow", name: "team-report",
    nodes: [
      { id: "n_start", kind: "start", title: "开始", agent: "general", prompt: "", x: 0, y: 0 },
      { id: "n_report", kind: "template", title: "汇总", agent: "general", prompt: "已复核 {{task.total}} 项", x: 270, y: 0 },
      { id: "n_end", kind: "output", title: "交付", agent: "general", prompt: "", x: 540, y: 0 },
    ],
    edges: [{ source: "n_start", target: "n_report" }, { source: "n_report", target: "n_end" }],
  },
} satisfies Pick<WorkbenchItem, "title" | "description" | "data">
type Call = { name: string; input: object }

// The local model supplies tool choices only. Sessions, the child task, permissions,
// the canvas runner, shared records and renderer all come from the desktop sidecar.
test("agents hand off a canvas and its recorded output through a Windows conversation", async ({ request }, info) => {
  test.setTimeout(200_000)
  const directory = info.outputPath("project")
  const profile = info.outputPath("profile")
  const windowID = "canvas-collaboration"
  await mkdir(directory, { recursive: true })
  execFileSync("git", ["init", "--quiet", directory])
  execFileSync("git", ["-C", directory, "-c", "user.name=Stodex QA", "-c", "user.email=qa@localhost",
    "commit", "--quiet", "--allow-empty", "-m", "Create isolated project"])
  await mkdir(resolve(profile, "desktop"), { recursive: true })
  await writeFile(resolve(profile, "desktop/stodex.settings"), JSON.stringify({ windowIds: [windowID] }))
  await writeFile(resolve(profile, "desktop/stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }))
  const steps = new Map<string, Call[]>([
    [author, [{ name: "Task", input: { subagent_type: "general", description: "准备周报草稿", prompt: child, run_in_background: true } }]],
    [child, [
      { name: "workspace_write", input: { title: "周报素材", description: "", data: { kind: "page", content: "已核对两项交付。" } } },
      { name: "canvas_workflow_validate", input: graph },
      { name: "canvas_workflow_create", input: graph },
    ]],
  ])
  const calls: string[] = []
  const requestedSchemas = new Set<Call>()
  const childGate = Promise.withResolvers<void>()
  const answerGate = Promise.withResolvers<void>()
  const continuationGate = Promise.withResolvers<void>()
  let heldContinuation = false
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      messages?: { role: string; content: unknown }[]
      tools?: { function?: { name: string } }[]
    }
    const user = body.messages?.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content)).reverse() ?? []
    const intent = user[0]?.includes("memory extraction subagent") ? undefined
      : user.map((m) => [...steps.keys()].find((marker) => m.includes(marker))).find((marker) => marker !== undefined)
    const sequence = intent && body.tools?.length ? steps.get(intent) : undefined
    const desired = sequence?.[0]
    const names = body.tools?.map((tool) => tool.function?.name) ?? []
    const last = body.messages?.at(-1)
    if (intent === child && last?.role === "tool" && calls.includes("workspace_write")) await childGate.promise
    if (intent === author && last?.role === "user" && user[0]?.includes("<task-notification>") && sequence) {
      heldContinuation = true
      await continuationGate.promise
    }
    const actualName = desired?.name === "Task" && !names.includes("Task") && names.includes("Agent") ? "Agent" : desired?.name
    const discover = desired && !names.includes(actualName) && names.includes("ToolSearch") && !requestedSchemas.has(desired)
    const call = discover ? { name: "ToolSearch", input: { query: "select:" + actualName } } : desired && { ...desired, name: actualName! }
    if (desired && discover) requestedSchemas.add(desired)
    if (desired && !discover) sequence?.shift()
    if (call) calls.push(call.name)
    const id = crypto.randomUUID()
    const event = (delta: object, finish_reason: string | null = null) => "data: " + JSON.stringify({
      id, object: "chat.completion.chunk", created: 1, model: "collaboration",
      choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n"
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(event({ role: "assistant" }))
    if (call) res.write(event({ tool_calls: [{ index: 0, id: "call_" + id, type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.input) } }] }))
    if (!call) {
      const reply = intent === child ? childAnswer
        : intent === launch ? "周报已生成，两项交付已复核。"
        : intent === deliver ? "结果已写入资料空间，复核方法已保存为经验草稿。"
        : intent === author && heldContinuation ? "资料员已交回周报草稿。"
        : intent === author ? "已把周报草稿交给资料员准备。" : "已收到。"
      res.write(event({ content: reply }))
      if (intent === child && sequence) await answerGate.promise
    }
    res.end(event({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n")
  })
  await new Promise<void>((done) => provider.listen(0, "127.0.0.1", done))
  const address = provider.address()
  if (!address || typeof address === "string") throw new Error("Local test model did not start")
  const config = {
    model: "local-qa/collaboration", small_model: "local-qa/collaboration", enabled_providers: ["local-qa"],
    permission: { "*": "allow" },
    provider: { "local-qa": { name: "Local QA", npm: "@ai-sdk/openai-compatible",
      options: { apiKey: "local-only", baseURL: "http://127.0.0.1:" + address.port + "/v1" },
      models: { collaboration: { name: "Collaboration", tool_call: true, limit: { context: 200000, output: 8192 } } },
    } },
  }
  // Project config is also visible to the independently started conversation host.
  await writeFile(resolve(directory, "stodex.json"), JSON.stringify(config))
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])], cwd: directory,
    env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: profile,
      STODEX_FORK_SUBAGENT: "0", STODEX_DISABLE_MODELS_FETCH: "1", STODEX_CONFIG_CONTENT: JSON.stringify(config) },
  }).catch((error) => { provider.close(); throw error })
  const page = await app.firstWindow()
  try {
    await app.evaluate(({ BrowserWindow, screen }) => {
      const window = BrowserWindow.getAllWindows()[0]
      const area = screen.getDisplayMatching(window.getBounds()).workArea
      window.setBounds({ x: area.x, y: area.y, width: Math.min(1500, area.width), height: Math.min(920, area.height) })
      window.webContents.setBackgroundThrottling(false)
      window.show()
      window.focus()
      window.webContents.focus()
    })
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const headers = { authorization: "Basic " + Buffer.from(server.username + ":" + server.password).toString("base64"), "x-stodex-directory": directory }
    const created = await request.post(server.url + "/session", { headers, data: { title: "工作流协作验收" } })
    expect(created.ok()).toBe(true)
    const session = await created.json() as { id: string }
    await page.evaluate(([key, route]) => localStorage.setItem(key, route), [
      "stodex.desktop.window." + windowID + ".last-active-url",
      "/server/" + Buffer.from("sidecar").toString("base64url") + "/session/" + session.id,
    ])
    await page.reload()
    await expect(page.locator('[data-component="session-conversation"]')).toBeVisible()
    const initialized = await request.post(server.url + "/web/workbench/library/initialize", { headers, data: {} })
    expect(initialized.ok()).toBe(true)
    const personalLibrary = (await initialized.json()).directory
    const list = async (kind: "workflow" | "page" | "experience") =>
      (await (await request.get(server.url + "/web/workbench", {
        headers: kind === "page" ? { ...headers, "x-stodex-directory": personalLibrary } : headers,
        params: { kind },
      })).json() as WorkbenchListing).items
    const send = async (text: string) => {
      const editor = page.locator('[data-component="prompt-input"][contenteditable="true"]')
      const submit = page.locator('[data-action="prompt-submit"]:visible')
      await expect(submit).not.toHaveAttribute("data-stopping", "true")
      await editor.fill(text)
      await expect(submit).toBeEnabled()
      const [response] = await Promise.all([
        page.waitForResponse((response) => /\/prompt(?:_async)?$/.test(new URL(response.url()).pathname) && response.request().method() === "POST"),
        submit.click(),
      ])
      expect(response.ok(), await response.text()).toBe(true)
    }
    const timeline = page.locator('[data-component="session-timeline"]')
    const probe = await page.evaluateHandle(() => {
      const samples: { top: number; scroll: number; content: number; history: boolean; anchor: string; host: number; contentTop: number; caption: number }[] = []
      let frame = 0
      const sample = () => {
        const bubble = document.querySelector('[data-component="session-timeline"] [data-slot="user-message-text"]')
        const content = bubble?.closest('[data-timeline-virtual-content]')
        const wrapper = bubble?.closest('[data-index]')?.parentElement
        if (bubble && content) samples.push({
          top: bubble.getBoundingClientRect().top,
          scroll: content.parentElement?.scrollTop ?? 0,
          content: content.getBoundingClientRect().height,
          contentTop: content.getBoundingClientRect().top,
          history: !!content.closest('[data-history-space]'),
          anchor: wrapper?.getAttribute("style") ?? "",
          host: content.parentElement?.getBoundingClientRect().top ?? 0,
          caption: document.querySelector(".desktop-titlebar")?.getBoundingClientRect().height ?? 0,
        })
        frame = requestAnimationFrame(sample)
      }
      sample()
      return () => { cancelAnimationFrame(frame); return samples }
    })
    await send(author)
    const childLink = timeline.locator('[data-action="open-activity-agent"]').first()
    await expect(childLink).toBeVisible()
    const frames = await probe.evaluate((stop) => stop())
    await writeFile(info.outputPath("prompt-frames.json"), JSON.stringify(frames))
    await info.attach("prompt-screen-position", { path: info.outputPath("prompt-frames.json"), contentType: "application/json" })
    const positions = frames.map((frame) => frame.top)
    await childLink.click()
    const childPanel = page.locator(".web-subagent-detail")
    await expect(childPanel.locator(".web-subagent-work-toggle")).toContainText("思考中")
    const childFrames = await childPanel.evaluateHandle((root, answer) => {
      const frames: { prompt: number | null; timing: number | null; answer: number | null; scroll: number; rows?: unknown }[] = []
      let id = 0
      const sample = () => {
        const y = (element: Element | null | undefined) => element ? element.getBoundingClientRect().top : null
        const viewport = root.querySelector(".web-workflow-transcript")
        const frame = {
          prompt: y(root.querySelector('article[data-message-role="user"] [data-component="text-part"]')),
          timing: y(root.querySelector(".web-subagent-work-toggle")),
          answer: y([...root.querySelectorAll(".web-subagent-prose")].find(el => el.textContent?.includes(answer))),
          scroll: viewport?.scrollTop ?? 0,
        }
        frames.push(frame.answer === frames.at(-1)?.answer ? frame : {
          ...frame,
          rows: [...root.querySelectorAll("article[data-message-id]")].map(article => ({
            id: article.getAttribute("data-message-id"), top: y(article), height: article.getBoundingClientRect().height,
            parent: article.parentElement?.getAttribute("style"),
            children: [...article.children].map(el => [el.className, el.getBoundingClientRect().height, el.outerHTML.slice(0, 700)]),
          })),
        })
        id = requestAnimationFrame(sample)
      }
      sample()
      return () => { cancelAnimationFrame(id); return frames }
    }, childAnswer)
    await expect(childPanel.locator('[data-component="text-shimmer"][aria-label="思考中"]')).toHaveCount(1)
    await expect(childPanel.locator('[data-slot="session-turn-thinking"]')).toHaveCount(0)
    await page.screenshot({ path: info.outputPath("child-live.png"), animations: "disabled" })
    childGate.resolve()
    await expect(childPanel.locator(".web-subagent-prose").getByText(childAnswer, { exact: true }).first()).toBeVisible({ timeout: 40_000 })
    await expect(childPanel.locator(".web-subagent-work-toggle")).not.toContainText("思考中")
    await expect(childPanel.locator('[data-slot="session-turn-thinking"]')).toHaveCount(0)
    answerGate.resolve()
    await expect.poll(() => heldContinuation, { timeout: 40_000 }).toBe(true)
    await expect(timeline.locator('[data-slot="session-turn-thinking"]')).toHaveCount(1)
    await expect(timeline.locator(".web-turn-timing:visible")).toHaveCount(0)
    continuationGate.resolve()
    await expect.poll(async () => (await list("workflow")).map((item) => item.title), { timeout: 55_000 }).toContain(graph.title)
    const canvas = (await list("workflow")).find((item) => item.title === graph.title)!
    expect(canvas.sourceSessionID).toBe(session.id)
    expect((await list("page")).find((item) => item.title === "周报素材")?.sourceSessionID).toBe(session.id)
    await expect(page.locator(`[data-canvas-card="${canvas.id}"]`)).toBeVisible()
    await expect(childPanel.locator(".web-subagent-work-toggle")).toContainText(/用时/)
    await expect(childPanel.locator('[data-component="text-shimmer"][aria-label="思考中"]')).toHaveCount(0)
    await expect(timeline.locator(".web-turn-timing:visible")).toHaveCount(1)
    await expect(timeline.locator('[data-slot="session-turn-thinking"]')).toHaveCount(0)
    const childHistory = await childFrames.evaluate(stop => stop())
    await writeFile(info.outputPath("child-transcript-frames.json"), JSON.stringify(childHistory))
    for (const key of ["prompt", "timing", "answer"] as const) {
      const frames = childHistory.slice(childHistory.findIndex(frame => frame[key] !== null))
      const values = frames.flatMap(frame => frame[key] ?? [])
      expect(values.length, key).toBeGreaterThan(1)
      expect(values.length, key).toBe(frames.length)
      expect(Math.max(...values) - Math.min(...values), key).toBeLessThanOrEqual(1)
    }
    expect(positions.length).toBeGreaterThan(1)
    expect(Math.max(...positions) - Math.min(...positions)).toBeLessThanOrEqual(3)
    await page.getByRole("button", { name: "收起工作台", exact: true }).click()
    steps.set(launch, [
      { name: "canvas_workflow_get", input: { id: canvas.id } },
      { name: "canvas_workflow_publish", input: { id: canvas.id, expectedRevision: canvas.revision } },
      { name: "canvas_workflow_run", input: { id: canvas.id, expectedRevision: canvas.revision, mode: "published", args: { total: 2 } } },
    ])
    const activityFrames = await timeline.evaluateHandle((root, prompt) => {
      const samples: { label: string; card: boolean; requested: boolean }[] = []
      let frame = 0
      const sample = () => {
        const row = [...root.querySelectorAll('[data-timeline-row] button')]
          .find(button => button.getBoundingClientRect().height > 0 && button.textContent?.includes("运行画布工作流"))
        const user = [...root.querySelectorAll('[data-slot="user-message-text"]')].find(el => el.textContent === prompt)
        samples.push({
          label: row?.textContent?.trim() ?? "",
          card: !!root.querySelector("[data-canvas-card]"),
          requested: !!user,
        })
        frame = requestAnimationFrame(sample)
      }
      sample()
      return () => { cancelAnimationFrame(frame); return samples }
    }, launch)
    await send(launch)
    const runs = async () => (await (await request.get(server.url + "/web/workbench/workflow/runs", { headers })).json() as {
      runs: { runId: string; status: string }[]
    }).runs
    const allowOnce = page.getByRole("button", { name: "允许一次", exact: true })
    await expect(allowOnce).toBeVisible({ timeout: 45_000 })
    await expect(page.locator('[data-slot="permission-header-title"]')).toHaveText("运行画布工作流")
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    await allowOnce.click()
    await expect.poll(async () => {
      return (await runs())[0]?.status
    }, { timeout: 45_000 }).toBe("completed")
    const reply = timeline.getByText("周报已生成，两项交付已复核。", { exact: true })
    await expect(reply).toBeVisible()
    const actions = timeline.locator(".web-response-footer").last()
    await actions.getByRole("button").first().hover()
    await expect(actions.locator(".web-response-actions")).toHaveCSS("opacity", "1")
    const bodyBounds = (await reply.boundingBox())!
    const actionBounds = (await actions.locator(".web-response-actions").boundingBox())!
    const x = Math.max(0, Math.floor(Math.min(bodyBounds.x, actionBounds.x)) - 12)
    const y = Math.max(0, Math.floor(bodyBounds.y) - 12)
    const actionImage = await app.evaluate(async ({ BrowserWindow }, bounds) => {
      const window = BrowserWindow.getAllWindows()[0]
      return (await window.webContents.capturePage(bounds)).toPNG().toString("base64")
    }, { x, y, width: 440, height: Math.ceil(actionBounds.y + actionBounds.height + 10 - y) })
    expect(actionImage.length).toBeGreaterThan(0)
    await writeFile(info.outputPath("workflow-reply-actions.png"), Buffer.from(actionImage, "base64"))
    const history = await activityFrames.evaluate(stop => stop())
    await writeFile(info.outputPath("workflow-tool-frames.json"), JSON.stringify(history))
    const shown = history.filter(frame => frame.requested)
    expect(shown.length).toBeGreaterThan(2)
    expect(shown.every(frame => !frame.label && frame.card)).toBe(true)
    const runId = (await runs())[0].runId
    await page.locator('[data-action="subagents-menu"]').click()
    await page.locator('[data-action="session-card-canvas"]').click()
    const workflowPanel = page.locator('[data-component="canvas-workflow-panel"]')
    await expect(workflowPanel.locator('[data-canvas-group="canvasFinished"] strong')).toContainText(graph.title)
    const activity = timeline.locator(`[data-canvas-card="${canvas.id}"]`).first()
    const disclosure = activity.locator(".canvas-card-heading")
    await disclosure.scrollIntoViewIfNeeded()
    await expect(disclosure).toHaveAttribute("aria-expanded", "false")
    await page.screenshot({ path: info.outputPath("workflow-collapsed.png"), animations: "disabled", scale: "css" })
    await disclosure.click()
    await expect(activity.locator(".canvas-step-list li").first()).toBeVisible()
    await expect(activity.getByRole("button", { name: "运行详情", exact: true })).toBeVisible()
    await page.screenshot({ path: info.outputPath("workflow-in-chat.png"), animations: "disabled", scale: "css" })
    await activity.screenshot({ path: info.outputPath("workflow-expanded.png"), animations: "disabled", scale: "css" })
    await test.step("Switch side tabs without shifting the conversation", async () => {
      const tabs = page.locator(".web-workbench-tabs")
      const agentTab = tabs.getByRole("tab", { name: /子智能体/ })
      const canvasTab = tabs.getByRole("tab", { name: /画布工作流/ })
      const measure = () => disclosure.evaluate((heading) => {
        const timeline = heading.closest('[data-component="session-timeline"]')!
        const body = timeline.querySelector('[data-timeline-row="AssistantPart"] [data-component="markdown"] p')!
        const agent = timeline.querySelector('.web-agent-activity-line')!
        const composer = document.querySelector('[data-component="session-prompt-dock"] [contenteditable="true"]')!
        const tabs = document.querySelector(".web-workbench-tabs")!
        const rect = heading.getBoundingClientRect()
        return {
          viewport: innerWidth,
          navigation: document.querySelector(".web-navigation")!.getBoundingClientRect().width,
          horizontalScroll: [document.scrollingElement, document.querySelector("#root"), document.querySelector(".web-main"), tabs]
            .map(el => el?.scrollLeft),
          x: rect.x, y: rect.y, body: body.getBoundingClientRect().x, agent: agent.getBoundingClientRect().x,
          input: composer.getBoundingClientRect().x, inputWidth: composer.getBoundingClientRect().width,
          split: timeline.getBoundingClientRect().right,
          agentTab: tabs.querySelector('[role="tab"][data-value="subagents"]')!.getBoundingClientRect().x,
          canvasTab: tabs.querySelector('[role="tab"][data-value="canvas-workflows"]')!.getBoundingClientRect().x,
        }
      })
      const measurements = []
      await childLink.click()
      await expect(childPanel).toBeVisible()
      const maxWidth = await app.evaluate(({ BrowserWindow, screen }) => {
        const win = BrowserWindow.getAllWindows()[0]
        if (win.isMaximized()) win.unmaximize()
        return screen.getDisplayMatching(win.getBounds()).workAreaSize.width - 20
      })
      for (const width of [Math.min(1500, maxWidth), Math.min(1280, maxWidth - 80), Math.min(1100, maxWidth - 160)]) {
        await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setContentSize(width, 900), width)
        await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width)
        for (const expanded of [false, true]) {
          if (await disclosure.getAttribute("aria-expanded") !== String(expanded)) await disclosure.click()
          await expect.poll(() => activity.locator(".assistant-process-steps-outer").evaluate((el) => el.getAnimations().length)).toBe(0)
          await disclosure.scrollIntoViewIfNeeded()
          for (const tab of ["subagents", "canvas-workflows", "subagents"]) {
            const selected = tab === "subagents" ? agentTab : canvasTab
            await selected.click()
            await expect(selected).toHaveAttribute("aria-selected", "true")
            await expect(childPanel).toBeVisible({ visible: tab === "subagents" })
            await expect(workflowPanel).toBeVisible({ visible: tab === "canvas-workflows" })
            await expect(disclosure).toHaveAttribute("aria-expanded", String(expanded))
            await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
            measurements.push({ width, expanded, tab, ...await measure() })
            if (width === 1280 && !expanded) {
              await page.screenshot({ path: info.outputPath(`aligned-${tab}.png`), animations: "disabled", scale: "css" })
            }
          }
        }
      }
      await writeFile(info.outputPath("tab-alignment.json"), JSON.stringify(measurements, null, 2))
      for (const sample of measurements) {
        const initial = measurements.find((other) => other.width === sample.width && other.expanded === sample.expanded)!
        expect(Math.abs(sample.x - sample.body), `workflow and message at ${sample.width}px in ${sample.tab}`).toBeLessThanOrEqual(1)
        expect(Math.abs(sample.x - sample.agent)).toBeLessThanOrEqual(1)
        for (const key of ["x", "y", "input", "inputWidth", "split", "agentTab", "canvasTab"] as const) {
          expect(Math.abs(sample[key] - initial[key]), `${key} after selecting ${sample.tab} at ${sample.width}px`).toBeLessThanOrEqual(1)
        }
      }
      await activity.getByRole("button", { name: "运行详情", exact: true }).click()
      await expect(canvasTab).toHaveAttribute("aria-selected", "true")
      await expect(workflowPanel.locator(".wb-log-drawer")).toContainText("已复核 2 项")
      await expect(childPanel).toBeHidden()
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1500, 920))
    })
    await disclosure.click()
    await page.getByRole("button", { name: "收起工作台", exact: true }).click()
    steps.set(deliver, [
      { name: "canvas_workflow_runs", input: { id: canvas.id } },
      { name: "canvas_workflow_status", input: { runId } },
      { name: "canvas_workflow_result", input: { runId } },
      { name: "canvas_workflow_save_result", input: { runId, title: "周报交付", destination: { kind: "page" } } },
      { name: "canvas_workflow_save_result", input: { runId, title: "复核方法", destination: { kind: "experience", when: "整理周报", steps: ["核对事项数量", "发布后检查结果"] } } },
    ])
    await send(deliver)
    await expect.poll(async () => (await list("experience")).find((i) => i.title === "复核方法")?.status, { timeout: 45_000 }).toBe("draft")
    const result = (await list("page")).find((item) => item.title === "周报交付")!
    expect(result.sourceSessionID).toBe(session.id)
    await page.locator('[data-action="activity-library"]').click()
    const library = page.locator('.wb-page[data-page="library"]')
    await library.locator(".wb-main").getByRole("button", { name: "周报交付", exact: true }).click()
    await expect(library.locator(".wb-library-editor")).toContainText("已复核 2 项")
    await library.locator(".wb-page-title-menu").click()
    await page.getByRole("menuitem", { name: "查看来源运行" }).click()
    const log = page.locator(".wb-log-drawer")
    await expect(log).toContainText("已复核 2 项")
    await page.screenshot({ path: info.outputPath("canvas-handoff.png"), animations: "disabled" })
    expect(calls).toContain("canvas_workflow_create")
  } catch (error) {
    if (!page.isClosed()) {
      await writeFile(info.outputPath("client-state.txt"), await page.locator("body").innerText({ timeout: 2000 })).catch(() => {})
      await page.screenshot({ path: info.outputPath("client-state.png"), timeout: 3000 }).catch(() => {})
    }
    throw error
  } finally {
    childGate.resolve()
    answerGate.resolve()
    continuationGate.resolve()
    await info.attach("local-tool-calls", { body: JSON.stringify(calls), contentType: "application/json" })
    await app.close()
    provider.close()
  }
})
