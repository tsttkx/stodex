import { _electron, expect, test } from "@playwright/test"
import { execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { mkdir, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"

const require = createRequire(import.meta.url)

test("canvas definitions are shared while conversation runs stay with their host project", async ({ request }, info) => {
  test.setTimeout(180_000)
  const root = info.outputPath("profile")
  const windowID = "canvas-conversation-test"
  const directories = ["project-alpha", "project-beta"].map((name) => info.outputPath(name))
  await mkdir(resolve(root, "desktop"), { recursive: true })
  await writeFile(resolve(root, "desktop/stodex.settings"), JSON.stringify({ windowIds: [windowID] }))
  await writeFile(resolve(root, "desktop/stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }))
  for (const directory of directories) {
    await mkdir(directory, { recursive: true })
    execFileSync("git", ["init", "--quiet", directory])
    execFileSync("git", ["-C", directory, "-c", "user.name=Stodex QA", "-c", "user.email=qa@localhost",
      "commit", "--quiet", "--allow-empty", "-m", directory])
  }
  const acknowledgement = "流程已执行，结果已写入运行记录。"
  const reviewPrompt = "核对项目乙清单中的两项交付。"
  const reviewGate = Promise.withResolvers<void>()
  const provider = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const review = Buffer.concat(chunks).toString().includes(reviewPrompt)
    if (review) await reviewGate.promise
    const id = crypto.randomUUID()
    const event = (delta: object, finish_reason: "stop" | null = null) => "data: " + JSON.stringify({
      id, object: "chat.completion.chunk", created: 1, model: "local-ui",
      choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n"
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(event({ role: "assistant", content: review ? "两项交付已核对。" : acknowledgement }) + event({}, "stop") + "data: [DONE]\n\n")
  })
  await new Promise<void>((ready) => provider.listen(0, "127.0.0.1", ready))
  const address = provider.address()
  if (!address || typeof address === "string") throw new Error("Local UI provider did not start")
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])],
    cwd: directories[0],
    env: {
      ...process.env,
      STODEX_TEST_ONBOARDING: "1",
      STODEX_TEST_ROOT: root,
      STODEX_FORK_SUBAGENT: "0",
      STODEX_CONFIG_CONTENT: JSON.stringify({
        enabled_providers: ["ui"],
        permission: { "workflow.start": "allow" },
        model: "ui/local-ui", small_model: "ui/local-ui",
        provider: { ui: { name: "Local UI", npm: "@ai-sdk/openai-compatible",
          options: { apiKey: "local-only", baseURL: `http://127.0.0.1:${address.port}/v1` },
          models: { "local-ui": { name: "Local UI", limit: { context: 64000, output: 2048 } } },
        } },
      }),
    },
    timeout: 60_000,
  }).catch((error) => { provider.close(); throw error })
  try {
    const page = await app.firstWindow()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1400, 920))
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const projects = await Promise.all(directories.map(async (directory, index) => {
      const label = index === 0 ? "甲" : "乙"
      const chatTitle = `项目${label}专属会话`
      const graphTitle = `项目${label}工作流`
      const headers = {
        authorization: `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`,
        "x-stodex-directory": directory,
      }
      const session = await request.post(`${server.url}/session`, { headers, data: { title: chatTitle } })
      expect(session.ok()).toBe(true)
      const { id: sessionID } = (await session.json()) as { id: string }
      const prompt = await request.post(`${server.url}/api/session/${sessionID}/prompt`, {
        headers, data: { prompt: { text: `请运行项目${label}的交付检查，并汇总结果。` }, resume: false },
      })
      expect(prompt.ok()).toBe(true)
      const graph = await request.put(`${server.url}/web/workbench/item`, {
        headers,
        data: {
          title: graphTitle,
          description: "通过本地模板生成项目交付结果。",
          sourceSessionID: sessionID,
          data: {
            kind: "workflow", name: "verify-project",
            nodes: [
              { id: "n_start", kind: "start", title: "开始", x: 40, y: 100, agent: "general", prompt: "" },
              ...(index === 1 ? [{ id: "n_review", kind: "llm", title: "核对交付", x: 190, y: 100, agent: "general", prompt: reviewPrompt }] : []),
              { id: "n_template", kind: "template", title: "生成结果", x: 345, y: 100, agent: "general", prompt: `项目${label}验收结果` },
              { id: "n_end", kind: "output", title: "结束", x: 650, y: 100, agent: "general", prompt: "" },
            ],
            edges: [
              ...(index === 1 ? [{ source: "n_start", target: "n_review" }, { source: "n_review", target: "n_template" }]
                : [{ source: "n_start", target: "n_template" }]),
              { source: "n_template", target: "n_end" },
            ],
          },
        },
      })
      expect(graph.ok()).toBe(true)
      return { headers, sessionID, chatTitle, graphTitle, ...(await graph.json() as { id: string; revision: string }) }
    }))
    const [alpha, beta] = projects
    await test.step("Run the real template workflow for the finished group", async () => {
      const started = await request.post(server.url + "/web/workbench/workflow/run", {
        headers: alpha.headers, data: { id: alpha.id, expectedRevision: alpha.revision, sessionID: alpha.sessionID, mode: "draft", args: "sample" },
        timeout: 20_000,
      })
      expect(started.ok(), await started.text()).toBe(true)
      await expect.poll(async () => (await (await request.get(server.url + "/web/workbench/workflow/runs",
        { headers: alpha.headers })).json()).runs[0]?.status).toBe("completed")
    })
    const routeBase = `/server/${Buffer.from("sidecar").toString("base64url")}/session/`
    const switchChat = async (sessionID: string) => {
      const route = routeBase + sessionID
      await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
        `stodex.desktop.window.${windowID}.last-active-url`, route,
      ])
      await page.reload()
      await expect(page.locator('[data-component="session-conversation"]')).toBeVisible()
    }
    await switchChat(alpha.sessionID)
    await expect(page.locator('[data-component="session-timeline"]').getByText(acknowledgement, { exact: true }).first()).toBeVisible()
    const recent = page.locator(".web-history-recent")
    await expect(recent.getByText(alpha.chatTitle, { exact: true })).toBeVisible()
    await expect(recent.getByText(beta.chatTitle, { exact: true })).toHaveCount(0)

    const card = page.locator(`[data-canvas-card="${alpha.id}"]`)
    await expect(card).toBeVisible()
    await expect(page.locator(`[data-canvas-card="${beta.id}"]`)).toHaveCount(0)
    const collapse = card.locator(".canvas-card-heading")
    const rail = page.locator('[data-action="activity-workflows"]')
    await expect(rail.locator("[data-workflow-glyph]")).toBeVisible()
    await expect(collapse.locator("[data-workflow-glyph]")).toBeVisible()
    await expect(collapse).toHaveAttribute("aria-expanded", "false")
    const collapsedHeight = (await card.boundingBox())!.height
    expect(collapsedHeight).toBeLessThanOrEqual(32)
    const press = await collapse.evaluateHandle((heading) => {
      const viewport = heading.closest('[data-component="session-timeline"]')!.querySelector(".scroll-view__viewport")!
      const geometry = () => Array.from(viewport.querySelectorAll<HTMLElement>("[data-timeline-key]"), (row) => ({
        key: row.dataset.timelineKey, height: row.getBoundingClientRect().height,
      }))
      const measure = () => ({
        top: heading.getBoundingClientRect().top, scroll: viewport.scrollTop,
        height: viewport.clientHeight, content: viewport.scrollHeight, viewport: viewport.getBoundingClientRect().top,
        window: [window.innerWidth, window.innerHeight], time: performance.now(),
      })
      const frames: (ReturnType<typeof measure> & { rows?: ReturnType<typeof geometry> })[] = []
      let frame = 0
      const sample = () => {
        const current = measure()
        frames.push(current.top === frames.at(-1)?.top ? current : { ...current, rows: geometry() })
        frame = requestAnimationFrame(sample)
      }
      heading.addEventListener("pointerdown", sample, { capture: true, once: true })
      return { stop: () => { cancelAnimationFrame(frame); frames.push(measure()); return frames } }
    })
    await collapse.click()
    await expect(collapse).toHaveAttribute("aria-expanded", "true")
    await expect(card.getByRole("button", { name: "运行详情", exact: true })).toBeVisible()
    for (const selector of [".canvas-inline-title", ".canvas-step-name"]) {
      const label = card.locator(selector).first()
      await expect(label).toHaveCSS("font-weight", "400")
      await expect(label).toHaveCSS("font-family", /^"Noto Sans SC",/)
      await expect(label).toHaveCSS("color", "rgb(41, 42, 45)")
    }
    await expect(card.locator(".canvas-step-list li")).toHaveCount(3)
    await expect.poll(() => card.locator(".assistant-process-steps-outer").evaluate((element) => element.getAnimations().length)).toBe(0)
    const expansion = await press.evaluate((recording) => recording.stop())
    await press.dispose()
    await writeFile(info.outputPath("workflow-expansion-frames.json"), JSON.stringify(expansion, null, 2))
    expect(expansion.length).toBeGreaterThan(1)
    const headingDrift = Math.max(...expansion.map((frame) => Math.abs(frame.top - expansion[0].top)))
    const expandedHeight = (await card.boundingBox())!.height
    expect(headingDrift).toBeLessThanOrEqual(2)
    expect(expandedHeight).toBeLessThan(215)
    await collapse.click()
    await expect(collapse).toHaveAttribute("aria-expanded", "false")
    const openPanel = async () => {
      await page.locator('[data-action="subagents-menu"]').click()
      await page.locator('[data-action="session-card-canvas"]').click()
      await expect(page.locator('[data-component="canvas-workflow-panel"]')).toBeVisible()
    }
    await openPanel()
    const panel = page.locator('[data-component="canvas-workflow-panel"]')
    const drafts = panel.locator('[data-canvas-group="canvasDrafting"]')
    const ended = panel.locator('[data-canvas-group="canvasFinished"]')
    await expect(drafts.getByRole("heading")).toHaveText("制作中 · 2")
    await expect(ended.getByRole("heading")).toHaveText("已结束 · 1")
    const row = ended.locator(".web-subagents-row")
    await expect(row.locator("strong")).toHaveText(alpha.graphTitle)
    await expect(row.locator("time")).toBeVisible()
    const sidebarRowHeight = (await row.boundingBox())!.height
    expect(sidebarRowHeight).toBeLessThanOrEqual(44)
    await writeFile(info.outputPath("workflow-layout.json"), JSON.stringify({ collapsedHeight, expandedHeight, headingDrift, sidebarRowHeight }))
    await drafts.getByRole("button", { name: "制作中 · 2" }).click()
    await expect(drafts.locator(".web-subagents-row:visible")).toHaveCount(0)
    await drafts.getByRole("button", { name: "制作中 · 2" }).click()
    await expect(drafts.getByText(alpha.graphTitle, { exact: true })).toBeVisible()
    await expect(drafts.getByText(beta.graphTitle, { exact: true })).toBeVisible()
    await expect(ended.getByText(beta.graphTitle, { exact: true })).toHaveCount(0)
    await expect(page.locator('[data-activity-icon="workflow"] [data-workflow-glyph]:visible').first()).toBeVisible()
    await page.screenshot({ path: info.outputPath("canvas-compact.png"), animations: "disabled", scale: "css" })
    await collapse.click()
    await page.mouse.move(10, 900)
    await page.screenshot({ path: info.outputPath("canvas-session-and-panel.png"), animations: "disabled", scale: "css" })
    const bounds = (await card.boundingBox())!
    const detail = (await card.locator(".canvas-inline-detail").boundingBox())!
    await page.screenshot({ path: info.outputPath("workflow-detail.png"), animations: "disabled",
      clip: { x: bounds.x - 4, y: bounds.y - 4, width: Math.min(bounds.width, detail.width + 24), height: bounds.height + 8 } })
    await row.click()
    await expect(panel.locator(".wb-log-drawer")).toContainText("项目甲验收结果")
    await panel.locator(".wb-log-heading button").click()
    await expect(row.locator(".canvas-unread")).toHaveCount(0)
    await test.step("Drag the right pane across narrow and wide message columns", async () => {
      const width = await app.evaluate(({ BrowserWindow, screen }) => {
        const win = BrowserWindow.getAllWindows()[0]
        if (win.isMaximized()) win.unmaximize()
        const width = Math.min(1540, screen.getDisplayMatching(win.getBounds()).workAreaSize.width - 20)
        win.setContentSize(width, 900)
        return width
      })
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width)
      const agentTab = page.getByRole("tab", { name: /子智能体/ })
      const canvasTab = page.getByRole("tab", { name: /画布工作流/ })
      const handle = page.locator('[data-component="session-conversation"] > [role="separator"]')
      await page.locator('[data-action="workbench-add"]').click()
      await page.getByRole("menuitem", { name: "子智能体", exact: true }).click()
      await expect(agentTab).toHaveAttribute("aria-selected", "true")
      const probe = await collapse.evaluateHandle((heading) => {
        const timeline = heading.closest('[data-component="session-timeline"]')!
        const viewport = timeline.querySelector(".scroll-view__viewport")!
        const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect()
        const measure = () => {
          const pane = box('[data-component="session-workbench"]')
          const header = box(".web-workbench-header")
          const input = box('[data-component="session-composer"]')
          return {
            width: timeline.getBoundingClientRect().width,
            workflow: heading.getBoundingClientRect().x,
            body: timeline.querySelector('[data-component="markdown"] p')!.getBoundingClientRect().x,
            pane: pane.x, header: header.x, headerRight: header.right, paneRight: pane.right,
            composer: input.x, composerWidth: input.width,
            overflow: viewport.scrollWidth - viewport.clientWidth,
          }
        }
        const history: ReturnType<typeof measure>[] = []
        let frame = 0
        const sample = () => {
          history.push(measure())
          frame = requestAnimationFrame(sample)
        }
        sample()
        return {
          measure, stop: () => { cancelAnimationFrame(frame); return history },
        }
      })
      const geometry = () => probe.evaluate((value) => value.measure())
      const frames = []
      const settled = () => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
      const wide = Math.min(872, Number(await handle.getAttribute("aria-valuemax")) - 8)
      for (const [index, width] of [wide, 560, 375, 320, Math.min(705, wide)].entries()) {
        const dragTab = index % 2 === 0 ? agentTab : canvasTab
        await dragTab.click()
        await expect(dragTab).toHaveAttribute("aria-selected", "true")
        await settled()
        const grip = (await handle.boundingBox())!
        const x = grip.x + grip.width / 2
        const y = grip.y + grip.height / 2
        const start = await geometry()
        await page.mouse.move(x, y)
        await page.mouse.down()
        for (const fraction of [0.5, 1]) {
          await page.mouse.move(x + (width - start.width) * fraction, y, { steps: 6 })
          await settled()
          frames.push({ state: "drag", ...await geometry(), target: start.width + (width - start.width) * fraction })
        }
        await page.mouse.up()
        await settled()
        const released = await geometry()
        frames.push({ state: "release", ...released, target: width })
        for (const tab of [canvasTab, agentTab]) {
          await tab.click()
          await expect(tab).toHaveAttribute("aria-selected", "true")
          await expect(panel).toBeVisible({ visible: tab === canvasTab })
          await settled()
          frames.push({ state: tab === canvasTab ? "workflow" : "agent", ...await geometry(), target: width })
          if (tab === canvasTab && width === 375) {
            const clip = await collapse.evaluate((heading) => {
              const timeline = heading.closest('[data-component="session-timeline"]')!
              const x = Math.floor(timeline.getBoundingClientRect().left)
              const y = Math.floor(document.querySelector(".web-workbench-header")!.getBoundingClientRect().top)
              const bottom = Math.max(timeline.querySelector('[data-component="markdown"] p')!.getBoundingClientRect().bottom, heading.closest("section")!.getBoundingClientRect().bottom)
              return { x, y, width: window.innerWidth - x, height: Math.min(window.innerHeight, Math.ceil(bottom) + 20) - y }
            })
            await page.screenshot({ path: info.outputPath("narrow-conversation.png"), animations: "disabled", scale: "css", clip })
          }
        }
      }
      const liveFrames = await probe.evaluate((value) => value.stop())
      await probe.dispose()
      await writeFile(info.outputPath("divider-frames.json"), JSON.stringify(liveFrames))
      await writeFile(info.outputPath("divider-alignment.json"), JSON.stringify(frames, null, 2))
      expect(liveFrames.length).toBeGreaterThan(2)
      for (const frame of [...liveFrames, ...frames]) {
        expect(Math.abs(frame.header - frame.pane), JSON.stringify(frame)).toBeLessThanOrEqual(1)
        expect(Math.abs(frame.headerRight - frame.paneRight)).toBeLessThanOrEqual(1)
        expect(Math.abs(frame.workflow - frame.body), JSON.stringify(frame)).toBeLessThanOrEqual(1)
        expect(frame.overflow).toBeLessThanOrEqual(1)
      }
      for (const frame of frames) {
        expect(Math.abs(frame.width - frame.target), JSON.stringify(frame)).toBeLessThanOrEqual(1)
        if (frame.state === "drag") continue
        const release = frames.find((other) => other.target === frame.target && other.state === "release")!
        expect(Math.abs(frame.composer - release.composer)).toBeLessThanOrEqual(1)
        expect(Math.abs(frame.composerWidth - release.composerWidth)).toBeLessThanOrEqual(1)
      }
    })
    await page.getByRole("button", { name: "收起工作台", exact: true }).click()
    await expect(panel).toBeHidden()

    await rail.click()
    await expect(rail).toHaveAttribute("aria-pressed", "true")
    expect(await rail.locator("[data-workflow-source]").evaluate((node) => getComputedStyle(node).fill)).not.toBe("none")
    const library = page.locator('.wb-page[data-page="workflows"]')
    await expect(library.getByText("所有项目", { exact: true })).toHaveCount(0)
    await expect(library.getByRole("heading", { name: alpha.graphTitle, exact: true })).toBeVisible()
    await library.getByRole("heading", { name: beta.graphTitle, exact: true }).click()
    await expect(library.getByLabel("标题", { exact: true })).toHaveValue(beta.graphTitle)
    await library.getByRole("button", { name: "适应画布", exact: true }).click()
    const cards = library.locator("article.wb-node")
    await expect(cards).toHaveCount(4)
    const cardBounds = await cards.evaluateAll((nodes) => nodes.map(node => {
      const { left, right } = node.getBoundingClientRect()
      return { left, right }
    }))
    for (const [index, card] of cardBounds.slice(1).entries()) expect(card.left - cardBounds[index]!.right).toBeGreaterThan(12)
    await page.screenshot({ path: info.outputPath("arranged-canvas.png"), animations: "disabled", scale: "css" })
    const crossRun = await request.post(`${server.url}/web/workbench/workflow/run`, {
      headers: beta.headers, data: { id: beta.id, expectedRevision: beta.revision, sessionID: alpha.sessionID, mode: "draft", args: "sample" },
    })
    expect(crossRun.status()).toBe(400)

    await switchChat(beta.sessionID)
    await expect(recent.getByText(beta.chatTitle, { exact: true })).toBeVisible()
    await expect(recent.getByText(alpha.chatTitle, { exact: true })).toHaveCount(0)
    await openPanel()
    await expect(panel.getByText(beta.graphTitle, { exact: true })).toBeVisible()
    await expect(drafts.getByText(alpha.graphTitle, { exact: true })).toBeVisible()
    await expect(ended.getByText(alpha.graphTitle, { exact: true })).toHaveCount(0)
    await test.step("The running node and sidebar row reflect the same live execution", async () => {
      const reads: { at: number; directory?: string; states: string[] }[] = []
      page.on("response", async (response) => {
        if (new URL(response.url()).pathname !== "/web/workbench/workflow/runs" || !response.ok()) return
        const list = await response.json().catch(() => undefined) as { runs: { status: string }[] } | undefined
        if (list) reads.push({ at: Date.now(), directory: new URL(response.url()).searchParams.get("directory") ??
          response.request().headers()["x-stodex-directory"], states: list.runs.map((run) => run.status) })
      })
      const started = await request.post(server.url + "/web/workbench/workflow/run", {
        headers: beta.headers, data: { id: beta.id, expectedRevision: beta.revision, sessionID: beta.sessionID, mode: "draft", args: "sample" },
      })
      expect(started.ok(), await started.text()).toBe(true)
      const running = panel.locator('[data-canvas-group="canvasRunning"]')
      const progress = page.locator(`[data-canvas-card="${beta.id}"] .canvas-card-heading`)
      await expect.poll(async () => {
        const list = await request.get(server.url + "/web/workbench/workflow/runs", { headers: beta.headers })
        const data = await list.json() as { runs: { nodeTrace?: { node: string; status: string }[] }[] }
        return data.runs[0]?.nodeTrace?.find((step) => step.node === "n_review")?.status
      }).toBe("running")
      try {
        await expect(running.getByRole("heading")).toHaveText("运行中 · 1")
      } finally {
        await writeFile(info.outputPath("running-count.json"), JSON.stringify({
          reads, directory: directories[1], visibility: await page.evaluate(() => document.visibilityState),
          label: await page.evaluate(() => document.querySelector('[data-canvas-group="canvasRunning"] h3')?.textContent ?? null),
        }))
      }
      await expect(running.locator(".canvas-panel-item[data-state=running] .canvas-run-icon")).toBeVisible()
      await expect(progress).toContainText("2/4", { timeout: 30_000 })
      await progress.click()
      await expect(page.locator(`[data-canvas-card="${beta.id}"] li[data-state="running"]`)).toContainText("核对交付")
      await page.screenshot({ path: info.outputPath("running-conversation.png"), animations: "disabled", scale: "css" })
      reviewGate.resolve()
      await expect(progress).toContainText("运行成功", { timeout: 45_000 })
      await expect(ended.locator(".canvas-panel-item[data-state=completed] strong")).toHaveText(beta.graphTitle)
    })
    await test.step("Two project conversations run the same publication with distinct run records", async () => {
      const publication = await request.post(server.url + "/web/workbench/workflow", {
        headers: alpha.headers, data: { id: alpha.id, expectedRevision: alpha.revision },
      })
      expect(publication.ok(), await publication.text()).toBe(true)
      expect((await publication.json()).revision).toBe(alpha.revision)
      const session = await request.post(server.url + "/session", { headers: alpha.headers, data: { title: "甲项目第二个会话" } })
      expect(session.ok()).toBe(true)
      const second = (await session.json() as { id: string }).id
      const records: { runId: string; sessionID: string }[] = []
      for (const sessionID of [alpha.sessionID, second]) {
        const started = await request.post(server.url + "/web/workbench/workflow/run", {
          headers: alpha.headers, data: { id: alpha.id, expectedRevision: alpha.revision, sessionID, mode: "published", args: "验收" },
        })
        expect(started.ok(), await started.text()).toBe(true)
        const { runId } = await started.json() as { runId: string }
        await expect.poll(async () => {
          const response = await request.get(server.url + "/web/workbench/workflow/runs", {
            headers: alpha.headers, params: { id: alpha.id, runId },
          })
          expect(response.ok()).toBe(true)
          return (await response.json()).runs[0]
        }).toMatchObject({
          runId, hostSessionID: sessionID, status: "completed",
          canvas: { itemID: alpha.id, revision: alpha.revision, mode: "published" },
          returnValue: { n_end: { n_template: "项目甲验收结果" } },
        })
        const other = await request.get(server.url + "/web/workbench/workflow/runs", {
          headers: beta.headers, params: { runId },
        })
        expect(other.ok()).toBe(true)
        expect((await other.json()).runs).toEqual([])
        records.push({ runId, sessionID })
      }
      expect(records[0].runId).not.toBe(records[1].runId)
      await writeFile(info.outputPath("published-runs.json"), JSON.stringify({ workflowID: alpha.id, revision: alpha.revision, records }, null, 2))
    })
    await test.step("Reopen the shared definition from beta and inspect alpha's draft and published history", async () => {
      await rail.click()
      await library.getByRole("heading", { name: alpha.graphTitle, exact: true }).click()
      await library.getByRole("button", { name: "运行历史", exact: true }).click()
      const history = page.locator(".wb-studio-run-history")
      await expect(history.getByRole("listitem")).toHaveCount(3)
      await expect(history.getByText("测试运行 #1", { exact: true })).toBeVisible()
      await expect(history.getByText("发布运行 #1", { exact: true })).toBeVisible()
      await expect(history.getByText("发布运行 #2", { exact: true })).toBeVisible()
      await expect(history.locator("[title]").filter({ hasText: "project-alpha" })).toHaveCount(3)
      await history.getByRole("button", { name: /发布运行 #2/ }).click()
      await expect(library.locator(".wb-log-drawer")).toContainText("项目甲验收结果")
      await expect(library.locator(".wb-studio-review-canvas article.wb-node").first()).toBeVisible()
    })
    expect(errors).toEqual([])
  } finally {
    reviewGate.resolve()
    await app.close()
    provider.close()
  }
})
