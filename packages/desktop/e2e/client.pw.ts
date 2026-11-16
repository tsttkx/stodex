import { _electron, expect, test, type TestInfo } from "@playwright/test"
import { createRequire } from "node:module"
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
    await desktop.page.locator(".web-rail button").last().click()
    await expect(desktop.page.locator(".settings-v2-web")).toBeVisible()
    await expect(desktop.page.locator('[data-action="settings-new-layout-designs"]')).toHaveCount(0)
    await desktop.page.locator('[data-action="settings-message-font-size"]').click()
    await desktop.page.getByRole("option", { name: "20 px", exact: true }).click()
    await desktop.page.getByRole("button", { name: "Close", exact: true }).click()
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
    for (const message of messages) {
      const part = message.parts[0]
      if (message.info.role === "assistant" && part?.type === "text")
        part.text += "\n\n| File | Status |\n| --- | --- |\n" + "| example.ts | verified |\n".repeat(8)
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
            "v8.execute",
            "toplevel",
            "disabled-by-default-devtools.timeline",
            "disabled-by-default-v8.cpu_profiler",
          ],
          excluded_categories: ["*"],
        }),
      )
    const probe = await desktop.page.evaluateHandle(() => {
      const intervals: number[] = []
      let last = 0,
        frame = 0
      const sample = (now: number) => {
        if (last) intervals.push(now - last)
        last = now
        frame = requestAnimationFrame(sample)
      }
      frame = requestAnimationFrame(sample)
      return () => {
        cancelAnimationFrame(frame)
        intervals.sort((a, b) => a - b)
        return {
          intervals,
          p95Ms: intervals[Math.floor(intervals.length * 0.95)],
          maxMs: intervals.at(-1),
          over50Ms: intervals.filter((ms) => ms > 50).length,
        }
      }
    })
    await viewport.hover()
    for (let i = 0; i < 40; i++) await desktop.page.mouse.wheel(0, -160)
    const anchor = await viewport.evaluate((root) => {
      const top = root.getBoundingClientRect().top
      const row = [...root.querySelectorAll<HTMLElement>("[data-timeline-key]")].find((el) => {
        const bounds = el.getBoundingClientRect()
        return bounds.top < top + 120 && bounds.bottom > top + 120
      })!
      return { key: row.dataset.timelineKey!, y: row.getBoundingClientRect().top }
    })
    const target = viewport.locator(`[data-timeline-key="${anchor.key}"]`)
    await target.locator('[data-slot="user-message-text"], p').first().dblclick()
    for (let i = 0; i < 40; i++) await transport.send(partDelta("prt_desktop_stream", ` update-${i}`, reply.info.id))
    await expect.poll(async () => Math.abs((await target.boundingBox())!.y - anchor.y)).toBeLessThan(2)
    await desktop.page.getByRole("button", { name: "Jump to latest", exact: true }).click()
    await expect(desktop.page.getByText(/Desktop streaming response\. update-0/)).toBeVisible()
    const metrics = await probe.evaluate((stop) => stop())
    expect(metrics.intervals.length).toBeGreaterThan(0)
    expect(desktop.errors).toEqual([])
    await evidence(info, "desktop-long-conversation", metrics)
    console.log(`DESKTOP_TIMELINE ${JSON.stringify({ ...metrics, intervals: undefined, turns: 400, deltas: 40 })}`)
    if (process.env.STODEX_DESKTOP_MANUAL === "1") await desktop.page.pause()
  } finally {
    if (trace) {
      await desktop.application.evaluate(({ contentTracing }, path) => contentTracing.stopRecording(path), trace)
      await info.attach("electron-trace", { path: trace, contentType: "application/json" })
    }
    await desktop.application.close()
  }
})
