import { _electron, expect, test, type Locator, type TestInfo } from "@playwright/test"
import { createRequire } from "node:module"
import { execFile, execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import type { SessionMessage } from "@stodex-ai/sdk/v2"
import { spawnServerProcess } from "../src/main/server-process"
import { fixture } from "../../app/e2e/smoke/session-timeline.fixture"
import { mockStodexServer } from "../../app/e2e/utils/mock-server"
import { verifyWorkspaceReview } from "../../app/e2e/utils/workspace-review"
import { installSseTransport } from "../../app/e2e/utils/sse-transport"
import {
  assistantMessage,
  historyMessages,
  messageUpdated,
  partDelta,
  partUpdated,
  session,
  sessionID,
  status,
  textPart,
  toolPart,
  userMessage,
  userText,
} from "../../app/e2e/performance/timeline-stability/fixture"

const require = createRequire(import.meta.url)

async function evidence(info: TestInfo, name: string, value: unknown) {
  const path = info.outputPath(`${name}.json`)
  await writeFile(path, JSON.stringify(value, null, 2))
  await info.attach(name, { path, contentType: "application/json" })
}

async function watchTimelineContent(viewport: Locator) {
  return viewport.evaluateHandle(element => {
    let frame = 0
    let samples = 0
    const blank: number[] = []
    const sample = () => {
      samples++
      const view = element.getBoundingClientRect()
      const intersects = (rect: DOMRect) => rect.height > 1 && rect.bottom > view.top && rect.top < view.bottom
      const visible = Array.from(element.querySelectorAll("[data-timeline-key]")).some(row => {
        const body = row.firstElementChild
        if (!body || !intersects(row.getBoundingClientRect()) || !body.checkVisibility({ contentVisibilityAuto: true })) return false
        const text = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
        const range = document.createRange()
        while (text.nextNode()) {
          if (!text.currentNode.textContent?.trim()) continue
          range.selectNodeContents(text.currentNode)
          if (intersects(range.getBoundingClientRect())) return true
        }
        return Array.from(body.querySelectorAll("img,canvas,svg")).some(node => intersects(node.getBoundingClientRect()))
      })
      if (!visible) blank.push(element.scrollTop)
      frame = requestAnimationFrame(sample)
    }
    sample()
    return () => {
      cancelAnimationFrame(frame)
      return { samples, blank }
    }
  })
}

async function startTimelineTrace(application: Awaited<ReturnType<typeof _electron.launch>>) {
  await application.evaluate(({ contentTracing }) =>
    contentTracing.startRecording({
      included_categories: [
        "devtools.timeline", "blink.user_timing", "v8.execute", "toplevel",
        "disabled-by-default-devtools.timeline", "disabled-by-default-v8.cpu_profiler",
      ],
      excluded_categories: ["*"],
    }),
  )
}

async function launch(profile: string, port?: number) {
  const started = performance.now()
  const application = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")],
    env: {
      ...process.env,
      STODEX_TEST_ONBOARDING: "1",
      STODEX_TEST_ROOT: profile,
      ...(port ? { STODEX_PORT: String(port) } : {}),
    },
    timeout: 60000,
  })
  const page = await application.firstWindow()
  await page.emulateMedia({ colorScheme: "light" })
  // Keep the native client viewport consistent on runners with smaller work areas.
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000))
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  return { application, page, errors, started }
}

async function profile(info: TestInfo, server?: string) {
  const root = info.outputPath("profile")
  await mkdir(resolve(root, "desktop"), { recursive: true })
  await writeFile(
    resolve(root, "desktop/stodex.settings"),
    JSON.stringify({
      windowIds: ["desktop-test-window"],
      ...(server ? { defaultServerUrl: server } : {}),
    }),
  )
  await writeFile(
    resolve(root, "desktop/stodex.global.dat"),
    JSON.stringify({
      language: JSON.stringify({ locale: "en" }),
      ...(server ? { server: JSON.stringify({ list: [server] }) } : {}),
    }),
  )
  return root
}

test("groups child activity and multi-file patches and puts one scoped change card before the response actions", async ({}, info) => {
  const port = 45839
  const server = `http://127.0.0.1:${port}`
  const desktop = await launch(await profile(info, server), port)
  const page = desktop.page
  const childID = "ses_activity_details"
  type Reply = Extract<SessionMessage, { type: "assistant" }>
  const reply = (id: string, time: number, content: Reply["content"]): Reply => ({
    id, type: "assistant", time: { created: time, completed: time + 1 }, finish: "stop",
    agent: "general", model: { providerID: "stodex", id: "claude-opus-4-6" }, content,
  })
  const prose = (id: string, text: string) => ({ type: "text" as const, id, text })
  const tool = (id: string, name: string, input: Record<string, unknown>, structured: Record<string, unknown> = {}): Reply["content"][number] => ({
    id, type: "tool", name, provider: { executed: false }, time: { created: 2100, completed: 2200 },
    state: { status: "completed", input, structured, outputPaths: [], content: [{ type: "text", text: "console output\n".repeat(8) }] },
  })
  const file = (name: string, additions: number) => ({
    file: name, filePath: name, additions, deletions: 0,
    patch: `--- a/${name}\n+++ b/${name}\n@@ -0,0 +1,${additions} @@\n${"+new line\n".repeat(additions)}`,
  })
  const user: SessionMessage = { type: "user", id: "msg_activity_user", text: "我说的是 上面的agent 项目", time: { created: 1000 } }
  const root: SessionMessage[] = [
    user, reply("msg_activity_patch", 2000, [tool("patch_three", "apply_patch", {}, {
      files: [file("engine.py", 1), file("api.py", 2), file("report.py", 3)],
    })]),
    { type: "user", id: "msg_task_notification_progress", time: { created: 3000 },
      text: "<task-notification><task-id>job_1</task-id><status>completed</status><summary>Background checks completed</summary></task-notification>" },
    reply("msg_activity_final", 4000, [
      tool("patch_two", "apply_patch", {}, { files: [file("api.py", 4), file("notes.md", 1)] }),
      prose("final", "The four files are ready."),
    ]),
  ]
  const child: SessionMessage[] = [
    user, reply("msg_child_scan", 2000, [prose("intro", "Inspecting the source."), tool("glob", "glob", { pattern: "*.py" })]),
    reply("msg_child_read", 3000, [
      tool("read", "read", { filePath: "engine.py" }), tool("run", "bash", { command: "check-engine" }),
      { id: "think", type: "reasoning", text: "Checking the results" },
      prose("middle", "The first check passed."), tool("second", "read", { filePath: "next.py" }),
      prose("done", "Child review complete."),
    ]),
  ]
  try {
    process.env.PLAYWRIGHT_SERVER_PORT = String(port)
    await installSseTransport(page, { server, retry: 20 })
    await mockStodexServer(page, {
      sessions: [session(), { ...session(), id: childID, parentID: sessionID, title: "Review engine" }],
      provider: fixture.provider, directory: session().directory, project: fixture.project, pageMessages: () => ({ items: [] }),
    })
    await page.route(url => url.pathname === `/api/session/${sessionID}/agent-tasks`, route => route.fulfill({
      headers: { "access-control-allow-origin": "*" }, json: { data: [{
        taskID: "task_activity_1", childID, parentID: sessionID, name: "Review engine",
        description: "Inspect source", agent: "general", state: "completed", timeCreated: 1000, timeUpdated: 4000,
      }] },
    }))
    await page.route(url => [`/api/session/${sessionID}/message`, `/api/session/${childID}/message`].includes(url.pathname),
      route => route.fulfill({ headers: { "access-control-allow-origin": "*" },
        json: { data: (new URL(route.request().url()).pathname.includes(childID) ? child : root).toReversed(), cursor: {} } }))
    await page.addInitScript(route => localStorage.setItem("stodex.desktop.window.desktop-test-window.last-active-url", route),
      `/server/${Buffer.from(server).toString("base64url")}/session/${sessionID}`)
    await page.reload()
    const timeline = page.locator('[data-component="session-timeline"]')
    const card = timeline.locator(".web-edit-summary")
    await expect(card).toHaveCount(1)
    await expect(card).toContainText(/4 files/i)
    await expect(card).toContainText("+11")
    await expect(card.locator('[data-slot="session-turn-diff-trigger"]')).toHaveCount(3)
    expect(await timeline.getByText("The four files are ready.").evaluate(el =>
      !!(el.compareDocumentPosition(document.querySelector(".web-edit-summary")!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true)
    expect(await card.evaluate(el => !!(el.compareDocumentPosition(document.querySelector(".web-response-footer")!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true)
    await card.locator('[data-slot="session-turn-diffs-more"]').click()
    await expect(card.locator('[data-slot="session-turn-diff-trigger"]')).toHaveCount(4)
    await expect(card.getByTitle("api.py", { exact: true })).toContainText("+6")
    await card.locator('[data-slot="session-turn-diffs-more"]').click()
    await expect(card.locator('[data-slot="session-turn-diff-trigger"]')).toHaveCount(3)
    const edits = timeline.locator(".assistant-process-header").filter({ hasText: "Edited 3 files" })
    await expect(edits).toHaveAttribute("aria-expanded", "false")
    await expect(timeline.locator('[data-edit-file="engine.py"]')).toHaveCount(0)
    await edits.click()
    await expect(timeline.locator('[data-edit-file="engine.py"]')).toBeVisible()
    await edits.click()
    await expect(timeline.locator(".web-response-footer .web-response-actions")).toHaveCSS("opacity", "1")
    await expect(timeline.locator(".web-response-footer time")).toHaveText(/\d\d:\d\d/)
    await expect(page.getByText("4 Files Changed", { exact: true })).toBeVisible()
    await page.screenshot({ path: info.outputPath("turn-file-summary.png") })
    const body = (await timeline.getByText("The four files are ready.", { exact: true }).boundingBox())!
    const bounds = (await card.boundingBox())!
    const actions = (await timeline.locator(".web-response-footer").boundingBox())!
    expect(actions.y).toBeGreaterThanOrEqual(bounds.y + bounds.height - 1)
    expect(actions.y - bounds.y - bounds.height).toBeLessThan(20)
    await page.screenshot({ path: info.outputPath("file-summary-detail.png"), scale: "css",
      clip: { x: bounds.x - 8, y: body.y - 4, width: bounds.width + 16, height: actions.y + actions.height - body.y + 8 } })
    const bubble = timeline.locator('[data-slot="user-message-text"]').first()
    const userActions = timeline.locator(".web-user-actions").first()
    await bubble.hover()
    await expect(userActions).toHaveCSS("opacity", "1")
    await expect(userActions.getByRole("button")).toHaveCount(3)
    const geometry = (row: Locator) => row.getByRole("button").evaluateAll(buttons => buttons.map(button => {
      const rect = button.getBoundingClientRect()
      const svg = button.querySelector("svg")!
      return [rect.width, rect.height, svg.getBoundingClientRect().width, getComputedStyle(svg).strokeWidth]
    }))
    expect(await geometry(userActions)).toEqual(Array(3).fill([28, 28, 16, "1.7px"]))
    expect(await geometry(timeline.locator(".web-response-footer"))).toEqual(Array(5).fill([28, 28, 16, "1.7px"]))
    const bubbleRect = (await bubble.boundingBox())!
    const userRect = (await userActions.boundingBox())!
    expect(Math.abs(bubbleRect.x + bubbleRect.width - userRect.x - userRect.width)).toBeLessThan(1)
    await userActions.getByRole("button", { name: "Revert message" }).hover()
    await page.screenshot({ path: info.outputPath("user-message-actions.png"), scale: "css",
      clip: { x: bubbleRect.x - 8, y: bubbleRect.y - 5, width: bubbleRect.width + 16, height: userRect.y + userRect.height - bubbleRect.y + 12 } })
    await page.locator('[data-action="subagents-menu"]').click()
    await page.locator('[data-action="subagents-toggle"]').click()
    await page.locator(`button[data-subagent-session-id="${childID}"]`).click()
    const panel = page.locator('[data-component="web-subagent-detail"]')
    const groups = panel.locator(".assistant-process-header")
    await expect(groups).toHaveCount(2)
    await expect(groups.first()).toContainText("Inspected 2 files")
    await expect(groups.first()).toContainText("Ran a command")
    await expect(groups.nth(1)).toContainText("Inspected a file")
    await expect(panel.getByText("The first check passed.", { exact: true })).toBeVisible()
    await expect(panel.locator(".web-tool-row")).toHaveCount(0)
    await groups.first().click()
    const read = panel.locator('[data-timeline-part-id="read"] .web-tool-row').first()
    await page.emulateMedia({ reducedMotion: "no-preference" })
    await read.click()
    const trace = await read.evaluate(async button => {
      const panel = document.getElementById(button.getAttribute("aria-controls")!)!
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      await frame()
      await Promise.allSettled(panel.getAnimations().map(animation => animation.finished))
      const expanded = panel.getBoundingClientRect().height
      const content = panel.firstElementChild!
      const layout = () => ({
        rows: getComputedStyle(panel).gridTemplateRows,
        children: content.childElementCount,
        scrollHeight: content.scrollHeight,
        running: panel.getAnimations().map(animation => animation.playState),
      })
      const layoutFrames = [layout()]
      ;(button as HTMLButtonElement).click()
      const samples = [panel.getBoundingClientRect().height]
      const times = [performance.now()]
      layoutFrames.push(layout())
      const duration = getComputedStyle(panel).transitionDuration
      for (let i = 0; i < 40 && samples.at(-1)! > 0; i++) {
        await frame()
        samples.push(panel.getBoundingClientRect().height)
        times.push(performance.now())
        layoutFrames.push(layout())
      }
      return { expanded, samples, times, layoutFrames, duration, connected: panel.isConnected, closed: panel.inert }
    })
    await evidence(info, "nested-collapse", trace)
    expect(trace.closed).toBe(true)
    expect(trace.samples.some(h => h > 0 && h < trace.expanded - 1)).toBe(true)
    expect(trace.samples.at(-1)).toBe(0)
    await read.click()
    await read.click()
    await read.click()
    await expect(read).toHaveAttribute("aria-expanded", "true")
    await expect(panel.locator(".web-output-box pre")).toBeVisible()
    await page.emulateMedia({ reducedMotion: "reduce" })
    expect(await read.evaluate(button => getComputedStyle(document.getElementById(button.getAttribute("aria-controls")!)!).transitionDuration)).toBe("0s")
    await groups.first().click()
    await expect(groups.first()).toHaveAttribute("aria-expanded", "false")
    await page.screenshot({ path: info.outputPath("child-grouped.png") })
    expect(desktop.errors).toEqual([])
  } finally {
    await desktop.application.close()
  }
})

test("opens chat images in a full-window gallery, zooms, downloads the original and returns to the transcript", async ({}, info) => {
  const port = 45840
  const server = `http://127.0.0.1:${port}`
  const desktop = await launch(await profile(info, server), port)
  const page = desktop.page
  try {
    const pictures = await page.evaluate(() => [[640, 360], [480, 620]].map(([width, height], index) => {
      const canvas = document.createElement("canvas")
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext("2d")!
      ctx.fillStyle = index ? "#e7e8e9" : "#e3edf6"
      ctx.fillRect(0, 0, width, height)
      ctx.fillStyle = index ? "#444952" : "#294963"
      ctx.fillRect(32, 32, width - 64, 4)
      ctx.font = "28px sans-serif"
      ctx.fillText(index ? "Portrait" : "Landscape", 32, 86)
      return canvas.toDataURL()
    }))
    const names = ["landscape.png", "portrait.png"]
    const prompt = userMessage([userText("View both images"), ...pictures.map((url, i) => ({
      type: "file" as const, id: "prt_image_" + i, url, mime: "image/png", filename: names[i],
    }))])
    process.env.PLAYWRIGHT_SERVER_PORT = String(port)
    await installSseTransport(page, { server, retry: 20 })
    await mockStodexServer(page, {
      sessions: [session()], provider: fixture.provider, directory: session().directory, project: fixture.project,
      pageMessages: () => ({ items: [prompt, assistantMessage([textPart("prt_picture", `![Inline landscape](${pictures[0]})`)])] }),
    })
    await page.addInitScript(route => localStorage.setItem("stodex.desktop.window.desktop-test-window.last-active-url", route),
      `/server/${Buffer.from(server).toString("base64url")}/session/${sessionID}`)
    await page.reload()
    await expect(page.locator('[data-header-icon="right-panel"]')).toBeVisible()
    await expect(page.locator('[data-action="share-session"]')).toBeVisible()
    const activity = page.locator('[data-component="web-image-activity"]')
    await activity.locator(".assistant-process-header").click()
    const thumb = activity.getByRole("button", { name: names[1], exact: true })
    await thumb.click()
    const viewer = page.locator('[data-component="image-preview"]')
    const picture = viewer.locator('[data-slot="image-preview-image"]')
    const scale = viewer.locator('[data-slot="image-preview-scale"]')
    await expect(picture).toHaveAttribute("alt", names[1])
    await expect(scale).toHaveText("100%")
    expect(await viewer.evaluate(el => {
      const rect = el.getBoundingClientRect()
      return Math.abs(rect.width - innerWidth) < 2 && Math.abs(rect.height - innerHeight) < 2
    })).toBe(true)
    await viewer.getByRole("button", { name: "Zoom in", exact: true }).click()
    await expect.poll(() => scale.innerText()).not.toBe("100%")
    await viewer.getByRole("button", { name: "Zoom out", exact: true }).click()
    await expect(scale).toHaveText("100%")
    await picture.hover()
    await page.mouse.wheel(0, -190)
    await expect.poll(() => scale.innerText()).not.toBe("100%")
    await viewer.getByRole("button", { name: "Fit image to window" }).click()
    await expect(scale).toHaveText("100%")
    await viewer.getByRole("button", { name: "Previous image" }).click()
    await expect(picture).toHaveAttribute("alt", names[0])
    await expect(viewer.getByRole("button", { name: "Previous image" })).toHaveCount(0)
    await page.keyboard.press("ArrowRight")
    await expect(picture).toHaveAttribute("alt", names[1])
    await expect(viewer.getByRole("button", { name: "Next image" })).toHaveCount(0)
    const saved = info.outputPath("portrait.png")
    await desktop.application.evaluate(({ BrowserWindow }, path) => {
      BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_event, item) => item.setSavePath(path))
    }, saved)
    await viewer.getByRole("button", { name: "Download image" }).click()
    await expect.poll(async () => (await readFile(saved).catch(() => Buffer.alloc(0))).toString("base64")).toBe(pictures[1].split(",")[1])
    await page.screenshot({ path: info.outputPath("image-gallery.png") })
    await page.keyboard.press("Escape")
    await expect(viewer).toHaveCount(0)
    await expect(thumb).toBeFocused()
    const markdown = page.locator('img[data-preview-image][alt="Inline landscape"]')
    await markdown.focus()
    await markdown.press("Enter")
    await expect(picture).toHaveAttribute("alt", "Inline landscape")
    await viewer.getByRole("button", { name: "Close", exact: true }).click()
    await expect(viewer).toHaveCount(0)
    await expect(markdown).toBeFocused()
    expect(desktop.errors).toEqual([])
  } finally {
    await desktop.application.close()
  }
})

test("project folder disclosure moves adjacent rows continuously", async ({}, info) => {
  const port = 45828
  const server = `http://127.0.0.1:${port}`
  const root = await profile(info, server)
  const entries = ["ts5", "other"].map(name => ({ worktree: "D:/projects/" + name, expanded: false }))
  await writeFile(resolve(root, "desktop/stodex.global.dat"), JSON.stringify({
    language: JSON.stringify({ locale: "en" }),
    server: JSON.stringify({ list: [server], projects: { [server]: entries, local: entries } }),
  }))
  const desktop = await launch(root, port)
  const page = desktop.page
  try {
    process.env.PLAYWRIGHT_SERVER_PORT = String(port)
    const sessions = Array.from({ length: 15 }, (_, index) => session({
      id: index === 0 ? sessionID : "ses_folder_" + index,
      directory: "D:/projects/ts5", title: "Project conversation " + index,
    }))
    const other = session({ id: "ses_folder_other", directory: "D:/projects/other", title: "Other project conversation" })
    await mockStodexServer(page, {
      sessions: [...sessions, other], directory: sessions[0].directory,
      project: { ...fixture.project, worktree: sessions[0].directory, name: "ts5" },
      provider: fixture.provider, pageMessages: () => ({ items: [] }),
    })
    await page.route(url => url.port === String(port) && url.pathname === "/project", route => route.fulfill({
      json: [sessions[0], other].map(item => ({
        ...fixture.project, id: item.id, worktree: item.directory, name: item.directory.split("/").at(-1),
      })),
    }))
    await page.addInitScript((route) => {
      localStorage.setItem("stodex.desktop.window.desktop-test-window.last-active-url", route)
    }, `/server/${Buffer.from(server).toString("base64url")}/session/${sessionID}`)
    await page.reload()
    const projects = page.locator('[data-action="history-projects"]')
    await projects.click()
    const folder = page.locator('.web-history-directory').filter({ has: page.getByRole("button", { name: "ts5", exact: true }) })
    const toggle = folder.locator(".web-history-directory-toggle")
    const recent = page.locator('[data-action="history-recent"]')
    await expect(toggle).toBeVisible()
    await expect.poll(() => page.locator(".web-history-projects").evaluate(node => node.getAnimations().length)).toBe(0)
    const measure = async (action: () => Promise<void>, name: string) => {
      const probe = await recent.evaluateHandle((element) => {
        const list = element.closest("nav")!
        const heading = list.querySelector('.web-history-directory-toggle')!
        const frames: { y: number; x: number; top: number; width: number }[] = []
        let id = 0
        const sample = () => {
          frames.push({ y: element.getBoundingClientRect().y, x: heading.getBoundingClientRect().x,
            top: heading.getBoundingClientRect().top, width: heading.getBoundingClientRect().width })
          id = requestAnimationFrame(sample)
        }
        sample()
        return () => { cancelAnimationFrame(id); return frames }
      })
      await action()
      await page.waitForTimeout(450)
      const frames = await probe.evaluate(stop => stop())
      await probe.dispose()
      await evidence(info, name, frames)
      const positions = frames.map(frame => frame.y)
      const travel = Math.abs(positions.at(-1)! - positions[0])
      const jumps = positions.slice(1).map((y, i) => Math.abs(y - positions[i]))
      return { travel, largest: Math.max(...jumps), positions: new Set(positions).size,
        heading: new Set(frames.map(frame => [frame.x, frame.top, frame.width].join())).size }
    }
    const open = await measure(() => toggle.click(), "folder-opening")
    await expect(folder.locator(".web-history-row")).toHaveCount(5)
    const more = await measure(() => folder.locator(".web-history-more").click(), "folder-more")
    await expect(folder.locator(".web-history-row")).toHaveCount(10)
    const close = await measure(() => toggle.click(), "folder-closing")
    await expect(folder.locator(".web-history-row")).toHaveCount(0)
    for (const movement of [open, more, close]) {
      expect(movement.travel).toBeGreaterThan(100)
      expect(movement.positions).toBeGreaterThan(3)
      expect(movement.largest).toBeLessThan(movement.travel * .75)
      expect(movement.heading).toBe(1)
    }
    await toggle.focus()
    await page.keyboard.press("Enter")
    await page.keyboard.press("Space")
    await page.keyboard.press("Enter")
    await expect(folder.locator(".web-history-row")).toHaveCount(10)
    await page.emulateMedia({ reducedMotion: "reduce" })
    await toggle.click()
    await expect(folder.locator(".web-history-row")).toHaveCount(0)
    await toggle.click()
    await expect(folder.locator(".web-history-row")).toHaveCount(10)
    await expect(folder.locator(".web-history-directory-sessions")).toHaveCSS("transition-duration", "0s")
    await page.screenshot({ path: info.outputPath("project-sidebar.png") })
    const headings = page.locator(".web-history-directory-toggle")
    const order = await headings.allTextContents()
    await headings.filter({ hasText: "other" }).click()
    await expect(page.locator(".web-history-projects").getByText(other.title, { exact: true })).toBeVisible()
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    await expect(headings).toHaveText(order)
    await expect(recent.locator("+ .web-history-recent")).toContainText(sessions[0].title)
    await expect(recent.locator("+ .web-history-recent")).not.toContainText(other.title)
  } finally {
    await desktop.application.close()
  }
})

test("opening a project in the middle keeps its sidebar position", async ({}, info) => {
  const port = 45829
  const server = `http://127.0.0.1:${port}`
  const root = await profile(info, server)
  const entries = Array.from({ length: 36 }, (_, i) => ({ worktree: "D:/projects/folder-" + String(i + 1).padStart(2, "0"), expanded: false }))
  const target = entries[21].worktree
  const records = entries.flatMap((entry, i) => Array.from({ length: i === 0 ? 6 : 1 }, (_, n) =>
    session({ id: i === 0 && n === 0 ? sessionID : `ses_folder_${i}_${n}`, directory: entry.worktree, title: `Conversation ${i}/${n}` })))
  await writeFile(resolve(root, "desktop/stodex.global.dat"), JSON.stringify({
    server: JSON.stringify({ list: [server], projects: { local: entries, [server]: entries } }),
  }))
  const desktop = await launch(root, port)
  const page = desktop.page
  try {
    process.env.PLAYWRIGHT_SERVER_PORT = String(port)
    const saved = historyMessages(1)
    await mockStodexServer(page, { sessions: records, directory: entries[0].worktree,
      project: { ...fixture.project, worktree: entries[0].worktree, name: "folder-01" },
      provider: fixture.provider, pageMessages: (id) => ({ items: id === sessionID ? saved : [] }) })
    const base = `/server/${Buffer.from(server).toString("base64url")}/session/`
    const routeKey = "stodex.desktop.window.desktop-test-window.last-active-url"
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [routeKey, base + sessionID])
    await page.reload()
    const projects = page.locator('[data-action="history-projects"]')
    if (await projects.getAttribute("aria-expanded") !== "true") await projects.click()
    const groups = page.locator(".web-history-directory")
    const headings = groups.locator(".web-history-directory-toggle")
    const first = page.locator(`.web-history-directory[data-directory="${entries[0].worktree.toLowerCase()}"]`)
    const targetGroup = page.locator(`.web-history-directory[data-directory="${target.toLowerCase()}"]`)
    const folder = targetGroup.locator(".web-history-directory-toggle")
    const order = () => groups.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-directory")))
    await expect(headings).toHaveCount(entries.length)
    await first.locator(".web-history-directory-toggle").click()
    await expect(first.locator(".web-history-row")).toHaveCount(5)
    const reply = page.getByText(/Historical response 0\./)
    await expect(reply).toBeVisible()
    const startingTitle = await page.title()
    await folder.evaluate(node => node.scrollIntoView({ block: "center" }))
    await page.waitForTimeout(300)
    const before = await order()
    const trace = await folder.evaluateHandle(node => {
      const list = node.closest("nav")!
      const frames: { y: number; index: number; scroll: number }[] = []
      let frame = 0
      function sample() {
        frames.push({ y: node.getBoundingClientRect().y, scroll: list.scrollTop,
          index: [...list.querySelectorAll(".web-history-directory-toggle")].indexOf(node) })
        frame = requestAnimationFrame(sample)
      }
      sample()
      return () => { cancelAnimationFrame(frame); return frames }
    })
    await folder.click()
    await expect(page.locator(".web-history-projects").getByText("Conversation 21/0", { exact: true })).toBeVisible()
    await page.waitForTimeout(330)
    const frames = await trace.evaluate(stop => stop())
    await evidence(info, "folder-switch", frames)
    await trace.dispose()
    expect(await order()).toEqual(before)
    const drift = Math.max(...frames.map(frame => frame.y)) - Math.min(...frames.map(frame => frame.y))
    const selected = records.find(record => record.directory === target)!
    expect(await page.title()).toBe(startingTitle)
    await expect(reply).toBeVisible()
    await expect(first.locator(".web-history-directory-toggle")).toHaveAttribute("aria-expanded", "true")
    await expect(folder).toHaveAttribute("aria-expanded", "true")
    const selectedChat = targetGroup.locator(`a[data-session-id="${selected.id}"]`)
    await selectedChat.click()
    await expect(selectedChat).toHaveAttribute("aria-current", "page")
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [routeKey, base + selected.id])
    await page.reload()
    if (await projects.getAttribute("aria-expanded") !== "true") await projects.click()
    await expect(headings).toHaveCount(entries.length)
    const restored = await order()
    await evidence(info, "folder-order", { before, restored, drift })
    expect(restored).toEqual(before)
    expect(drift).toBeLessThanOrEqual(1)
    await expect(folder).toHaveAttribute("aria-expanded", "true")
    await expect(first.locator(".web-history-directory-toggle")).toHaveAttribute("aria-expanded", "true")
  } finally {
    await desktop.application.close()
  }
})

test("starts with an empty native profile", async ({}, info) => {
  const desktop = await launch(info.outputPath("empty-profile"))
  try {
    await expect(desktop.page.locator('[data-component="web-layout"]')).toBeVisible()
    await expect(desktop.page.locator('[contenteditable="true"]')).toBeVisible()
    const chrome = desktop.page.locator('[data-component="desktop-titlebar"]')
    await expect(chrome).toBeVisible()
    await expect.poll(() =>
      desktop.page.evaluate(
        () =>
          (navigator as Navigator & { windowControlsOverlay?: { visible: boolean } }).windowControlsOverlay?.visible,
      ),
    ).toBe(true)
    await desktop.application.evaluate(({ app, BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      if (process.platform === "darwin") app.focus({ steal: true })
      win.show()
      win.focus()
    })
    await expect
      .poll(() => desktop.application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused()))
      .toBe(true)
    for (const enabled of [true, false]) {
      await test.step(`${enabled ? "enter" : "leave"} native fullscreen completely`, async () => {
        console.log(`DESKTOP_FULLSCREEN ${enabled ? "enter" : "leave"} requested`)
        const pid = await desktop.application.evaluate(() => process.pid)
        const sample =
          process.platform === "darwin"
            ? setTimeout(() => {
                execFile(
                  "/usr/bin/sample",
                  [String(pid), "2", "-file", info.outputPath("native-fullscreen.sample.txt")],
                  () => {},
                )
              }, 20000)
            : undefined
        try {
          const transition = await desktop.application.evaluateHandle(({ BrowserWindow }, enabled) => {
            const win = BrowserWindow.getAllWindows()[0]
            const state = { completed: false }
            const complete = () => {
              state.completed = true
            }
            if (enabled) win.once("enter-full-screen", complete)
            if (!enabled) win.once("leave-full-screen", complete)
            // Return from the inspector before AppKit begins the transition.
            setImmediate(() => win.setFullScreen(enabled))
            return { win, state }
          }, enabled)
          await expect
            .poll(
              () =>
                transition.evaluate((value) => ({
                  completed: value.state.completed,
                  fullscreen: value.win.isFullScreen(),
                  focused: value.win.isFocused(),
                  visible: value.win.isVisible(),
                })),
              { timeout: 30000 },
            )
            .toMatchObject({ completed: true, fullscreen: enabled })
          console.log(
            `DESKTOP_FULLSCREEN ${JSON.stringify(
              await transition.evaluate((value) => ({
                completed: value.state.completed,
                fullscreen: value.win.isFullScreen(),
                bounds: value.win.getBounds(),
              })),
            )}`,
          )
          await transition.dispose()
          if (enabled) return await expect(chrome).toBeHidden()
          await expect(chrome).toBeVisible()
        } finally {
          clearTimeout(sample)
        }
      })
    }
    expect(desktop.errors).toEqual([])
  } finally {
    await evidence(
      info,
      "empty-profile-state",
      await desktop.page.evaluate(async () => {
        const server = await window.api.awaitInitialization()
        const health = await fetch(`${server.url}/global/health`, {
          headers: { authorization: `Basic ${btoa(`${server.username}:${server.password}`)}` },
        })
          .then(async (response) => ({ status: response.status, body: await response.text() }))
          .catch((error: Error) => ({ error: error.message }))
        return { url: location.href, text: document.body.innerText, health }
      }),
    )
    await desktop.application.close()
  }
})

test("uses the Web interface with an authenticated native backend and keeps font preferences after relaunch", async ({
  request,
}, info) => {
  const root = await profile(info)
  let desktop = await launch(root)
  try {
    await expect(desktop.page.locator('[data-component="web-layout"]')).toBeVisible()
    await expect(desktop.page.locator('[contenteditable="true"]')).toBeVisible()
    const startupMs = performance.now() - desktop.started
    const server = await desktop.page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    expect((await request.get(`${server.url}/global/health`, { headers: { authorization } })).ok()).toBe(true)
    expect((await request.get(`${server.url}/global/health`)).status()).toBe(401)
    const chrome = desktop.page.locator('[data-component="desktop-titlebar"]')
    await expect(chrome).toBeVisible()
    await expect(chrome).toHaveAttribute("data-caption-color", /^#[0-9a-f]{6}$/)
    const caption = await chrome.getAttribute("data-caption-color")
    await desktop.page.locator(".web-rail button").last().click()
    await expect(desktop.page.locator(".settings-v2-web")).toBeVisible()
    await expect(chrome).toHaveAttribute("data-dimmed", "false")
    await expect(desktop.page.locator('[data-action="settings-new-layout-designs"]')).toHaveCount(0)
    await desktop.page.getByRole("tab", { name: "Appearance", exact: true }).click()
    await desktop.page.getByRole("textbox", { name: "UI Font", exact: true }).fill("Arial")
    await desktop.page.locator('[data-action="settings-message-font-size"] [data-component="select-v2"]').click()
    await desktop.page.getByRole("option", { name: "20 px", exact: true }).click()
    await desktop.page.locator('[data-action="activity-home"]').click()
    await expect(chrome).toHaveAttribute("data-dimmed", "false")
    await expect(chrome).toHaveAttribute("data-caption-color", caption!)
    await expect
      .poll(() =>
        desktop.page.evaluate(() => document.documentElement.style.getPropertyValue("--web-message-font-size")),
      )
      .toBe("20px")
    await expect
      .poll(async () => JSON.parse(await readFile(resolve(root, "desktop/default.dat"), "utf8"))["settings.v3"])
      .toContain('"messageFontSize":20')
    await desktop.application.close()
    desktop = await launch(root)
    await expect(desktop.page.locator('[contenteditable="true"]')).toBeVisible()
    await expect(desktop.page.locator(".desktop-toolbar-menu-trigger").first()).toHaveCSS("font-family", /^Arial,/)
    await expect(desktop.page.locator('[data-component="web-layout"]')).toHaveCSS("font-family", /^Arial,/)
    await expect
      .poll(() =>
        desktop.page.evaluate(() => document.documentElement.style.getPropertyValue("--web-message-font-size")),
      )
      .toBe("20px")
    expect(desktop.errors).toEqual([])
    const processes = await desktop.application.evaluate(({ app }) => app.getAppMetrics())
    await evidence(info, "desktop-startup", { startupMs, processes })
    console.log(`DESKTOP_STARTUP ${JSON.stringify({ startupMs, processes })}`)
  } finally {
    await desktop.application.close()
  }
})

test("the Windows changes pane survives switching between conversations in the same repository", async ({}, info) => {
  const port = 45842
  const server = `http://127.0.0.1:${port}`
  const desktop = await launch(await profile(info, server), port)
  try {
    await desktop.application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.webContents.setBackgroundThrottling(false)
      window.show()
      window.focus()
      window.webContents.focus()
    })
    process.env.PLAYWRIGHT_SERVER_PORT = String(port)
    await installSseTransport(desktop.page, { server, retry: 20 })
    await verifyWorkspaceReview(desktop.page, server, async path => {
      await desktop.page.addInitScript(route =>
        localStorage.setItem("stodex.desktop.window.desktop-test-window.last-active-url", route), path)
      await desktop.page.reload()
    })
    expect(desktop.errors).toEqual([])
  } finally {
    await desktop.application.close()
  }
})

test("a sparse conversation shows its latest turn while an upward wheel waits for older messages", async ({}, info) => {
  const port = 45838
  const server = `http://127.0.0.1:${port}`
  const desktop = await launch(await profile(info, server), port)
  const page = desktop.page
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const pages: string[] = []
  try {
    process.env.PLAYWRIGHT_SERVER_PORT = String(port)
    await installSseTransport(page, { server, retry: 20 })
    await mockStodexServer(page, {
      sessions: [session()], provider: fixture.provider, directory: session().directory, project: fixture.project,
      beforeMessagesResponse: async ({ before }) => {
        if (before !== "empty-slice") return
        started.resolve()
        await release.promise
      },
      pageMessages: (_id, limit, before) => {
        if (!before) return {
          items: [userMessage(), assistantMessage([textPart("prt_latest_sparse", "Latest short reply")])],
          cursor: "empty-slice",
        }
        if (limit !== 64) pages.push(before)
        if (before === "empty-slice") return { items: [], cursor: "earlier-turns" }
        return { items: historyMessages(4) }
      },
    })
    await page.addInitScript(route => localStorage.setItem("stodex.desktop.window.desktop-test-window.last-active-url", route),
      `/server/${Buffer.from(server).toString("base64url")}/session/${sessionID}`)
    await page.reload()
    const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
    await expect(viewport.getByText("Latest short reply")).toBeInViewport()
    await started.promise
    const first = viewport.locator('[data-timeline-row="UserMessage"]').first()
    const blank = () => first.evaluate(row => row.getBoundingClientRect().top -
      row.closest(".scroll-view__viewport")!.getBoundingClientRect().top)
    expect(await blank()).toBeLessThanOrEqual(40)
    await viewport.hover()
    const painted = await watchTimelineContent(viewport)
    await page.mouse.wheel(0, -520)
    await expect(viewport.getByText("Latest short reply")).toBeInViewport()
    expect(await blank()).toBeLessThanOrEqual(40)
    release.resolve()
    await expect.poll(() => pages).toEqual(["empty-slice", "earlier-turns"])
    await expect(viewport.locator('[data-timeline-row="UserMessage"]')).toHaveCount(5)
    await expect(viewport.getByText("Latest short reply")).toBeInViewport()
    await expect(viewport.getByText(/Historical response 3\./)).toBeInViewport()
    const visibility = await painted.evaluate(stop => stop())
    await evidence(info, "sparse-history-visibility", visibility)
    expect(visibility.samples).toBeGreaterThan(1)
    expect(visibility.blank).toEqual([])
    expect(desktop.errors).toEqual([])
  } finally {
    release.resolve()
    await desktop.application.close()
  }
})

for (const edit of ["one line", "whole file"] as const) test(`scrolls through paged history on the Windows client: ${edit}`, async ({}, info) => {
  const port = 45834
  const server = `http://127.0.0.1:${port}`
  const desktop = await launch(await profile(info, server), port)
  const page = desktop.page
  const requests: { limit: number; messages: number; bytes: number }[] = []
  let indexRequests = 0
  try {
    process.env.PLAYWRIGHT_SERVER_PORT = String(port)
    const history = historyMessages(240)
    for (const message of history) {
      const part = message.parts[0]
      if (message.info.role !== "assistant" || part?.type !== "text") continue
      const number = Number(message.info.id.match(/\d+/)?.[0] ?? 0)
      part.text += number % 3 === 0
        ? "\n\n| File | Status |\n| --- | --- |\n" + "| source.ts | checked |\n".repeat(25)
        : "\n\n" + "A history paragraph with a checked result. ".repeat(10 + number % 12)
    }
    const head = history.length - 24
    const prompt = history[head - 2]!
    const reply = history[head - 1]!
    if (prompt.info.role !== "user" || reply.info.role !== "assistant") throw new Error("Missing historical turn")
    delete prompt.info.summary
    const lines = Array.from({ length: 1000 }, (_, i) => `old-line-${i}`)
    const filePath = "review.md"
    reply.parts.push({
      ...toolPart("prt_history_rewrite", "write", "completed", { filePath }, {
        metadata: {
          resource: filePath, type: "update", originalFile: lines.join("\n"),
          content: lines.map((line, i) => edit === "whole file" || i === 500 ? `new-line-${i}` : line).join("\n"),
        },
      }),
      messageID: reply.info.id, sessionID,
    })
    const recording = Promise.withResolvers<void>()
    await installSseTransport(page, { server, retry: 20 })
    await mockStodexServer(page, {
      sessions: [session()],
      provider: fixture.provider,
      directory: session().directory,
      project: fixture.project,
      beforeMessagesResponse: async ({ before }) => {
        if (!before) return
        await recording.promise
        await new Promise((resolve) => setTimeout(resolve, 280))
      },
      pageMessages: (_id, limit, before) => {
        if (!before) return { items: history.slice(head), cursor: history[head]!.info.id }
        const end = history.findIndex((entry) => entry.info.id === before)
        const start = Math.max(0, end - limit)
        const items = history.slice(start, end)
        if (limit === 64) indexRequests++
        if (limit !== 64) {
          requests.push({ limit, messages: items.length, bytes: Buffer.byteLength(JSON.stringify(items)) })
        }
        return { items, cursor: start ? history[start]?.info.id : undefined }
      },
    })
    const url = `/server/${Buffer.from(server).toString("base64url")}/session/${sessionID}`
    await page.addInitScript((value) => {
      if (window === window.top) localStorage.setItem("stodex.desktop.window.desktop-test-window.last-active-url", value)
    }, url)
    await page.reload()
    const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
    await expect(viewport.getByText(/Historical response 239\./)).toBeInViewport()
    await viewport.hover()
    await page.mouse.wheel(0, -160)
    await viewport.evaluate(async (element) => {
      element.scrollTop = 1440
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    })
    const probe = await viewport.evaluateHandle((element) => {
      const frames: { time: number; top: number; height: number; rows: number }[] = []
      let frame = 0
      const sample = (time: number) => {
        frames.push({
          time,
          top: element.scrollTop,
          height: element.scrollHeight,
          rows: element.querySelectorAll("[data-timeline-key]").length,
        })
        frame = requestAnimationFrame(sample)
      }
      frame = requestAnimationFrame(sample)
      return () => {
        cancelAnimationFrame(frame)
        return frames
      }
    })
    recording.resolve()
    for (let index = 0; index < 32; index++) {
      await page.mouse.wheel(0, -160)
      await page.waitForTimeout(24)
    }
    if (!requests.length) await page.mouse.wheel(0, -10_000)
    await expect.poll(() => requests.length, { timeout: 7000 }).toBeGreaterThan(0)
    await expect(viewport.locator('[data-timeline-row="bottom-spacer"]')).not.toBeInViewport()
    // Let any pending prepend settle while the frame probe keeps recording.
    await page.waitForTimeout(340)
    const frames = await probe.evaluate((stop) => stop())
    await probe.dispose()
    const intervals = frames.slice(1).map((sample, index) => sample.time - frames[index]!.time).sort((a, b) => a - b)
    const atTop = frames.findIndex((frame) => frame.top <= 1)
    const moved = atTop === -1 ? undefined : frames.slice(atTop).find((frame) => frame.top > 1)
    const stats = {
      requests,
      indexRequests,
      p95Ms: intervals[Math.floor(intervals.length * 0.95)],
      maxMs: intervals.at(-1),
      over50Ms: intervals.filter((ms) => ms > 50).length,
      pausedAtTopMs: atTop < 0 ? 0 : (moved ?? frames.at(-1)!).time - frames[atTop]!.time,
    }
    await evidence(info, "desktop-paged-history", { ...stats, frames })
    console.log(`DESKTOP_PAGED_HISTORY ${JSON.stringify(stats)}`)
    // At 60 Hz, allow two normal frame intervals at p95 and six for a cold page.
    expect(stats.p95Ms).toBeLessThan(35)
    expect(stats.maxMs).toBeLessThan(101)
    expect(frames.length).toBeGreaterThan(0)
    expect(requests[0]?.messages).toBeGreaterThan(0)
    const before = await viewport.evaluate((element) => element.scrollTop)
    await page.mouse.wheel(0, 150)
    await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBeGreaterThan(before)
    await page.getByRole("button", { name: "Jump to latest", exact: true }).click()
    await expect(viewport.getByText(/Historical response 239\./)).toBeInViewport()
    // Scroll back to the actual card. Fast paging is not sufficient if the worker
    // silently loses the patch or a stale calculation replaces its counts.
    const card = viewport.locator('[data-slot="session-turn-diffs"]').filter({ hasText: filePath })
    await viewport.hover()
    await expect.poll(async () => {
      if (await card.count()) return true
      await page.mouse.wheel(0, -400)
      return false
    }, { timeout: 20_000, intervals: [50] }).toBe(true)
    const count = edit === "whole file" ? 1000 : 1
    await expect(card.locator('[data-slot="diff-changes-additions"]')).toHaveText(`+${count}`)
    await expect(card.locator('[data-slot="diff-changes-deletions"]')).toHaveText(`-${count}`)
    expect(page.workers().some(worker => worker.url().includes("write-patch.worker"))).toBe(true)
    expect(desktop.errors).toEqual([])
  } finally {
    await desktop.application.close()
  }
})

test("the packaged conversation renders Noto Sans SC, code and math with the reply toolbar", async ({}, info) => {
  const port = 45828
  const server = `http://127.0.0.1:${port}`
  const desktop = await launch(await profile(info, server), port)
  const page = desktop.page
  try {
    process.env.PLAYWRIGHT_SERVER_PORT = String(port)
    const body = "现在第四节的原文，面板里打开的文件。\n\n`problem_C1254.md`\n\n\\[n \\le 10000\\]"
    await mockStodexServer(page, {
      sessions: [session()], directory: session().directory, project: fixture.project, provider: fixture.provider,
      pageMessages: () => ({ items: [userMessage(), assistantMessage([textPart("prt_font_document", body)])] }),
    })
    await page.addInitScript((value) => localStorage.setItem("stodex.desktop.window.desktop-test-window.last-active-url", value),
      `/server/${Buffer.from(server).toString("base64url")}/session/${sessionID}`)
    await page.reload()
    const markdown = '[data-timeline-part-id="prt_font_document"] [data-component=markdown]'
    await expect(page.locator(markdown + " .katex")).toBeVisible()
    await page.evaluate(() => document.fonts.ready.then(() => true))
    const cdp = await page.context().newCDPSession(page)
    await cdp.send("DOM.enable")
    await cdp.send("CSS.enable")
    const dom = await cdp.send("DOM.getDocument")
    const fonts = await Promise.all([markdown + " p:first-child", markdown + " code", markdown + " .katex .mathnormal"].map(async selector => {
      const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: dom.root.nodeId, selector })
      return (await cdp.send("CSS.getPlatformFontsForNode", { nodeId })).fonts.filter(font => font.glyphCount > 0)
    }))
    await evidence(info, "reply-glyphs", fonts)
    expect(fonts[0].some(font => /Noto ?Sans ?SC/i.test(font.familyName + font.postScriptName))).toBe(true)
    expect(fonts[1].some(font => /Mono|Consolas|Courier|Menlo/i.test(font.familyName))).toBe(true)
    expect(fonts[2].some(font => /KaTeX/i.test(font.familyName))).toBe(true)
    await cdp.detach()
    const user = page.locator('[data-component="user-message"]')
    const userActions = user.locator(".web-user-actions")
    await user.hover()
    await expect(userActions).toHaveCSS("opacity", "1")
    await expect(userActions.getByRole("button").first()).toHaveCSS("height", "32px")
    await user.screenshot({ path: info.outputPath("user-message-actions.png") })
    const toolbar = page.locator(".web-response-footer")
    await toolbar.hover()
    await expect(toolbar.getByRole("button")).toHaveCount(5)
    const up = toolbar.getByRole("button", { name: "Good response" })
    await up.click()
    await expect(up).toHaveAttribute("aria-pressed", "true")
    await page.reload()
    await expect(up).toHaveAttribute("aria-pressed", "true")
    await up.click()
    await expect(up).toHaveAttribute("aria-pressed", "false")
    await toolbar.hover()
    await expect(toolbar.locator(".web-response-actions")).toHaveCSS("opacity", "1")
    await toolbar.locator(".web-response-actions").screenshot({ path: info.outputPath("reply-action-strip.png") })
    await page.screenshot({ path: info.outputPath("reply-font-and-actions.png") })
    await page.emulateMedia({ colorScheme: "dark" })
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "dark")
    await expect(toolbar.locator("button svg").first()).toHaveCSS("stroke", "rgb(161, 161, 170)")
    await toolbar.locator(".web-response-actions").screenshot({ path: info.outputPath("reply-action-strip-dark.png") })
  } finally {
    await desktop.application.close()
  }
})

test("the native window enforces the minimum conversation width", async ({}, info) => {
  const desktop = await launch(await profile(info))
  try {
    const bounds = await desktop.application.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      const [width] = win.getMinimumSize()
      win.setSize(600, 740)
      return { minimum: width, actual: win.getSize()[0] }
    })
    expect(bounds.minimum).toBe(800)
    expect(bounds.actual).toBeGreaterThanOrEqual(bounds.minimum)
  } finally {
    await desktop.application.close()
  }
})

test("paginates a stored multi-step conversation from the desktop server during wheel reversals", async ({}, info) => {
  const probe = createServer().listen(0, "127.0.0.1")
  await once(probe, "listening")
  const address = probe.address()
  probe.close()
  await once(probe, "close")
  if (!address || typeof address === "string") throw new Error("Could not reserve a loopback port")
  const server = `http://127.0.0.1:${address.port}`
  const root = await profile(info, server)
  const directory = resolve(root, "project").replaceAll("\\", "/")
  await mkdir(directory)
  const password = randomUUID()
  const headers = { authorization: `Basic ${Buffer.from(`stodex:${password}`).toString("base64")}`, "content-type": "application/json" }
  const executable = process.env.STODEX_ELECTRON_EXECUTABLE
  const database = resolve(root, "archive.db")
  const resources = executable
    ? resolve(dirname(executable), process.platform === "darwin" ? "../Resources" : "resources")
    : resolve("resources")
  const service = spawnServerProcess({
    executable: resolve(resources, process.platform === "win32" ? "stodex-cli.exe" : "stodex-cli"),
    args: ["desktop-server"],
    url: server,
    password,
    cwd: directory,
    env: {
      ...process.env,
      STODEX_DB: database,
      STODEX_PORT: String(address.port),
      STODEX_SERVER_USERNAME: "stodex",
      STODEX_SERVER_PASSWORD: password,
      XDG_CONFIG_HOME: resolve(root, "config"),
      XDG_DATA_HOME: resolve(root, "data"),
      XDG_CACHE_HOME: resolve(root, "cache"),
      XDG_STATE_HOME: resolve(root, "state"),
    },
  })
  let desktop: Awaited<ReturnType<typeof launch>> | undefined
  try {
    await service.health.wait
    const created = await fetch(`${server}/session?directory=${encodeURIComponent(directory)}`, {
      method: "POST", headers, body: JSON.stringify({ title: "Archived tool work" }),
    })
    expect(created.ok).toBe(true)
    const { id } = await created.json() as { id: string }
    const { DatabaseSync } = await import("node:sqlite")
    const db = new DatabaseSync(database)
    try {
      const insert = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
      const base = Date.now() - 10000
      db.exec("BEGIN")
      // The short last turn forces a cursor fetch. An earlier 48-message turn
      // mixes tool work and formatted updates across several provider pages.
      for (let seq = 0; seq < 962; seq++) {
        const time = { created: base + seq, completed: base + seq + 1 }
        const prompt = seq % 8 === 0 && (seq <= 896 || seq >= 944)
        const type = prompt ? "user" : "assistant"
        const content = seq % 8 === 7 || seq === 961
          ? [{ type: "text", id: `prt_text_${seq}`, text: seq === 961 ? "Latest archived reply" : `Checked step ${seq}.\n\n| File | Result |\n|---|---|\n` + "| notes.md | Ready |\n".repeat(4 + seq % 9) }]
          : [{ type: "tool", id: `prt_read_${seq}`, name: "read", provider: { executed: false }, time,
            state: { status: "completed", input: { filePath: `src/task-${seq}.ts` }, structured: {}, outputPaths: [],
              content: [{ type: "text", text: `result ${seq}\n` + "export const checked = true\n".repeat(420) }] } }]
        const data = prompt ? { time: { created: time.created }, text: `Archived request ${seq / 8}` }
          : { time, agent: "general", model: { providerID: "stodex", id: "test" }, finish: "stop", content }
        insert.run(`msg_archived_${String(seq).padStart(5, "0")}`, id, type, seq + 1, time.created, time.completed, JSON.stringify(data))
      }
      db.exec("COMMIT")
    } finally { db.close() }
    await writeFile(resolve(root, "desktop", "stodex.global.dat"), JSON.stringify({
      language: JSON.stringify({ locale: "en" }), server: JSON.stringify({ list: [{ url: server, username: "stodex", password }],
        projects: { [server]: [{ worktree: directory, expanded: true }] } }),
    }))
    desktop = await launch(root)
    const page = desktop.page
    await desktop.application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.show()
      window.focus()
      window.webContents.focus()
    })
    await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)
    const pages: number[] = []
    page.on("response", r => {
      const url = new URL(r.url())
      if (r.ok() && url.pathname === `/api/session/${id}/message` && url.searchParams.has("cursor") && !url.searchParams.has("assistantContent"))
        pages.push(Number(url.searchParams.get("limit")))
    })
    const openStart = performance.now()
    await page.locator(`[data-action="history-session-select"][data-session-id="${id}"]`).first().click()
    const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
    await expect(viewport.getByText("Latest archived reply")).toBeInViewport()
    const openMs = Math.round(performance.now() - openStart)
    await viewport.hover()
    const trace = process.env.STODEX_DESKTOP_TRACE === "1" ? info.outputPath("stored-history-trace.json") : undefined
    if (trace) await startTimelineTrace(desktop.application)
    const recording = await page.evaluateHandle(async () => {
      const times: number[] = []
      let frame = 0
      const sample = (time: number) => {
        const last = times.at(-1)
        if (last !== undefined && time - last >= 49)
          performance.mark("desktop-timeline-long-frame", { startTime: last, detail: { ms: time - last } })
        times.push(time)
        frame = requestAnimationFrame(sample)
      }
      // Start on a known paint. The first wheel can otherwise stall before we
      // have one timestamp, making its longest interval disappear from the result.
      await new Promise<void>(resolve => requestAnimationFrame(time => { sample(time); resolve() }))
      return () => { cancelAnimationFrame(frame); return times.slice(1).map((time, i) => time - times[i]) }
    })
    const positions: number[] = []
    await page.mouse.wheel(0, -480)
    for (const delta of [-152, 152, -152, 152]) {
      for (let n = 0; n < 22; n++) await page.mouse.wheel(0, delta)
      positions.push(await viewport.evaluate(el => el.scrollTop))
    }
    const frames = (await recording.evaluate(stop => stop())).sort((a, b) => a - b)
    if (trace) {
      await desktop.application.evaluate(({ contentTracing }, path) => contentTracing.stopRecording(path), trace)
      await info.attach("stored-history-trace", { path: trace, contentType: "application/json" })
    }
    const base = `${server}/api/session/${id}/message?order=desc&limit=64`
    const sizes = await Promise.all([base, `${base}&assistantContent=text`].map(async url => {
      const result = await fetch(url, { headers })
      expect(result.ok).toBe(true)
      return (await result.arrayBuffer()).byteLength
    }))
    const stats = { openMs, frames: frames.length, p95Ms: frames[Math.floor(frames.length * .95)], maxMs: frames.at(-1)!,
      historyBytes: sizes[0], navigationBytes: sizes[1], pages, positions }
    await evidence(info, "stored-conversation-scroll", stats)
    console.log(`DESKTOP_STORED_HISTORY ${JSON.stringify(stats)}`)
    expect(pages).toContain(64)
    expect(stats.navigationBytes).toBeLessThan(stats.historyBytes / 8)
    expect(frames.length).toBeGreaterThan(60)
    expect(positions[2]).toBeLessThan(positions[1])
    expect(positions[3]).toBeGreaterThan(positions[2])
    // Paging changes the scrollable height as well as the offset. Check the
    // painted thumb against the native viewport once the measured gesture ends.
    await expect.poll(() => viewport.evaluate(el => {
      const thumb = el.parentElement?.querySelector<HTMLElement>(".scroll-view__thumb")
      if (!thumb) return Infinity
      const box = thumb.getBoundingClientRect()
      const travel = el.clientHeight - 16 - box.height
      const expected = 8 + travel * el.scrollTop / (el.scrollHeight - el.clientHeight)
      return Math.abs(box.top - el.getBoundingClientRect().top - expected)
    })).toBeLessThan(2)
    expect(stats.p95Ms).toBeLessThan(35)
    expect(stats.maxMs).toBeLessThan(80)
    // Sample actual visible content separately from frame timing; inspecting text ranges forces layout.
    const painted = await watchTimelineContent(viewport)
    const region = await viewport.evaluate(el => {
      const box = el.getBoundingClientRect()
      return { x: (box.x + box.width * 0.15) / innerWidth, y: (box.y + 4) / innerHeight,
        width: box.width * 0.7 / innerWidth, height: box.height * 0.72 / innerHeight }
    })
    // A correct DOM range can still produce a completely blank composited
    // frame mid-gesture. Sampling only after the wheel settles misses it.
    const capture = await desktop.application.evaluateHandle(({ BrowserWindow }, region) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents
      const ink: number[] = []
      contents.beginFrameSubscription(false, image => {
        const size = image.getSize()
        if (!size.width || !size.height) return
        const pixels = image.crop({ x: Math.round(region.x * size.width), y: Math.round(region.y * size.height),
          width: Math.floor(region.width * size.width), height: Math.floor(region.height * size.height) })
          .resize({ width: 320 }).toBitmap()
        let count = 0
        for (let i = 0; i < pixels.length; i += 4) {
          if (Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) < 200) count++
        }
        ink.push(count)
      })
      return () => { contents.endFrameSubscription(); return ink }
    }, region)
    for (const delta of [-1100, 850, -330, 1800, -1800])
      for (let i = 0; i < 8; i++) await page.mouse.wheel(0, delta)
    const captures = await capture.evaluate(stop => stop())
    const visibility = await painted.evaluate(stop => stop())
    await evidence(info, "stored-conversation-visibility", { ...visibility, captures })
    expect(captures.length).toBeGreaterThan(10)
    expect(Math.min(...captures)).toBeGreaterThan(4)
    expect(visibility.samples).toBeGreaterThan(20)
    expect(visibility.blank).toEqual([])
    expect(desktop.errors).toEqual([])
  } finally {
    await desktop?.application.close()
    await service.listener.stop()
  }
})

test("scrolls and selects text through 400 formatted turns while a new reply streams", async ({}, info) => {
  const port = 45822
  const server = `http://127.0.0.1:${port}`
  const root = await profile(info, server)
  const desktop = await launch(root, port)
  const trace = process.env.STODEX_DESKTOP_TRACE === "1" ? info.outputPath("electron-trace.json") : undefined
  try {
    await desktop.application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.webContents.setBackgroundThrottling(false)
      window.show()
      window.focus()
    })
    process.env.PLAYWRIGHT_SERVER_PORT = String(port)
    process.env.PLAYWRIGHT_BASE_URL = "http://127.0.0.1:45823"
    const messages = historyMessages(400)
    for (const [index, message] of messages.entries()) {
      // Native write history may have revisions on the tool and no Git summary.
      if (message.info.role === "user" && index % 8 === 6) delete message.info.summary
      const part = message.parts[0]
      if (message.info.role !== "assistant" || part?.type !== "text") continue
      part.text += "\n\n| File | Status |\n| --- | --- |\n" + "| example.ts | verified |\n".repeat(8)
      if (index % 8 !== 7) continue
      const file = `reports/weekly-${index}.md`
      message.parts.push({
        ...toolPart(`prt_history_write_${index}`, "write", "completed", { filePath: file }, {
          metadata: { resource: file, type: "create", originalFile: null, content: "# Weekly report\n" + "A checked result.\n".repeat(67) },
        }),
        messageID: message.info.id,
        sessionID,
      })
    }
    const transport = await installSseTransport(desktop.page, { server, retry: 20 })
    await mockStodexServer(desktop.page, {
      sessions: [session()],
      directory: session().directory,
      project: fixture.project,
      provider: fixture.provider,
      pageMessages: () => ({ items: messages }),
    })
    const route = `/server/${Buffer.from(server).toString("base64url")}/session/${sessionID}`
    await desktop.page.addInitScript((value) => {
      localStorage.setItem("stodex.desktop.window.desktop-test-window.last-active-url", value)
    }, route)
    await desktop.page.reload()
    await transport.waitForConnection()
    const viewport = desktop.page.locator('[data-component="session-timeline"] .scroll-view__viewport')
    await expect(viewport.locator('[data-timeline-row="bottom-spacer"]')).toBeInViewport()
    await expect(viewport.locator('[data-timeline-row="DiffSummary"]').last()).toBeInViewport()
    const prompt = userMessage()
    const reply = assistantMessage([textPart("prt_desktop_stream", "Desktop streaming response.")], {
      completed: false,
    })
    messages.push(prompt, reply)
    await transport.send(messageUpdated(prompt.info))
    for (const part of prompt.parts) await transport.send(partUpdated(part))
    await transport.send(messageUpdated(reply.info))
    for (const part of reply.parts) await transport.send(partUpdated(part))
    await transport.send(status("busy"))
    const paragraph = desktop.page.getByText("Desktop streaming response.", { exact: true })
    await expect(paragraph).toBeVisible()
    if (trace) await startTimelineTrace(desktop.application)
    const probe = await desktop.page.evaluateHandle(() => {
      const phases: Record<"wheel" | "selection" | "stream" | "jump", number[]> = {
        wheel: [], selection: [], stream: [], jump: [],
      }
      let phase: keyof typeof phases = "wheel"
      const longFrames: { phase: keyof typeof phases; start: number; end: number }[] = []
      let last = 0,
        frame = 0
      const sample = (now: number) => {
        if (last) {
          phases[phase].push(now - last)
          if (now - last >= 49) {
            longFrames.push({ phase, start: last, end: now })
            performance.mark("desktop-timeline-long-frame", { startTime: last })
          }
        }
        last = now
        frame = requestAnimationFrame(sample)
      }
      frame = requestAnimationFrame(sample)
      const summarize = (samples: number[]) => {
        const intervals = samples.toSorted((a, b) => a - b)
        return {
          frames: intervals.length,
          p95Ms: intervals[Math.floor(intervals.length * 0.95)],
          maxMs: intervals.at(-1),
          over50Ms: intervals.filter((ms) => ms > 50).length,
        }
      }
      return {
        mark(next: keyof typeof phases) { phase = next },
        stop() {
          cancelAnimationFrame(frame)
          const intervals = Object.values(phases).flat()
          return {
            intervals, longFrames, ...summarize(intervals),
            phases: Object.fromEntries(Object.entries(phases).map(([name, gaps]) => [name, summarize(gaps)])),
          }
        },
      }
    })
    const positions = await test.step("scroll up, down and up in the visible native window", async () => {
      const positions = [await viewport.evaluate((element) => element.scrollTop)]
      expect(await desktop.page.evaluate(() => document.visibilityState)).toBe("visible")
      await viewport.hover()
      await desktop.page.evaluate(() => performance.mark("desktop-timeline-wheel-start"))
      for (const steps of [-40, 24, -24]) {
        for (let i = 0; i < Math.abs(steps); i++) await desktop.page.mouse.wheel(0, Math.sign(steps) * 160)
        positions.push(await viewport.evaluate((element) => element.scrollTop))
      }
      return positions
    })
    // Native macOS scrolling may still animate after the wheel command returns.
    await viewport.evaluate(async (root) => {
      let previous = root.scrollTop
      let stable = 0
      for (let frame = 0; frame < 120 && stable < 4; frame++) {
        await new Promise(requestAnimationFrame)
        const next = root.scrollTop
        stable = next === previous ? stable + 1 : 0
        previous = next
      }
      if (stable < 4) throw new Error("History scrolling did not settle")
    })
    await probe.evaluate(control => control.mark("selection"))
    const anchor = await viewport.evaluate((root) => {
      const visible = root.getBoundingClientRect()
      for (const row of root.querySelectorAll<HTMLElement>("[data-timeline-key]")) {
        const bounds = row.getBoundingClientRect()
        if (bounds.bottom < visible.top + 52 || bounds.top >= visible.bottom - 40) continue
        for (const paragraph of row.querySelectorAll('[data-slot="user-message-text"], p, li, td, th')) {
          const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const start = node.textContent?.search(/\w/)
            if (start === undefined || start < 0) continue
            const word = document.createRange()
            word.setStart(node, start)
            word.setEnd(node, start + 1)
            const glyph = word.getBoundingClientRect()
            const x = glyph.x + glyph.width / 2
            const y = glyph.y + glyph.height / 2
            if (glyph.height && glyph.top >= visible.top + 8 && glyph.bottom <= visible.bottom - 8 &&
              paragraph.contains(document.elementFromPoint(x, y))) return { key: row.dataset.timelineKey!, y: bounds.top, x, clickY: y }
          }
        }
      }
      throw new Error("No fully visible text to select")
    })
    const target = viewport.locator(`[data-timeline-key="${anchor.key}"]`)
    // A locator double-click may scroll the whole element into view before
    // dispatch. Double-click an unobscured glyph at its actual screen location.
    await desktop.page.mouse.dblclick(anchor.x, anchor.clickY)
    expect(await target.evaluate(el => {
      const selection = window.getSelection()
      return !!selection?.toString().trim() && el.contains(selection.anchorNode)
    })).toBe(true)
    await expect.poll(async () => Math.abs((await target.boundingBox())!.y - anchor.y)).toBeLessThan(2)
    await probe.evaluate(control => control.mark("stream"))
    for (let i = 0; i < 40; i++) await transport.send(partDelta("prt_desktop_stream", ` update-${i}`, reply.info.id))
    await expect.poll(async () => Math.abs((await target.boundingBox())!.y - anchor.y)).toBeLessThan(2)
    await probe.evaluate(control => control.mark("jump"))
    await desktop.page.getByRole("button", { name: "Jump to latest", exact: true }).click()
    await expect(desktop.page.getByText(/Desktop streaming response\. update-0/)).toBeVisible()
    await desktop.page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    const metrics = await probe.evaluate(control => control.stop())
    expect(metrics.intervals.length).toBeGreaterThan(0)
    expect(desktop.errors).toEqual([])
    await evidence(info, "desktop-long-conversation", { ...metrics, positions })
    console.log(`DESKTOP_TIMELINE ${JSON.stringify({ ...metrics, intervals: undefined, turns: 400, deltas: 40 })}`)
    expect(positions[1]).toBeLessThan(positions[0])
    expect(positions[2]).toBeGreaterThan(positions[1])
    expect(positions[3]).toBeLessThan(positions[2])
    // A backdrop on either moving overlay introduced a cold GPU render pass on Windows.
    const thumb = desktop.page.locator('[data-component="session-timeline"] > .scroll-view > .scroll-view__thumb')
    const jump = desktop.page.locator('[data-slot="session-jump-to-latest"] button')
    expect(await viewport.evaluate((el: HTMLElement) => ({
      native: getComputedStyle(el, "::-webkit-scrollbar").display,
      gutter: el.offsetWidth - el.clientWidth,
    }))).toEqual({ native: "none", gutter: 0 })
    expect(await thumb.evaluate(el => getComputedStyle(el, "::after").width)).toBe("4px")
    expect(await thumb.evaluate(el => getComputedStyle(el, "::after").backdropFilter)).toBe("none")
    expect(await jump.evaluate(el => getComputedStyle(el).backdropFilter)).toBe("none")
    expect(metrics.phases.wheel!.frames).toBeGreaterThan(20)
    expect(metrics.phases.wheel!.p95Ms).toBeLessThan(35)
    expect(metrics.phases.wheel!.maxMs).toBeLessThan(80)
    expect(metrics.phases.jump!.frames).toBeGreaterThan(1)
    expect(metrics.phases.jump!.maxMs).toBeLessThan(101)
    await test.step("keeps small wheel reversals at the live end", async () => {
      const distance = () => viewport.evaluate((root) => root.scrollHeight - root.clientHeight - root.scrollTop)
      await expect.poll(distance).toBeLessThan(1)
      await viewport.hover()
      let expected = 0
      for (const delta of [-4, -4, -12, 16, -8, 12]) {
        await desktop.page.mouse.wheel(0, delta)
        expected -= delta
        await expect.poll(async () => Math.abs((await distance()) - expected)).toBeLessThan(1)
      }
    })
    if (process.env.STODEX_DESKTOP_MANUAL === "1") await desktop.page.pause()
  } finally {
    if (trace) {
      await desktop.application.evaluate(({ contentTracing }, path) => contentTracing.stopRecording(path), trace)
      await info.attach("electron-trace", { path: trace, contentType: "application/json" })
    }
    await desktop.application.close()
  }
})

test("keeps session details anchored when switching conversations and loading card data", async ({}, info) => {
  const port = 45824
  const server = `http://127.0.0.1:${port}`
  const desktop = await launch(await profile(info, server), port)
  const shells = Promise.withResolvers<void>()
  try {
    process.env.PLAYWRIGHT_SERVER_PORT = String(port)
    process.env.PLAYWRIGHT_BASE_URL = "http://127.0.0.1:45825"
    const first = session()
    const second = { ...session(), id: "ses_desktop_popover_other", title: "Another desktop conversation" }
    const transport = await installSseTransport(desktop.page, { server, retry: 20 })
    await mockStodexServer(desktop.page, {
      sessions: [first, second],
      directory: first.directory,
      project: fixture.project,
      provider: fixture.provider,
      pageMessages: (id) => ({ items: id === first.id ? historyMessages(120) : [] }),
    })
    await desktop.page.route("**/team", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 200))
      await route.fulfill({ contentType: "application/json", body: "[]" })
    })
    await desktop.page.route("**/api/session/*/shell", async (route) => {
      await shells.promise
      await route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: [] }) })
    })
    await desktop.page.addInitScript(
      (value) => {
        localStorage.setItem("stodex.desktop.window.desktop-test-window.last-active-url", value)
      },
      `/server/${Buffer.from(server).toString("base64url")}/session/${first.id}`,
    )
    await desktop.page.reload()
    await transport.waitForConnection()
    await expect(desktop.page.locator('[data-action="subagents-menu"]:visible')).toHaveCount(1)
    const probe = await desktop.page.evaluateHandle(() => {
      const root = document.querySelector('[data-component="web-layout"]')!
      const rail = document.querySelector(".web-rail")!
      const brand = rail.querySelector("button")!
      const original = brand.getBoundingClientRect()
      const frames: { x: number; y: number; headerBottom: number; logoShift: number }[] = []
      let replaced = 0
      let frame = 0
      const sample = () => {
        if (!root.isConnected || !rail.isConnected || !brand.isConnected) replaced++
        const popup = document.querySelector<HTMLElement>(".web-session-card-popup")
        if (
          popup &&
          [popup, popup.parentElement!].every((element) => {
            const style = getComputedStyle(element)
            return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) > 0.05
          })
        ) {
          const bounds = popup.getBoundingClientRect()
          const header = document.querySelector('[data-component="web-session-header"]')!.closest("header")!
          const logo = brand.getBoundingClientRect()
          frames.push({
            x: bounds.x,
            y: bounds.y,
            headerBottom: header.getBoundingClientRect().bottom,
            logoShift: Math.max(Math.abs(logo.x - original.x), Math.abs(logo.y - original.y)),
          })
        }
        frame = requestAnimationFrame(sample)
      }
      frame = requestAnimationFrame(sample)
      return () => {
        cancelAnimationFrame(frame)
        return { replaced, frames }
      }
    })
    for (const target of [first, second, first, second, first]) {
      await desktop.page.getByRole("link", { name: target.title, exact: true }).click()
      await expect.poll(() => desktop.page.title()).toContain(target.title)
      await expect(desktop.page.locator(".desktop-titlebar-caption span")).toHaveText(await desktop.page.title())
      const trigger = desktop.page.locator('[data-action="subagents-menu"]:visible')
      await expect(trigger).toHaveCount(1)
      await trigger.click()
      await expect(desktop.page.locator(".web-session-card-popup")).toBeVisible()
      shells.resolve()
      await desktop.page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            let frames = 0
            const next = () => (++frames === 12 ? resolve() : requestAnimationFrame(next))
            requestAnimationFrame(next)
          }),
      )
      await trigger.press("Escape")
      await expect(desktop.page.locator(".web-session-card-popup")).toHaveCount(0)
      await expect(trigger).toBeFocused()
      await trigger.press("Enter")
      await expect(desktop.page.locator(".web-session-card-project")).toBeFocused()
      await desktop.page.keyboard.press("Escape")
      await expect(desktop.page.locator(".web-session-card-popup")).toHaveCount(0)
    }
    const samples = await probe.evaluate((stop) => stop())
    await evidence(info, "desktop-session-details", samples)
    expect(samples.frames.length).toBeGreaterThan(0)
    expect(samples.replaced).toBe(0)
    expect(samples.frames.filter((frame) => frame.y < frame.headerBottom || frame.x < 100)).toEqual([])
    expect(Math.max(...samples.frames.map((frame) => frame.logoShift))).toBeLessThan(0.5)
    await desktop.page.route((url) => url.pathname === "/mcp/project", (route) =>
      route.fulfill({ json: { pending: [], errors: [] } }),
    )
    const editor = desktop.page.locator('[data-component="prompt-input"]')
    await editor.fill("/mcp")
    await expect(desktop.page.locator('[data-slash-id="mcp.toggle"]')).toBeVisible()
    await editor.press("Enter")
    await expect(desktop.page.locator('[data-component="web-mcp-command"]')).toBeVisible()
    await desktop.page.keyboard.press("Escape")
    await expect(editor).toHaveText("")
    expect(desktop.errors).toEqual([])
  } finally {
    shells.resolve()
    await desktop.application.close()
  }
})

test("cold rail opens workspace pages before any conversation is selected", async ({}, info) => {
  const desktop = await launchRail(info)
  const page = desktop.page
  const navigation: { action: string; feedbackMs: number; readyMs: number }[] = []
  try {
    // Restore the personal library directly, without a session or draft route.
    await page.addInitScript(() => localStorage.setItem(
      "stodex.desktop.window.desktop-test-window.last-active-url", "/?activity=library",
    ))
    const calls: string[] = []
    page.on("request", (request) => {
      if (request.method() === "POST" && /\/session\/?$/.test(new URL(request.url()).pathname)) calls.push(request.url())
    })
    await page.reload()
    const rail = page.locator(".web-rail")
    await expect(rail).toBeVisible()
    for (const action of ["agent-manager", "activity-plugins", "activity-usage", "activity-library", "activity-workflows", "activity-experience"]) {
      expect(await rail.locator(`[data-action="${action}"]`).isEnabled(), action).toBe(true)
    }
    for (const [action, surface] of [
      ["agent-manager", '[data-component="web-agent-manager"]'],
      ["activity-workflows", '.wb-page[data-page="workflows"] .wb-heading h1'],
      ["activity-experience", '.wb-page[data-page="experience"] .wb-heading h1'],
      ["activity-plugins", '[data-component="plugin-market"] h1'],
      ["activity-usage", '.activity-page[data-page="usage"] h1'],
      ["activity-library", '.wb-page[data-page="library"] .wb-heading h1'],
    ]) {
      const button = rail.locator(`[data-action="${action}"]`)
      const clock = await button.evaluateHandle((el, surface) => {
        const sample = { feedbackMs: 0, readyMs: 0 }
        el.addEventListener("click", () => {
          const start = performance.now()
          const measure = () => {
            const elapsed = performance.now() - start
            if (!sample.feedbackMs && el.getAttribute("aria-pressed") === "true") sample.feedbackMs = elapsed
            const target = document.querySelector(surface)
            if (!sample.readyMs && target?.getClientRects().length && target.checkVisibility({ checkVisibilityCSS: true }))
              sample.readyMs = elapsed
            if ((!sample.feedbackMs || !sample.readyMs) && elapsed < 15000) requestAnimationFrame(measure)
          }
          requestAnimationFrame(measure)
        }, { once: true })
        return sample
      }, surface)
      await button.click()
      await expect(button).toHaveAttribute("aria-pressed", "true")
      await expect(page.locator(surface)).toBeVisible()
      await expect.poll(() => clock.evaluate((sample) => Math.min(sample.feedbackMs, sample.readyMs))).toBeGreaterThan(0)
      navigation.push({ action, ...await clock.jsonValue() })
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), action).toBe(true)
      await page.screenshot({ path: info.outputPath(action + ".png"), scale: "css" })
      await clock.dispose()
      const route = await page.evaluate(() => localStorage.getItem("stodex.desktop.window.desktop-test-window.last-active-url"))
      expect(route?.split("?")[0]).toBe("/")
    }
    await rail.locator('[data-action="activity-home"]').click()
    await expect(page.locator('[data-component="new-session-page"]')).toBeVisible()
    await expect(page.locator('[data-component="provider-tip"]')).toHaveCount(0)
    await expect(page.getByRole("button", { name: /^Help$|^帮助$/ })).toHaveCount(0)
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
    await page.screenshot({ path: info.outputPath("home-without-promotion.png") })
    await rail.locator('[data-action="agent-manager"]').click()
    const manager = page.locator('[data-component="web-agent-manager"]')
    await expect(manager.locator('[data-agent-name="general"]')).toBeVisible()
    for (const name of ["compaction", "title", "summary"])
      await expect(manager.locator(`[data-agent-name="${name}"]`)).toHaveCount(0)
    expect(calls).toEqual([])
    expect(desktop.errors).toEqual([])
    expect(Math.max(...navigation.map(sample => sample.feedbackMs))).toBeLessThan(500)
    expect(Math.max(...navigation.map(sample => sample.readyMs))).toBeLessThan(3000)
  } finally {
    await evidence(info, "rail-navigation", navigation)
    await desktop.application.close()
  }
})

test("a cold workspace click gives feedback while library data is pending and can be superseded", async ({}, info) => {
  const desktop = await launchRail(info)
  const page = desktop.page
  const requested = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  try {
    const rail = page.locator(".web-rail")
    await expect(rail).toBeVisible()
    for (const action of ["agent-manager", "activity-workflows", "activity-experience", "activity-library"])
      expect(await rail.locator(`[data-action="${action}"]`).isEnabled(), action).toBe(true)
    const interactive = performance.now() - desktop.started
    await expect(page.locator('[data-component="new-session-page"]')).toBeVisible()
    await page.route(url => url.pathname.endsWith("/web/workbench/library/initialize"), async route => {
      requested.resolve()
      await release.promise
      await route.continue().catch(() => {})
    })
    await rail.locator('[data-action="activity-library"]').click()
    await requested.promise
    await expect(page.locator(".web-workbench-pending")).toBeVisible()
    await rail.locator('[data-action="activity-workflows"]').click()
    await expect(page.locator('.wb-page[data-page="workflows"] h1').first()).toBeVisible()
    release.resolve()
    await rail.locator('[data-action="activity-experience"]').click()
    await expect(page.locator('.wb-page[data-page="experience"] h1').first()).toBeVisible()
    await rail.locator('[data-action="activity-library"]').click()
    await expect(page.locator('.wb-page[data-page="library"] h1').first()).toBeVisible()
    await expect(page.locator(".web-workbench-pending")).toHaveCount(0)
    await evidence(info, "rail-startup", { launchToUsableRailMs: interactive })
    expect(desktop.errors).toEqual([])
  } finally {
    release.resolve()
    await desktop.application.close()
  }
})

async function launchRail(info: TestInfo, locale?: string) {
  const root = await profile(info)
  if (locale) await writeFile(resolve(root, "desktop/stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale }) }))
  const desktop = await launch(root)
  await desktop.application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    window.webContents.setBackgroundThrottling(false)
    window.showInactive()
  })
  await expect.poll(() => desktop.page.evaluate(() => document.visibilityState)).toBe("visible")
  return desktop
}

for (const section of ["library", "workflows", "experience"] as const) {
  test(`personal workspace timings: ${section}`, async ({ request }, info) => {
    test.setTimeout(180_000)
    const desktop = await launchRail(info, "zh")
    const page = desktop.page
    const samples: { operation: string; visit: number; firstVisibleMs: number; readyMs: number }[] = []
    try {
      const server = await page.evaluate(() => window.api.awaitInitialization())
      const authorization = "Basic " + Buffer.from(server.username + ":" + server.password).toString("base64")
      const base = server.url + "/web/workbench"
      const project = info.outputPath("project")
      await mkdir(project, { recursive: true })
      const init = await request.post(base + "/library/initialize", { headers: { authorization }, data: {} })
      expect(init.ok()).toBe(true)
      const directory = section === "library" ? (await init.json()).directory as string : project
      const headers = { authorization, "x-stodex-directory": encodeURIComponent(directory) }
      const graph = {
        kind: "workflow", name: "timed-workflow",
        nodes: ["start", "assign", "template", "output"].map((kind, i) => ({
          kind, id: "n_" + i, title: "Step " + i, x: 60 + i * 260, y: 120, agent: "general", prompt: "",
        })),
        edges: [0, 1, 2].map(i => ({ source: "n_" + i, target: "n_" + (i + 1) })),
      }
      const data = section === "workflows" ? graph : section === "experience"
        ? { kind: "experience", status: "ready", when: "验收资料", steps: ["打开成品", "核对内容"], exceptions: "", source: "" }
        : { kind: "page", content: Array.from({ length: 20 }, (_, i) => "验收正文 " + (i + 1)).join("\n") }
      const ids: string[] = []
      for (let i = 0; i < 12; i++) {
        const saved = await request.put(base + "/item", { headers, data: { title: "耗时验收 " + i, description: "", data } })
        expect(saved.ok(), await saved.text()).toBe(true)
        ids.push((await saved.json()).id)
      }
      const root = `.wb-page[data-page="${section}"]`
      const card = root + ` [data-item-id="${ids.at(-1)}"]`
      const detail = root + (section === "workflows" ? ' .wb-studio-edit-canvas [data-node-id="n_3"]'
        : section === "experience" ? " .wb-experience-editor fieldset:not(:disabled) input" : ' .wb-page-content[contenteditable="true"]')
      const measure = async (operation: string, visit: number, trigger: Locator, first: string, ready: string) => {
        const probe = await trigger.evaluateHandle((el, selectors) => ({
          done: new Promise<{ firstVisibleMs: number; readyMs: number }>((resolve, reject) => {
            el.addEventListener("click", () => {
              const start = performance.now()
              let firstVisibleMs = -1
              const visible = (selector: string) => Array.from(document.querySelectorAll(selector)).some(node =>
                node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && node.getClientRects().length)
              const tick = () => {
                const elapsed = performance.now() - start
                if (firstVisibleMs < 0 && visible(selectors.first)) firstVisibleMs = elapsed
                if (firstVisibleMs >= 0 && visible(selectors.ready)) return resolve({ firstVisibleMs, readyMs: elapsed })
                if (elapsed > 15_000) return reject(new Error("Timed out waiting for " + selectors.ready))
                requestAnimationFrame(tick)
              }
              requestAnimationFrame(tick)
            }, { once: true, capture: true })
          }),
        }), { first, ready })
        try {
          await trigger.click()
          samples.push({ operation, visit, ...await probe.evaluate(record => record.done) })
        } finally {
          await probe.dispose()
        }
      }
      for (const visit of [1, 2, 3, 4, 5, 6]) {
        await measure("进入列表", visit, page.locator(`[data-action="activity-${section}"]`), root + " .wb-heading h1", card)
        await measure("打开已有条目", visit, page.locator(card).first(), detail, detail)
        const back = section === "library" ? page.locator(root + " .wb-navigation").getByRole("button", { name: "全部", exact: true })
          : page.locator(root + (section === "workflows" ? " .wb-studio-back" : " .wb-detail-back"))
        await measure("返回列表", visit, back, root + " .wb-heading h1", card)
        await page.locator('[data-action="activity-home"]').click()
        await expect(page.locator(root)).toBeHidden()
      }
      expect(desktop.errors).toEqual([])
    } finally {
      await evidence(info, "workspace-timings-" + section, samples)
      await desktop.application.close()
    }
  })
}

test("generate and save a Library page using an explicitly configured live model", async ({ request }, info) => {
  const modelID = process.env.STODEX_LIVE_PAGE_MODEL
  test.skip(!modelID, "This test sends one request to the explicitly selected model.")
  test.setTimeout(180_000)
  const desktop = await launchRail(info, "zh")
  const page = desktop.page
  try {
    const connection = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = "Basic " + Buffer.from(connection.username + ":" + connection.password).toString("base64")
    const base = connection.url + "/web/workbench"
    const init = await request.post(base + "/library/initialize", { headers: { authorization }, data: {} })
    expect(init.ok()).toBe(true)
    const headers = { authorization, "x-stodex-directory": encodeURIComponent((await init.json()).directory) }
    const title = "写作耗时测量"
    const seed = await request.put(base + "/item", { headers, data: {
      title, description: "", data: { kind: "page", content: "合成测试资料。" },
    } })
    expect(seed.ok()).toBe(true)
    const item = await seed.json()
    await page.locator('[data-action="activity-library"]').click()
    const main = page.locator(".wb-main")
    await main.getByRole("button", { name: title, exact: true }).click()
    const editor = main.locator(".wb-page-content")
    await editor.getByText("合成测试资料。", { exact: true }).click()
    await editor.press("Control+End")
    await editor.press("Enter")
    await editor.press("/")
    await main.getByRole("menuitem", { name: "用 AI 生成", exact: true }).click()
    const block = editor.getByRole("region", { name: "用 AI 生成", exact: true })
    await block.getByRole("button", { name: "选择模型" }).click()
    await page.getByRole("menuitemradio").filter({ hasText: /6[. -]1[ -]sol/i }).click()
    await block.getByRole("textbox").fill("用一句中文描述春天的花园，不超过二十个字。")
    const calls: string[] = []
    page.on("request", r => {
      if (r.method() === "POST" && new URL(r.url()).pathname === "/web/workbench/library/proposal")
        calls.push(r.postDataJSON().model?.modelID)
    })
    const start = performance.now()
    const response = page.waitForResponse(r => new URL(r.url()).pathname === "/web/workbench/library/proposal" && r.request().method() === "POST", { timeout: 120_000 })
    await block.getByRole("button", { name: "生成草稿", exact: true }).click()
    const result = await response
    expect(result.ok(), `HTTP ${result.status()}`).toBe(true)
    const review = editor.getByRole("region", { name: "审阅草稿" })
    await expect(review).toBeVisible()
    const reply = await review.getByRole("textbox", { name: "建议内容" }).inputValue()
    expect(reply.trim().length).toBeGreaterThan(0)
    const draftMs = performance.now() - start
    const apply = performance.now()
    await review.getByRole("button", { name: "应用", exact: true }).click()
    await expect.poll(async () => {
      const current = await request.get(base + "/item", { headers, params: { id: item.id } })
      return current.ok() ? (await current.json()).data.content : ""
    }).toContain(reply.trim())
    expect(calls).toEqual([modelID])
    await evidence(info, "library-live-model", { modelID, draftMs, appliedAndSavedMs: performance.now() - apply, requests: calls.length })
  } finally {
    await desktop.application.close()
  }
})

test("opening a saved workflow from another project reuses its revision and keeps the list visible", async ({ request }, info) => {
  const desktop = await launchRail(info, "zh")
  const page = desktop.page
  try {
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const sessions = await Promise.all(["workflow-host", "workflow-owner"].map(async (name) => {
      const directory = info.outputPath(name)
      await mkdir(directory, { recursive: true })
      execFileSync("git", ["init", "--quiet", directory])
      execFileSync("git", ["-C", directory, "-c", "user.name=Stodex QA", "-c", "user.email=qa@localhost",
        "commit", "--quiet", "--allow-empty", "-m", name])
      const headers = {
        authorization: `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`,
        "x-stodex-directory": directory,
      }
      const result = await request.post(server.url + "/session", { headers, data: { title: name } })
      expect(result.ok()).toBe(true)
      return { headers, id: (await result.json() as { id: string }).id }
    }))
    const seed = await request.put(server.url + "/web/workbench/item", {
      headers: sessions[1].headers,
      data: { title: "Saved graph", description: "", data: {
        kind: "workflow", name: "saved-graph",
        nodes: ["start", "assign", "template", "output"].map((kind, i) => ({
          kind, id: `n_${i}`, title: `Step ${i}`, x: 40 + i * 300, y: 120, agent: "general", prompt: "",
        })),
        edges: [0, 1, 2].map(i => ({ source: `n_${i}`, target: `n_${i + 1}` })),
      } },
    })
    expect(seed.ok(), await seed.text()).toBe(true)
    const { id } = await seed.json() as { id: string }
    const opened = await request.post(`${server.url}/api/session/${sessions[0].id}/runtime/open`, { headers: sessions[0].headers })
    expect(opened.ok()).toBe(true)
    await page.addInitScript(route => localStorage.setItem("stodex.desktop.window.desktop-test-window.last-active-url", route),
      `/server/${Buffer.from("sidecar").toString("base64url")}/session/${sessions[0].id}`)
    await page.reload()
    await expect(page.locator('[data-component="session-timeline"]')).toBeVisible()
    await page.locator('[data-action="activity-workflows"]').click()
    const card = page.locator(`.wb-item[data-item-id="${id}"]`)
    await expect(card).toBeVisible()
    let reads = 0
    page.on("request", req => {
      const url = new URL(req.url())
      if (req.method() === "GET" && url.pathname === "/web/workbench/item" && url.searchParams.get("id") === id) reads++
    })
    const label = await card.locator("footer").innerText()
    const rounds = []
    for (const round of ["first", "reopen"]) {
      const before = reads
      const frames = await card.evaluateHandle(el => ({ done: new Promise<{ ms: number; blank: number }>(resolve => {
        el.addEventListener("click", () => {
          const start = performance.now()
          let blank = 0
          const frame = () => {
            const view = document.querySelector('.wb-page[data-page="workflows"]')
            if (view?.querySelector(".wb-studio-edit-canvas [data-node-id]")?.checkVisibility())
              return resolve({ ms: performance.now() - start, blank })
            if (!view?.querySelector(".wb-items .wb-item")?.checkVisibility()) blank++
            if (performance.now() - start > 15000) return resolve({ ms: -1, blank })
            requestAnimationFrame(frame)
          }
          requestAnimationFrame(frame)
        }, { once: true, capture: true })
      }) }))
      await card.click()
      await expect(page.locator(".wb-studio-edit-canvas [data-node-id]")).toHaveCount(4)
      rounds.push({ round, reads: reads - before, ...await frames.evaluate(recording => recording.done) })
      await frames.dispose()
      if (round === "reopen") {
        const stage = page.locator(".wb-studio-edit-canvas .wb-canvas-stage")
        const recording = await stage.evaluateHandle(element => {
          const node = element.querySelector('[data-node-id="n_0"]')!
          const sample = () => {
            const canvas = element.getBoundingClientRect()
            const start = node.getBoundingClientRect()
            return [canvas.x, canvas.y, canvas.width, canvas.height, start.x, start.y]
          }
          const initial = sample()
          let movement = 0
          let frames = 0
          let active = true
          function tick() {
            if (!active) return
            movement = Math.max(movement, ...sample().map((n, i) => Math.abs(n - initial[i])))
            frames++
            requestAnimationFrame(tick)
          }
          tick()
          return { finish() { active = false; return { movement, frames } } }
        })
        const panel = page.locator(".wb-inspector:visible")
        await stage.locator('[data-node-id="n_1"] .wb-node-body').click()
        await expect(panel).toBeVisible()
        await panel.locator("textarea").first().fill("Save the selected node")
        await expect(page.locator(".wb-studio-status [data-dirty=false]")).toBeVisible()
        await panel.locator("header button").last().click()
        await stage.locator('[data-node-id="n_0"] .wb-node-body').click()
        const motion = await recording.evaluate(probe => probe.finish())
        await recording.dispose()
        await evidence(info, "inspector-layout", motion)
        expect(motion.frames).toBeGreaterThan(1)
        expect(motion.movement).toBeLessThanOrEqual(1)
        await expect(panel).not.toContainText("n_0")
        await page.screenshot({ path: info.outputPath("workflow-inspector.png"), scale: "css" })
        await panel.locator("header button").last().click()
        await page.locator(".wb-studio-nav nav").getByRole("button", { name: /Run logs|运行日志/i }).click()
        const filter = page.locator(".wb-log-filters select")
        await filter.focus()
        await filter.press("Space")
        await expect.poll(() => filter.evaluate(el => el.matches(":open"))).toBe(true)
        const popup = await filter.evaluate(el => ({
          appearance: getComputedStyle(el, "::picker(select)").appearance,
          radius: getComputedStyle(el, "::picker(select)").borderTopLeftRadius,
          optionRadius: getComputedStyle(el.querySelector("option")!).borderTopLeftRadius,
        }))
        expect(popup).toEqual({ appearance: "base-select", radius: "14px", optionRadius: "8px" })
        await page.screenshot({ path: info.outputPath("workflow-run-filter.png"), scale: "css" })
        await page.keyboard.press("ArrowDown")
        await page.keyboard.press("Enter")
        await expect(filter).toHaveValue("running")
        await filter.press("Space")
        await expect.poll(() => filter.evaluate(el => el.matches(":open"))).toBe(true)
        await page.keyboard.press("Escape")
        await expect.poll(() => filter.evaluate(el => el.matches(":open"))).toBe(false)
        await expect(filter).toBeFocused()
        await expect(filter).toHaveValue("running")
      }
      await page.locator(".wb-studio-back").click()
      await expect(card).toBeVisible()
    }
    await evidence(info, "existing-workflow-open", { label, rounds })
    expect(label).not.toContain("workflow-owner")
    expect(rounds[0].reads).toBe(1)
    expect(rounds[1].reads).toBe(0)
    expect(rounds.every(round => round.ms > 0 && round.blank === 0)).toBe(true)
  } finally {
    await desktop.application.close()
  }
})

test("settings moves personal materials, preserves revisions and can cancel before restart", async ({ request }, info) => {
  test.setTimeout(180_000)
  const root = await profile(info)
  await writeFile(resolve(root, "desktop/stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }))
  const project = info.outputPath("project-a")
  const other = info.outputPath("project-b")
  const destination = await mkdtemp(resolve(tmpdir(), "stodex-storage-qa-"))
  for (const folder of [project, other]) await mkdir(folder, { recursive: true })
  let desktop = await launch(root)
  const server = () => desktop.page.evaluate(() => window.api.awaitInitialization())
  async function openSettings() {
    await desktop.page.locator('[data-action="activity-settings"]').click()
    await expect(desktop.page.getByRole("tab", { name: /存储与迁移|Storage & migration/i })).toBeVisible()
  }
  const api = async (location: string, method: "get" | "post" | "put", endpoint: string, data?: object) => {
    const connection = await server()
    const response = await request[method](connection.url + "/web/workbench" + endpoint, { headers: {
      authorization: "Basic " + Buffer.from(connection.username + ":" + connection.password).toString("base64"),
      "x-stodex-directory": encodeURIComponent(location),
    }, data })
    expect(response.ok(), await response.text()).toBe(true)
    return response.json()
  }
  try {
    const library = (await api(project, "post", "/library/initialize", {})).directory as string
    const upload = { filename: "notes.md", base64: Buffer.from("before").toString("base64") }
    const initial = await api(library, "post", "/library/files", upload)
    const updated = await api(library, "post", "/library/files", {
      ...upload, id: initial.id, expectedRevision: initial.revision, base64: Buffer.from("after").toString("base64"),
    })
    const history = await api(library, "get", "/library/history?id=" + initial.id)
    const experience = await api(project, "put", "/item", { title: "My method", description: "", data: {
      kind: "experience", status: "ready", when: "Checking a draft", steps: ["Check references"], exceptions: "", source: "",
    } })
    const workflow = await api(project, "put", "/item", { title: "My graph", description: "", data: {
      kind: "workflow", name: "check-draft", nodes: ["start","output"].map((kind, i) => ({
        id: "n_" + i, kind, title: "Step " + i, x: 40 + i * 300, y: 120, agent: "general", prompt: "",
      })), edges: [{ source: "n_0", target: "n_1" }],
    } })
    const publication = await api(project, "post", "/workflow", { id: workflow.id, expectedRevision: workflow.revision })
    await openSettings()
    const navigation = desktop.page.locator(".settings-v2 [role=tablist]")
    const track = await navigation.evaluateHandle(list => {
      const result = { detachments: 0, before: null as { top: number; left: number } | null }
      const observer = new MutationObserver(records => {
        for (const record of records)
          if (Array.from(record.removedNodes).some(node => node.contains(list))) result.detachments++
      })
      observer.observe(document.body, { childList: true, subtree: true })
      const capture = () => { result.before = { top: list.scrollTop, left: list.scrollLeft } }
      list.addEventListener("pointerdown", capture, true)
      return { list, result, stop() { observer.disconnect(); list.removeEventListener("pointerdown", capture, true) } }
    })
    const tabs = navigation.getByRole("tab")
    await expect(navigation.getByRole("tab", { name: /模型设置|Model settings/i })).toHaveCount(1)
    await expect(tabs.filter({ hasText: /^(提供商|供应商|Providers)$/i })).toHaveCount(0)
    for (const tab of await tabs.all()) {
      await tab.click()
      await expect(tab).toHaveAttribute("aria-selected", "true")
      await expect(desktop.page.locator(".settings-v2-panel:visible")).toHaveCount(1)
      await expect(tab.locator("svg")).toBeVisible()
      expect(await track.evaluate(({ list, result }) => result.before &&
        Math.max(Math.abs(list.scrollTop - result.before.top), Math.abs(list.scrollLeft - result.before.left)))).toBeLessThanOrEqual(1)
    }
    expect(await track.evaluate(({ result, stop }) => { stop(); return result.detachments })).toBe(0)
    await track.dispose()
    await navigation.getByRole("tab", { name: /模型设置|Model settings/i }).click()
    await desktop.page.getByRole("button", { name: /添加供应商|Add provider/i }).click()
    const format = desktop.page.getByRole("combobox", { name: /API 格式|API format/i })
    await format.click()
    await expect.poll(() => format.evaluate((select: HTMLSelectElement) => {
      const options = Array.from(select.options, option => option.getBoundingClientRect())
      return select.matches(":open") && options[0].top >= select.getBoundingClientRect().bottom
        && options.at(-1)!.bottom <= window.innerHeight
    })).toBe(true)
    await format.locator("option").filter({ hasText: "OpenAI Responses" }).click()
    await expect(format).toHaveValue("@ai-sdk/openai")
    const search = desktop.page.locator(".settings-navigation-search input")
    await search.fill("外观")
    await expect(tabs).toHaveCount(1)
    await search.press("Escape")
    await desktop.page.getByRole("tab", { name: /通用|General/i }).click()
    await desktop.page.screenshot({ path: info.outputPath("settings-general.png"), scale: "css" })
    const appearance = desktop.page.getByRole("tab", { name: /外观|Appearance/i })
    await appearance.click()
    await expect(appearance.locator("svg.lucide-icon")).toBeVisible()
    await expect(desktop.page.getByText(/界面字体|Interface font/i).first()).toBeVisible()
    await desktop.page.screenshot({ path: info.outputPath("settings-appearance.png"), scale: "css" })
    const scheme = desktop.page.locator('[data-action="settings-color-scheme"] [data-component="select-v2"]')
    const schemeMenu = desktop.page.locator('[data-slot="select-v2-content"]:visible')
    await scheme.click()
    await expect(schemeMenu).toHaveCSS("border-top-left-radius", "14px")
    await schemeMenu.getByRole("option", { name: /深色|Dark/i }).click()
    await expect(desktop.page.locator("html")).toHaveAttribute("data-color-scheme", "dark")
    await scheme.click()
    await desktop.page.screenshot({ path: info.outputPath("settings-dark-menu.png"), scale: "css" })
    await desktop.page.keyboard.press("Escape")
    await expect(schemeMenu).toHaveCount(0)
    await expect(scheme).toBeFocused()
    await scheme.click()
    await schemeMenu.getByRole("option", { name: /浅色|Light/i }).click()
    const protocol = await desktop.page.context().newCDPSession(desktop.page)
    await protocol.send("DOM.enable")
    await protocol.send("CSS.enable")
    const dom = await protocol.send("DOM.getDocument")
    const selectors = [".desktop-toolbar-menu-trigger", '[data-selected] .settings-v2-tab-title']
    const visibleTitle = desktop.page.locator(selectors[1])
    const menuLabel = desktop.page.locator(selectors[0]).first()
    await expect(menuLabel).toHaveCSS("font-weight", "400")
    const fonts = await Promise.all(selectors.map(async (selector) => {
      const { nodeId } = await protocol.send("DOM.querySelector", { nodeId: dom.root.nodeId, selector })
      const { fonts } = await protocol.send("CSS.getPlatformFontsForNode", { nodeId })
      expect(fonts.some(font => /NotoSansSC|Noto Sans SC/i.test(font.familyName + font.postScriptName) && font.glyphCount > 0)).toBe(true)
      return { selector, fonts }
    }))
    await evidence(info, "settings-fonts", fonts)
    await protocol.detach()
    await desktop.page.locator(".desktop-toolbar-menus").screenshot({ path: info.outputPath("menu-font.png") })
    const fontInput = desktop.page.getByRole("textbox", { name: /界面字体|UI Font/i })
    await fontInput.fill("Arial")
    await expect(menuLabel).toHaveCSS("font-family", /^Arial,/)
    await expect(visibleTitle).toHaveCSS("font-family", /^Arial,/)
    await fontInput.fill("")
    await expect(menuLabel).toHaveCSS("font-family", /^"Noto Sans SC",/)
    await desktop.page.getByRole("tab", { name: /存储与迁移|Storage & migration/i }).click()
    const choose = desktop.page.locator('[data-action="settings-migrate-materials"]')
    await expect(choose).toBeEnabled()
    await desktop.application.evaluate(({ dialog }, selected) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] })
    }, destination)
    await choose.click()
    const pending = resolve(destination, "Stodex Materials")
    await expect(desktop.page.getByText(pending, { exact: true })).toBeVisible()
    await desktop.page.getByRole("button", { name: /^(取消|Cancel)$/ }).click()
    await expect(desktop.page.getByText(pending, { exact: true })).toHaveCount(0)
    await choose.click()
    await expect(desktop.page.getByText(pending, { exact: true })).toBeVisible()
    expect(desktop.errors).toEqual([])
    await desktop.application.close()
    desktop = await launch(root)
    const moved = (await api(other, "post", "/library/initialize", {})).directory as string
    expect(moved).toBe(resolve(pending, "library"))
    const file = await api(moved, "get", "/item?id=" + initial.id)
    expect(file.revision).toBe(updated.revision)
    expect(await readFile(resolve(moved, file.data.path), "utf8")).toBe("after")
    expect(await readFile(resolve(library, file.data.path), "utf8")).toBe("after")
    expect(await api(moved, "get", "/library/history?id=" + initial.id)).toEqual(history)
    expect(await api(other, "get", "/item?id=" + workflow.id)).toEqual(workflow)
    expect(await api(other, "get", "/item?id=" + experience.id)).toEqual(experience)
    expect(await api(other, "get", "/workflow?id=" + workflow.id)).toMatchObject({ name: publication.name, revision: workflow.revision })
    await openSettings()
    await desktop.page.getByRole("tab", { name: /存储与迁移|Storage & migration/i }).click()
    await expect(desktop.page.getByText(pending, { exact: true })).toBeVisible()
    await desktop.page.screenshot({ path: info.outputPath("settings-storage.png"), scale: "css" })
    await desktop.application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(860, 660))
    await desktop.application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25))
    await expect(desktop.page.locator('[data-action="settings-migrate-materials"]')).toBeVisible()
    expect(await desktop.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await desktop.page.screenshot({ path: info.outputPath("settings-scaled.png"), scale: "css" })
    expect(desktop.errors).toEqual([])
  } finally {
    await desktop.application.close()
    await rm(destination, { recursive: true, force: true })
  }
})

test("a cold launch opens chat after closing workflows and a renderer reload keeps workflows open", async ({}, info) => {
  const root = await profile(info)
  await writeFile(resolve(root, "desktop/stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }))
  let desktop = await launch(root)
  const routeKey = "stodex.desktop.window.desktop-test-window.last-active-url"
  try {
    await expect(desktop.page.locator('[data-action="activity-home"]')).toHaveAttribute("aria-pressed", "true")
    await desktop.page.locator('[data-action="activity-workflows"]').click()
    await expect(desktop.page.locator('.wb-page[data-page="workflows"] h1').first()).toBeVisible()
    await desktop.page.locator(".wb-heading").getByRole("button", { name: "新建工作流", exact: true }).click()
    await desktop.page.getByLabel("标题", { exact: true }).fill("启动恢复验收")
    await expect(desktop.page.locator(".wb-studio-status [role=status]")).toContainText("已保存")
    await expect.poll(() => desktop.page.evaluate(key => localStorage.getItem(key), routeKey)).toContain("workbenchItem=")
    await desktop.page.reload()
    await expect(desktop.page.getByLabel("标题", { exact: true })).toHaveValue("启动恢复验收")
    await desktop.application.close()
    desktop = await launch(root)
    await expect(desktop.page.locator('[data-action="activity-home"]')).toHaveAttribute("aria-pressed", "true")
    await expect(desktop.page.locator('[contenteditable="true"]').first()).toBeVisible()
    await expect(desktop.page.locator('.wb-page[data-page="workflows"]:visible')).toHaveCount(0)
    await desktop.page.locator('[data-action="activity-workflows"]').click()
    const saved = desktop.page.locator(".wb-item").filter({ hasText: "启动恢复验收" })
    await expect(saved).toBeVisible()
    await saved.click()
    await expect(desktop.page.getByLabel("标题", { exact: true })).toHaveValue("启动恢复验收")
    expect(desktop.errors).toEqual([])
  } finally {
    await desktop.application.close()
  }
})

test("a short Windows chat window scrolls with a light native thumb and no arrow buttons", async ({}, info) => {
  const desktop = await launch(await profile(info))
  try {
    const page = desktop.page
    const welcome = page.locator('[data-component="session-new-design"]')
    await expect(welcome).toBeVisible()
    for (const zoom of [1, 1.5]) {
      await desktop.application.evaluate(({ BrowserWindow }, zoom) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.setMinimumSize(240, 220)
        window.setContentSize(510, 440)
        window.webContents.setZoomFactor(zoom)
      }, zoom)
      await expect.poll(() => welcome.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0)
      await welcome.evaluate(el => { el.scrollTop = 0 })
      await page.mouse.move(3, 3)
      const bar = await welcome.evaluate(el => {
        return {
          width: getComputedStyle(el, "::-webkit-scrollbar").width,
          arrows: getComputedStyle(el, "::-webkit-scrollbar-button").display,
          radius: getComputedStyle(el, "::-webkit-scrollbar-thumb").borderRadius,
          documentGutter: innerWidth - document.documentElement.clientWidth,
        }
      })
      expect(bar).toEqual({ width: "10px", arrows: "none", radius: "999px", documentGutter: 0 })
      const sample = await welcome.evaluate(el => {
        const rect = el.getBoundingClientRect()
        return { x: (rect.right - 5) / innerWidth, y: (rect.top + 22) / innerHeight }
      })
      // Read the painted native window. Chromium's computed scrollbar pseudo-style can report its hover rule at rest.
      for (const hover of [false, true]) {
        const result = await desktop.application.evaluate(async ({ BrowserWindow }, { sample, hover }) => {
          const win = BrowserWindow.getAllWindows()[0]
          const [width, height] = win.getContentSize()
          win.webContents.sendInputEvent({ type: "mouseMove", x: hover ? Math.round(width * sample.x) : 3,
            y: hover ? Math.round(height * sample.y) : 3 })
          await win.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
          const frame = await win.webContents.capturePage(undefined, { stayHidden: true })
          const size = frame.getSize()
          const pixels = frame.crop({ x: Math.round(sample.x * size.width) - 1, y: Math.round(sample.y * size.height),
            width: 3, height: 24 }).toBitmap()
          const [red, green, blue] = hover ? [181, 182, 187] : [206, 206, 209]
          let painted = 0
          for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i] === blue && pixels[i + 1] === green && pixels[i + 2] === red) painted++
          }
          return { painted, png: hover ? undefined : frame.toPNG().toString("base64") }
        }, { sample, hover })
        if (result.png) await writeFile(info.outputPath(`chat-scrollbar-${zoom}.png`), Buffer.from(result.png, "base64"))
        expect(result.painted, `painted thumb at ${zoom}x, hover ${hover}`).toBeGreaterThan(40)
      }
      await welcome.hover()
      await page.mouse.wheel(0, 200)
      await expect.poll(() => welcome.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
      await page.mouse.wheel(0, -250)
      await expect.poll(() => welcome.evaluate(el => el.scrollTop)).toBe(0)
    }
    expect(desktop.errors).toEqual([])
  } finally {
    await desktop.application.close()
  }
})

test("the overflowing View menu has a narrow light thumb in both Windows titlebar layouts", async ({}, info) => {
  const desktop = await launch(await profile(info))
  const page = desktop.page
  try {
    await expect(page.locator('[data-action="activity-home"]')).toBeVisible()
    for (const width of [950, 320]) {
      await desktop.application.evaluate(({ BrowserWindow }, width) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.setMinimumSize(240, 220)
        window.setContentSize(width, 340)
        window.webContents.setZoomFactor(1)
      }, width)
      if (width === 320) {
        await page.locator(".desktop-toolbar-overflow").click()
        await page.locator('[data-desktop-group="view"]').hover()
      } else await page.locator('[data-desktop-menu="view"]').click()
      const menu = page.locator('[data-desktop-popup="view"]')
      await expect(menu).toBeVisible()
      await expect.poll(() => menu.evaluate(el => {
        const box = el.getBoundingClientRect()
        return box.left >= -1 && box.right <= innerWidth + 1
      })).toBe(true)
      await expect.poll(() => menu.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0)
      const thumb = await menu.evaluate(el => {
        const style = getComputedStyle(el, "::-webkit-scrollbar-thumb")
        const color = style.backgroundColor.match(/[\d.]+/g)?.map(Number) ?? []
        return {
          overflow: el.scrollHeight - el.clientHeight,
          track: getComputedStyle(el, "::-webkit-scrollbar").width,
          border: style.borderLeftWidth, color,
          arrows: getComputedStyle(el, "::-webkit-scrollbar-button").display,
        }
      })
      expect(thumb.overflow).toBeGreaterThan(0)
      expect(thumb.track).toBe("10px")
      const paintedWidth = parseFloat(thumb.track) - 2 * parseFloat(thumb.border)
      // Chromium snaps each border to a device pixel at fractional Windows scaling.
      expect(paintedWidth).toBeGreaterThanOrEqual(3)
      expect(paintedWidth).toBeLessThanOrEqual(5.5)
      expect(thumb.arrows).toBe("none")
      expect(thumb.color.length).toBeGreaterThanOrEqual(3)
      const alpha = thumb.color[3] ?? 1
      expect(thumb.color.slice(0, 3).every(channel => channel * alpha + 248 * (1 - alpha) > 185)).toBe(true)
      await menu.hover()
      await page.mouse.wheel(0, 1200)
      await expect.poll(() => menu.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2)
      await expect.poll(() => menu.evaluate(el => {
        const box = el.getBoundingClientRect()
        return el.hasAttribute("data-expanded") &&
          el.contains(document.elementFromPoint(box.left + 24, box.top + box.height / 2))
      })).toBe(true)
      await menu.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)))
      const capture = await desktop.application.evaluate(async ({ BrowserWindow }) =>
        (await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined, { stayHidden: true })).toPNG().toString("base64"))
      await writeFile(info.outputPath(`view-menu-${width}.png`), Buffer.from(capture, "base64"))
      await page.keyboard.press("Escape")
      await expect(menu).toBeHidden()
    }
    expect(desktop.errors).toEqual([])
  } finally {
    await desktop.application.close()
  }
})

test("Chinese desktop menus stay horizontal and experience search stays beside refresh when resized", async ({}, info) => {
  test.setTimeout(120_000)
  const root = await profile(info)
  await writeFile(resolve(root, "desktop/stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }))
  const desktop = await launch(root)
  const page = desktop.page
  try {
    await expect(page.locator("[data-desktop-menu=file]")).toHaveText("文件")
    const toolbar = page.locator(".desktop-toolbar")
    const navigation = toolbar.locator(":scope > button")
    expect(await navigation.evaluateAll(items => items.map(item => item.getAttribute("aria-label"))))
      .toEqual(["切换侧边栏", "返回", "前进"])
    const sidebar = navigation.first()
    const bounds = await navigation.evaluateAll(items => items.map(item => {
      const box = item.getBoundingClientRect()
      return { center: box.x + box.width / 2, width: box.width, height: box.height }
    }))
    expect(bounds[0].width).toBe(bounds[0].height)
    expect(bounds[1].center - bounds[0].center).toBeCloseTo(36, 0)
    await expect(sidebar).toHaveCSS("border-radius", "50%")
    await expect(sidebar.locator("rect")).toHaveAttribute("rx", "3.2")
    const initial = await sidebar.getAttribute("aria-expanded")
    await sidebar.click()
    await expect(page.locator('[data-component="web-layout"]')).toHaveAttribute("data-sidebar-collapsed", String(initial === "true"))
    await expect(sidebar).toHaveAttribute("aria-expanded", String(initial !== "true"))
    await sidebar.click()
    await expect(sidebar).toHaveAttribute("aria-expanded", initial!)
    await page.mouse.move(360, 200)
    await page.locator(".web-navigation").evaluate(async el => {
      await Promise.all(el.getAnimations({ subtree: true }).filter(animation =>
        animation.effect && Number.isFinite(animation.effect.getComputedTiming().endTime),
      ).map(animation => animation.finished.catch(() => {})))
    })
    const home = page.locator('[data-action="activity-home"]')
    await expect(home).toHaveAttribute("aria-pressed", "true")
    const house = home.locator("path").first()
    expect(await house.evaluate(path => {
      const shape = path as SVGPathElement
      return [[12, 7], [6, 17], [12, 18]].map(([x, y]) => shape.isPointInFill(new DOMPoint(x, y)))
    })).toEqual([true, true, false])
    const header = await desktop.application.evaluate(async ({ BrowserWindow }) =>
      (await BrowserWindow.getAllWindows()[0].webContents.capturePage({ x: 0, y: 0, width: 360, height: 245 }, { stayHidden: true })).toPNG().toString("base64"))
    await writeFile(info.outputPath("home-toolbar.png"), Buffer.from(header, "base64"))
    await page.locator('[data-action="activity-experience"]').click()
    await expect(page.locator('.wb-heading h1')).toHaveText("工作经验")
    await expect(home).toHaveAttribute("aria-pressed", "false")
    await expect(home.locator("svg")).toHaveAttribute("fill", "none")
    for (const [width, zoom] of [[378, 1], [565, 1.25], [320, 1], [1100, 1]] as const) {
      await desktop.application.evaluate(async ({ BrowserWindow }, width) => {
        const window = BrowserWindow.getAllWindows()[0]
        if (window.isMaximized()) await new Promise<void>(done => {
          window.once("unmaximize", done)
          window.unmaximize()
        })
        window.setContentSize(width, 820)
      }, width)
      await page.evaluate(factor => window.api.setZoomFactor(factor), zoom)
      await expect.poll(() => page.evaluate(() => Math.round(innerWidth))).toBe(Math.round(width / zoom))
      await page.evaluate(() => document.fonts.ready)
      const compact = page.locator(".desktop-toolbar-overflow")
      if (width === 320) await expect(compact).toBeVisible()
      if (width !== 320) {
        const labels = page.locator("[data-desktop-menu]")
        await expect(labels.first()).toBeVisible()
        const positions = await labels.evaluateAll(nodes => nodes.map(node => {
          const range = document.createRange()
          range.selectNodeContents(node)
          const box = node.getBoundingClientRect()
          return {
            lines: range.getClientRects().length, top: Math.round(box.top),
            inside: box.right <= node.closest(".desktop-titlebar-caption")!.getBoundingClientRect().right,
          }
        }))
        await evidence(info, "titlebar-" + width, positions)
        expect(positions.map(item => item.lines)).toEqual([1, 1, 1, 1])
        expect(new Set(positions.map(item => item.top)).size).toBe(1)
        expect(positions.every(item => item.inside)).toBe(true)
      }
      for (const id of ["file", "edit", "view", "help"]) {
        if (width === 320) {
          await compact.click()
          const group = page.locator('[data-desktop-group="' + id + '"]')
          await expect(group).toBeVisible()
          if (id === "file" || id === "view") {
            await group.hover()
          } else {
            await group.focus()
            await page.keyboard.press("ArrowRight")
          }
        } else {
          await page.locator('[data-desktop-menu="' + id + '"]').click()
        }
        const popup = page.locator('[data-desktop-popup="' + id + '"]')
        await expect(popup).toBeVisible()
        await expect(popup.getByRole("menuitem").first()).toBeVisible()
        await page.keyboard.press("Escape")
        await expect(popup).toBeHidden()
        if (width === 320) await expect(page.locator("[data-desktop-group]:visible")).toHaveCount(0)
        await expect(page.locator(".wb-heading h1")).toHaveText("工作经验")
        expect(desktop.errors).toEqual([])
      }
      const search = page.locator(".wb-filters .wb-search")
      const refresh = page.locator(".wb-filters .wb-refresh")
      await expect(search).toBeVisible()
      const rects = await Promise.all([search.boundingBox(), refresh.boundingBox()])
      const [a, b] = rects
      if (!a || !b) throw new Error("Missing search or refresh")
      expect(Math.abs(a.y + a.height / 2 - b.y - b.height / 2)).toBeLessThan(2)
      expect(b.x).toBeGreaterThanOrEqual(a.x + a.width - 1)
      await refresh.click()
      await page.mouse.move(0, 0)
      if (width === 378 || width === 320) {
        if (width === 320) {
          await compact.click()
          const group = page.locator('[data-desktop-group="file"]')
          await expect(group).toBeVisible()
          await group.evaluate(async item => {
            await Promise.all(item.closest('[role="menu"]')!.getAnimations({ subtree: true })
              .map(animation => animation.finished.catch(() => {})))
          })
        }
        const png = await desktop.application.evaluate(async ({ BrowserWindow }) => {
          const contents = BrowserWindow.getAllWindows()[0].webContents
          await contents.capturePage(undefined, { stayHidden: true })
          await contents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
          return (await contents.capturePage(undefined, { stayHidden: true })).toPNG().toString("base64")
        })
        await writeFile(info.outputPath(width === 378 ? "experience-narrow.png" : "compact-menu.png"), Buffer.from(png, "base64"))
        if (width === 320) await page.keyboard.press("Escape")
      }
    }
  } finally {
    await desktop.application.close()
  }
})
