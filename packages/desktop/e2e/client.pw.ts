import { _electron, expect, test, type TestInfo } from "@playwright/test"
import { createRequire } from "node:module"
import { execFile } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fixture } from "../../app/e2e/smoke/session-timeline.fixture"
import { mockStodexServer } from "../../app/e2e/utils/mock-server"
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
} from "../../app/e2e/performance/timeline-stability/fixture"

const require = createRequire(import.meta.url)

async function evidence(info: TestInfo, name: string, value: unknown) {
  const path = info.outputPath(`${name}.json`)
  await writeFile(path, JSON.stringify(value, null, 2))
  await info.attach(name, { path, contentType: "application/json" })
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

test("starts with an empty native profile", async ({}, info) => {
  const desktop = await launch(info.outputPath("empty-profile"))
  try {
    await expect(desktop.page.locator('[data-component="web-layout"]')).toBeVisible()
    await expect(desktop.page.locator('[contenteditable="true"]')).toBeVisible()
    const chrome = desktop.page.locator('[data-component="desktop-titlebar"]')
    await expect(chrome).toBeVisible()
    expect(
      await desktop.page.evaluate(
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
    await expect(chrome).toHaveAttribute("data-dimmed", "true")
    await expect(chrome).toHaveAttribute("data-caption-color", "#959595")
    await expect(desktop.page.locator('[data-action="settings-new-layout-designs"]')).toHaveCount(0)
    await desktop.page.locator('[data-action="settings-message-font-size"]').click()
    await desktop.page.getByRole("option", { name: "20 px", exact: true }).click()
    await desktop.page.getByRole("button", { name: "Close", exact: true }).click()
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

test("scrolls and selects text through 400 formatted turns while a new reply streams", async ({}, info) => {
  const port = 45822
  const server = `http://127.0.0.1:${port}`
  const root = await profile(info, server)
  const desktop = await launch(root, port)
  const trace = process.env.STODEX_DESKTOP_TRACE === "1" ? info.outputPath("electron-trace.json") : undefined
  try {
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
    if (trace)
      await desktop.application.evaluate(({ contentTracing }) =>
        contentTracing.startRecording({
          included_categories: [
            "devtools.timeline",
            "blink.user_timing",
            "v8.execute",
            "toplevel",
            "disabled-by-default-devtools.timeline",
            "disabled-by-default-v8.cpu_profiler",
          ],
          excluded_categories: ["*"],
        }),
      )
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
    const selectable = '[data-slot="user-message-text"], p, li, td, th'
    const anchor = await viewport.evaluate((root) => {
      const visible = root.getBoundingClientRect()
      for (const row of root.querySelectorAll<HTMLElement>("[data-timeline-key]")) {
        const bounds = row.getBoundingClientRect()
        if (bounds.bottom < visible.top + 52 || bounds.top >= visible.bottom - 40) continue
        const text = [...row.querySelectorAll<HTMLElement>('[data-slot="user-message-text"], p, li, td, th')].findIndex(
          (element) => {
            const bounds = element.getBoundingClientRect()
            return !!element.textContent?.trim() && bounds.top >= visible.top + 8 && bounds.bottom <= visible.bottom - 8
          }
        )
        if (text !== -1) return { key: row.dataset.timelineKey!, y: bounds.top, text }
      }
      throw new Error("No fully visible text to select")
    })
    const target = viewport.locator(`[data-timeline-key="${anchor.key}"]`)
    expect(anchor.text).toBeGreaterThanOrEqual(0)
    // Select visible text without Playwright scrolling a clipped paragraph into view.
    await target.locator(selectable).nth(anchor.text).dblclick()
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
    for (const action of ["agent-manager", "activity-tasks", "activity-usage", "activity-library", "activity-workflows", "activity-experience"]) {
      expect(await rail.locator(`[data-action="${action}"]`).isEnabled(), action).toBe(true)
    }
    for (const [action, surface] of [
      ["agent-manager", '[data-component="web-agent-manager"]'],
      ["activity-workflows", '.wb-page[data-page="workflows"] .wb-heading h1'],
      ["activity-experience", '.wb-page[data-page="experience"] .wb-heading h1'],
      ["activity-tasks", '.activity-page[data-page="tasks"] h1'],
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
      await clock.dispose()
      const route = await page.evaluate(() => localStorage.getItem("stodex.desktop.window.desktop-test-window.last-active-url"))
      expect(route?.split("?")[0]).toBe("/")
    }
    await rail.locator('[data-action="activity-home"]').click()
    await expect(page.locator('[data-component="new-session-page"]')).toBeVisible()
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

async function launchRail(info: TestInfo) {
  const desktop = await launch(await profile(info))
  await desktop.application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    window.webContents.setBackgroundThrottling(false)
    window.showInactive()
  })
  await expect.poll(() => desktop.page.evaluate(() => document.visibilityState)).toBe("visible")
  return desktop
}
