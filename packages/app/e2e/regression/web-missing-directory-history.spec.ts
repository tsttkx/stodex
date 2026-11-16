import { expandHistorySession } from "../utils/history-navigation"
import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { assistantMessage, session, textPart, userMessage } from "../performance/timeline-stability/fixture"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const unavailableDirectory = "C:/Stodex/Removed project 历史"
const availableDirectory = "C:/Stodex/Existing project"
const saved = session({
  id: "ses_missing_directory",
  projectID: "global",
  directory: unavailableDirectory,
  title: "Saved conversation",
})
const available = session({
  id: "ses_available_directory",
  projectID: "global",
  directory: availableDirectory,
  title: "Available conversation",
})
const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`

test("retained missing projects use the reference gray in the sidebar", async ({ page }) => {
  await setup(page, { storage: "native", status: "missing" })
  await page.goto(href(saved.id))
  const projects = page.getByRole("button", { name: "Projects", exact: true })
  if ((await projects.getAttribute("aria-expanded")) !== "true") await projects.click()
  const toggle = page.locator('.web-history-directory[data-directory-missing="true"] .web-history-directory-toggle').first()
  await expect(toggle).toHaveCSS("color", "rgb(175, 176, 177)")
  await toggle.hover()
  await expect(toggle).toHaveCSS("color", "rgb(175, 176, 177)")
})

test("a missing folder is dimmed while its original conversation still submits with the selected model", async ({ page }) => {
  await setup(page, { storage: "native", status: "missing" })
  const prompts: { id: string; model: { providerID: string; id: string }; prompt: { text: string } }[] = []
  await page.route((url) => url.pathname === `/web/session/${saved.id}/submit`, async (route) => {
    const body = route.request().postDataJSON()
    prompts.push(body)
    await route.fulfill({ json: { data: { id: body.id, sessionID: saved.id } } })
  })
  await page.goto(href(saved.id))
  const projects = page.getByRole("button", { name: "Projects", exact: true })
  if ((await projects.getAttribute("aria-expanded")) !== "true") await projects.click()
  const folder = page.locator('[data-component="web-history-directory"]').filter({ hasText: "Removed project 历史" })
  await expect(folder).toHaveAttribute("data-directory-missing", "true")
  const toggle = folder.locator('[data-action="history-directory-toggle"]')
  await expect(toggle).toBeEnabled()
  expect(await toggle.evaluate((element) => getComputedStyle(element).color)).not.toBe("rgb(0, 0, 0)")
  const editor = page.locator('[data-component="prompt-input"]')
  await expect(editor).toBeEditable()
  await editor.fill("Continue this saved conversation without files.")
  await page.locator('[data-action="prompt-submit"]').click()
  await expect.poll(() => prompts).toHaveLength(1)
  expect(prompts[0]).toMatchObject({
    prompt: { text: "Continue this saved conversation without files." },
    model: { providerID: "stodex", id: "claude-opus-4-6" },
  })
  await expect(page).toHaveURL(href(saved.id))
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Native reply preserved.")
})

for (const input of [
  { storage: "native", status: "missing", reason: "The working directory no longer exists." },
  { storage: "legacy", status: "not-directory", reason: "The working directory path is not a directory." },
  { storage: "mixed", status: "unavailable", reason: "The working directory cannot be accessed right now." },
] as const) {
  test(`${input.storage} saved history remains readable when its directory is ${input.status}`, async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const state = await setup(page, input)
    await page.goto(href(saved.id))
    const banner = page.locator('[data-component="web-directory-unavailable"]')
    const timeline = page.locator('[data-component="session-timeline"]')
    const inspect = async () => {
      if (input.status === "missing") {
        await expect(banner).toHaveCount(0)
        await expect(page.locator('[data-component="prompt-input"]')).toBeEditable()
        await expect(page.locator('[data-action="prompt-model"]')).toBeEnabled()
      }
      if (input.status !== "missing") {
        await expect(banner).toContainText("Working directory unavailable")
        await expect(banner).toContainText(input.reason)
        await expect(banner).toContainText(unavailableDirectory)
        await expect(page.locator('[data-component="prompt-input"]')).toHaveCount(0)
        await expect(page.locator('[data-action="prompt-model"]')).toHaveCount(0)
      }
      await expect(page.locator(".web-conversation-heading small")).toHaveText("Working directory unavailable · Stodex")
      await expect(page.locator(".web-conversation-heading small")).toHaveAttribute("title", unavailableDirectory)
      await expect(page.getByRole("button", { name: "Status", exact: true })).toHaveCount(0)
      await expect(timeline).toContainText(
        input.storage === "legacy" ? "Legacy reply preserved." : "Native reply preserved.",
      )
      if (input.storage === "mixed") await expect(timeline).toContainText("Legacy request preserved.")
      await timeline.locator(".web-response-footer").last().hover()
      await timeline.getByRole("button", { name: "Copy response", exact: true }).last().click()
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText().then((value) => value.replaceAll("\r\n", "\n"))))
        .toBe(input.storage === "legacy" ? "Legacy reply preserved." : "Native reply preserved.")
      expect(state.unavailableRuntimeRequests).toEqual([])
      expect(state.writes.filter((request) => !request.includes(`/web/session/${available.id}/connect`))).toEqual([])
    }
    await inspect()
    await page.reload()
    await inspect()
    await expandHistorySession(page.locator(`[data-action="history-session-select"][href="${href(available.id)}"]`))
    await page.locator(`[data-action="history-session-select"][href="${href(available.id)}"]`).click()
    await expect(page).toHaveURL(href(available.id))
    await expect(banner).toHaveCount(0)
    await expect(timeline).toContainText("Available reply preserved.")
    await expect(page.locator(".web-conversation-heading small")).toHaveText("Existing project · Stodex")
    await expandHistorySession(page.locator(`[data-action="history-session-select"][href="${href(saved.id)}"]`))
    await page.locator(`[data-action="history-session-select"][href="${href(saved.id)}"]`).click()
    await expect(page).toHaveURL(href(saved.id))
    await inspect()
  })
}

for (const entry of ["rail", "Home rail", "Home sidebar project"] as const) {
  test(`New session from missing-directory ${entry} selects an available folder without relocating saved history`, async ({
    page,
  }) => {
    const state = await setup(page, { storage: "native", status: "missing" })
    await page.route(
      (url) => url.pathname === "/native/directory-picker",
      (route) =>
        route.fulfill({
          json: route.request().method() === "GET" ? { available: true } : { paths: [availableDirectory] },
        }),
    )
    await page.goto(href(saved.id))
    await expect(page.locator('[data-component="prompt-input"]')).toBeEditable()
    if (entry !== "rail") await page.goto("/")
    if (entry !== "Home sidebar project")
      await page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true }).click()
    if (entry === "Home sidebar project") {
      const projects = page.getByRole("button", { name: "Projects", exact: true })
      if ((await projects.getAttribute("aria-expanded")) !== "true") await projects.click()
      const project = page.locator('[data-component="web-history-directory"]').filter({ hasText: "Removed project 历史" })
      await expect(project).toHaveCount(1)
      await project.hover()
      await project.locator('[data-action="history-directory-new"]').click()
    }
    await expect(page).toHaveURL(/\/new-session\?draftId=/)
    await expect
      .poll(() =>
        page.evaluate(() => {
          const id = new URL(location.href).searchParams.get("draftId")
          const tabs: { draftID?: string; directory?: string }[] = JSON.parse(
            localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]",
          )
          return tabs.find((tab) => tab.draftID === id)?.directory
        }),
      )
      .toBe(availableDirectory)
    await expect(page.locator('[data-action="prompt-model"]')).toBeEnabled()
    expect(state.unavailableRuntimeRequests).toEqual([])
    expect(state.writes).toEqual(entry === "Home rail" ? [] : ["POST /native/directory-picker"])
    await expandHistorySession(page.locator(`[data-action="history-session-select"][href="${href(saved.id)}"]`))
    await page.locator(`[data-action="history-session-select"][href="${href(saved.id)}"]`).click()
    await expect(page.locator('[data-component="prompt-input"]')).toBeEditable()
    expect(saved.directory).toBe(unavailableDirectory)
  })
}

test("directory preflight failures show a retry and restore the saved conversation", async ({ page }) => {
  await setup(page, { storage: "native", status: "missing" })
  let failed = true
  await page.route(
    (url) => url.pathname === "/path",
    (route) => {
      const directory =
        new URL(route.request().url()).searchParams.get("directory") ??
        decodeURIComponent(route.request().headers()["x-stodex-directory"] ?? availableDirectory)
      if (directory === unavailableDirectory && failed)
        return route.fulfill({ status: 503, json: { message: "Directory preflight unavailable" } })
      return route.fulfill({
        json: {
          home: "C:/Stodex",
          config: "C:/Stodex/config",
          state: "C:/Stodex/state",
          worktree: directory,
          directory,
          directoryStatus: "available",
        },
      })
    },
  )
  await page.goto(href(saved.id))
  const banner = page.locator('[data-component="web-directory-unavailable"]')
  await expect(banner.getByRole("alert")).toContainText("Directory preflight unavailable")
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Native reply preserved.")
  failed = false
  await banner.getByRole("button", { name: "Retry", exact: true }).click()
  await expect(banner).toHaveCount(0)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Native reply preserved.")
})

test("an existing running session can still be stopped when its directory is missing", async ({ page }) => {
  const state = await setup(page, { storage: "native", status: "missing" })
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  await page.route(
    (url) => url.pathname === `/api/session/${saved.id}/interrupt`,
    (route) => route.fulfill({ json: {} }),
  )
  await page.goto(href(saved.id))
  await expect(page.locator('[data-component="prompt-input"]')).toBeEditable()
  await transport.waitForConnection()
  await transport.send({
    directory: unavailableDirectory,
    payload: { type: "session.status", properties: { sessionID: saved.id, status: { type: "busy" } } },
  })
  const stop = page.locator('[data-action="prompt-submit"][aria-label="Stop"]')
  await expect(stop).toBeEnabled()
  await stop.click()
  await expect.poll(() => state.writes).toEqual([`POST /api/session/${saved.id}/interrupt`])
  await transport.send({
    directory: unavailableDirectory,
    payload: { type: "session.status", properties: { sessionID: saved.id, status: { type: "idle" } } },
  })
  await expect(stop).toHaveCount(0)
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Native reply preserved.")
  expect(state.unavailableRuntimeRequests).toEqual([])
})

test("a pending directory response does not temporarily enable workspace execution before missing status arrives", async ({
  page,
}) => {
  const state = await setup(page, { storage: "native", status: "missing" })
  const gate = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  await page.route(
    (url) => url.pathname === "/path",
    async (route) => {
      const target =
        new URL(route.request().url()).searchParams.get("directory") ??
        decodeURIComponent(route.request().headers()["x-stodex-directory"] ?? "")
      if (target !== unavailableDirectory) return route.fallback()
      reached.resolve()
      await gate.promise
      return route.fallback()
    },
  )
  try {
    await page.goto(href(saved.id))
    await reached.promise
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    await expect(page.locator('[data-component="prompt-input"]')).toHaveAttribute("contenteditable", "false")
    expect(state.unavailableRuntimeRequests).toEqual([])
    expect(state.writes).toEqual([])
    gate.resolve()
    await expect(page.locator('[data-component="prompt-input"]')).toBeEditable()
    await expect(page.locator('[data-component="web-directory-unavailable"]')).toHaveCount(0)
    await expect(page.locator('[data-component="session-timeline"]')).toContainText("Native reply preserved.")
    expect(state.unavailableRuntimeRequests).toEqual([])
    expect(state.writes).toEqual([])
  } finally {
    gate.resolve()
  }
})

test("cold missing-directory history restores Stop from the real status snapshot without SSE", async ({ page }) => {
  const state = await setup(page, { storage: "native", status: "missing" })
  const runtime = { busy: true, reads: 0 }
  await page.route(
    (url) => url.pathname === "/session/status",
    (route) => {
      runtime.reads++
      return route.fulfill({ json: runtime.busy ? { [saved.id]: { type: "busy" } } : {} })
    },
  )
  await page.route(
    (url) => url.pathname === `/api/session/${saved.id}/interrupt`,
    (route) => {
      runtime.busy = false
      return route.fulfill({ json: {} })
    },
  )
  await page.goto(href(saved.id))
  const stop = page.locator('[data-action="prompt-submit"][aria-label="Stop"]')
  await expect(stop).toBeEnabled()
  expect(runtime.reads).toBeGreaterThan(0)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  await stop.click()
  await expect.poll(() => state.writes).toEqual([`POST /api/session/${saved.id}/interrupt`])
  await page.reload()
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Native reply preserved.")
  await expect(stop).toHaveCount(0)
  expect(state.unavailableRuntimeRequests).toEqual([])
})

test("an older server without directoryStatus still permits its existing conversation composer", async ({ page }) => {
  const state = await setup(page, { storage: "native" })
  await page.goto(href(saved.id))
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Native reply preserved.")
  await expect(page.locator('[data-component="web-directory-unavailable"]')).toHaveCount(0)
  await expect(page.locator(".web-conversation-heading small")).toHaveText("Removed project 历史 · Stodex")
  await page.locator('[data-component="prompt-input"]').fill("Compatible existing directory")
  await expect(page.locator('[data-action="prompt-submit"]')).toBeEnabled()
  expect(state.writes.filter((write) => write.endsWith("/prompt"))).toEqual([])
})

async function setup(
  page: Page,
  input: { storage: "native" | "legacy" | "mixed"; status?: "missing" | "not-directory" | "unavailable" },
) {
  await page.setViewportSize({ width: 1280, height: 900 })
  const legacy = [
    userMessage([{ type: "text", id: "prt_legacy_user", text: "Legacy request preserved." }], {
      id: "msg_1000_legacy_user",
      created: 1,
    }),
    assistantMessage([textPart("prt_legacy_reply", "Legacy reply preserved.")], {
      id: "msg_1001_legacy_reply",
      parentID: "msg_1000_legacy_user",
      created: 2,
    }),
  ].map((message) => ({
    info: { ...message.info, sessionID: saved.id },
    parts: message.parts.map((part) => ({ ...part, sessionID: saved.id })),
  }))
  await mockStodexServer(page, {
    directory: availableDirectory,
    project: { id: "global", worktree: unavailableDirectory, sandboxes: [], time: { created: 1 } },
    provider: fixture.provider,
    sessions: [saved, available],
    sessionStatus: {},
    pageMessages: (id) => ({ items: id === saved.id && input.storage !== "native" ? legacy : [] }),
  })
  await page.route(
    (url) => url.pathname === "/path",
    (route) => {
      const target =
        new URL(route.request().url()).searchParams.get("directory") ??
        (route.request().headers()["x-stodex-directory"]
          ? decodeURIComponent(route.request().headers()["x-stodex-directory"]!)
          : undefined) ??
        availableDirectory
      return route.fulfill({
        json: {
          home: "C:/Stodex",
          config: "C:/Stodex/config",
          state: "C:/Stodex/state",
          worktree: target,
          directory: target,
          directoryStatus: target === unavailableDirectory ? input.status : "available",
        },
      })
    },
  )
  await page.route(
    (url) => /^\/api\/session\/[^/]+\/message$/.test(url.pathname),
    (route) => {
      const target = new URL(route.request().url()).pathname.includes(saved.id) ? saved : available
      const history: SessionMessage[] =
        target === saved && input.storage === "legacy"
          ? []
          : [
              {
                type: "user",
                id: `msg_2000_${target.id}_native_user`,
                text: "Native request preserved.",
                time: { created: 4 },
              },
              {
                type: "assistant",
                id: `msg_2001_${target.id}_native_reply`,
                agent: "general",
                model: { providerID: "stodex", id: "claude-opus-4-6" },
                time: { created: 5, completed: 6 },
                finish: "stop",
                content: [
                  {
                    type: "text",
                    id: "txt-0",
                    text: target === saved ? "Native reply preserved." : "Available reply preserved.",
                  },
                ],
              },
            ]
      return route.fulfill({ json: { data: [...history].reverse(), cursor: {} } })
    },
  )
  const state = { writes: [] as string[], unavailableRuntimeRequests: [] as string[] }
  page.on("request", (request) => {
    if (!["fetch", "xhr", "eventsource"].includes(request.resourceType())) return
    const url = new URL(request.url())
    const target =
      url.searchParams.get("directory") ?? decodeURIComponent(request.headers()["x-stodex-directory"] ?? "")
    if (
      target === unavailableDirectory &&
        /^\/(mcp|lsp|file|find|pty|command|api\/reference)(\/|$)/.test(url.pathname))
      state.unavailableRuntimeRequests.push(`${request.method()} ${url.pathname}`)
    if (
      ["POST", "PATCH", "PUT", "DELETE"].includes(request.method()) &&
      !/^\/api\/session\/[^/]+\/runtime\/open$/.test(url.pathname)
    )
      state.writes.push(`${request.method()} ${url.pathname}`)
  })
  await page.addInitScript(() => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  })
  return state
}
