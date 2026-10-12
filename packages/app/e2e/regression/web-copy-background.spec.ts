import { expect, test, type Page } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { assistantMessage, session, sessionID, textPart, userMessage } from "../performance/timeline-stability/fixture"

const code = 'const answer = "你好 👋:42"'
const full = `Latest response\n\n\`\`\`ts\n${code}\n\`\`\`\n\nDone.`
const serverB = `http://127.0.0.1:${Number(new URL(fixture.serverKey).port) + 1}`

async function setup(
  page: Page,
  options: {
    draft?: boolean
    crossServer?: boolean
    delayBackground?: boolean
    delayPreference?: boolean
    failPreference?: boolean
    failBackground?: boolean
  } = {},
) {
  const target = options.crossServer ? serverB : fixture.serverKey
  const old = [
    userMessage(),
    assistantMessage([textPart("prt_copy_older", "Older response")], { id: "msg_copy_old", created: 1700000001000 }),
  ]
  const latest = [
    assistantMessage([textPart("prt_copy_latest", full)], { id: "msg_copy_latest", created: 1700000003000 }),
  ]
  const requests: { method: string; origin: string; path: string; body: unknown }[] = []
  const config = { copyFullResponse: false, editorMode: "vim", compaction: { auto: false } }
  const gate = Promise.withResolvers<void>()
  const state = { backgrounded: false, preferenceWrites: 0, historyPages: [] as (string | undefined)[] }
  const item = {
    sessionID,
    title: "Current same-session agent",
    directory: session().directory,
    sourceDirectory: session().directory,
    status: "working",
    pinned: false,
    connected: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  await page.setViewportSize({ width: 1600, height: 1000 })
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: { ...fixture.project, icon: { color: "purple" } },
    provider: fixture.provider,
    pageMessages: (_id, _limit, before) => {
      state.historyPages.push(before)
      return before ? { items: old } : { items: latest, cursor: "copy-older-page" }
    },
    // Initial history may start with an assistant. The real API also provides
    // its parent user message independently of loading the older history page.
    message: (_id, messageID) => [...old, ...latest].find((message) => message.info.id === messageID),
  })
  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (
      ![fixture.serverKey, serverB].includes(url.origin) ||
      ["document", "script", "stylesheet", "font", "image", "manifest"].includes(request.resourceType())
    )
      return route.fallback()
    const json = (body: unknown) =>
      route.fulfill({
        json: body,
        headers: { "access-control-allow-origin": "*", "access-control-expose-headers": "x-next-cursor" },
      })
    if (request.method() === "OPTIONS")
      return route.fulfill({
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "*",
          "access-control-allow-headers": "*",
        },
      })
    requests.push({
      method: request.method(),
      origin: url.origin,
      path: url.pathname,
      body: request.postData() ? request.postDataJSON() : undefined,
    })
    if (url.pathname === "/global/config") {
      if (request.method() !== "GET") {
        state.preferenceWrites++
        if (options.delayPreference) await gate.promise
        if (options.failPreference) return route.fulfill({ status: 500, json: { message: "Preference is read-only" } })
        Object.assign(config, request.postDataJSON())
      }
      return json(config)
    }
    if (url.pathname.startsWith("/api/agent-view")) {
      if (url.pathname.endsWith("/background")) {
        if (options.delayBackground) await gate.promise
        if (options.failBackground)
          return route.fulfill({
            status: 503,
            json: { message: "This session is running in a shared host that cannot detach" },
          })
        state.backgrounded = true
        return json({ data: item })
      }
      if (url.pathname === "/api/agent-view")
        return json({
          data: state.backgrounded
            ? [{ ...item, title: url.origin === target ? item.title : "Wrong server agent" }]
            : [],
        })
      if (url.pathname.endsWith("/peek")) return json({ data: { info: item, text: "Still the original session" } })
      return json({ data: item })
    }
    if (url.origin !== serverB) return route.fallback()
    if (url.pathname === "/global/event" || url.pathname === "/event")
      return route.fulfill({ contentType: "text/event-stream", body: "retry: 30000\n\n" })
    if (url.pathname === "/global/health") return json({ healthy: true, version: "test-target-B" })
    if (url.pathname === "/provider") return json(fixture.provider)
    if (url.pathname === "/path")
      return json({
        directory: session().directory,
        worktree: session().directory,
        config: session().directory,
        state: session().directory,
        home: "C:/Stodex",
      })
    if (url.pathname === "/project") return json([{ ...fixture.project, icon: { color: "purple" } }])
    if (url.pathname === "/project/current") return json({ ...fixture.project, icon: { color: "purple" } })
    if (url.pathname === "/session") return json([session()])
    if (url.pathname === `/session/${sessionID}`) return json(session())
    if (url.pathname === `/session/${sessionID}/message`) return json([...old, ...latest])
    if (url.pathname === `/api/session/${sessionID}/message`) return json({ data: [], cursor: {} })
    if (url.pathname === "/agent") return json([{ name: "build", mode: "primary" }])
    if (["/config", "/provider/auth", "/mcp", "/session/status"].includes(url.pathname)) return json({})
    if (url.pathname.endsWith("/runtime/open")) return json({ data: true })
    if (["/api/permission/request", "/api/question/request"].includes(url.pathname)) return json({ data: [] })
    return json([])
  })
  await page.addInitScript(
    ({ target, sessionID, directory, draft, serverB }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [serverB] }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify(
          draft
            ? [{ type: "draft", draftID: "copy-background-draft", server: target, directory }]
            : [{ type: "session", server: target, sessionId: sessionID }],
        ),
      )
    },
    { target, sessionID, directory: session().directory, draft: options.draft, serverB },
  )
  await page.goto(
    options.draft
      ? "/new-session?draftId=copy-background-draft"
      : `/server/${base64Encode(target)}/session/${sessionID}`,
  )
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  const mutations = () =>
    requests.filter(
      (request) =>
        !["GET", "OPTIONS"].includes(request.method) &&
        !request.path.endsWith("/runtime/open") &&
        !request.path.endsWith("/runtime/close"),
    )
  return { requests, mutations, config, gate, state, target }
}

async function submit(page: Page, text: string, send = false) {
  const input = page.locator('[data-component="prompt-input"]')
  await input.fill(text)
  if (send) await page.locator('[data-action="prompt-submit"]').click()
  if (!send) await input.press("Enter")
}

for (const send of [false, true]) {
  test(`/copy N through ${send ? "Send" : "Enter"} selects older loaded history without a model admission`, async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const data = await setup(page)
    const original = page.url()
    await submit(page, "/copy 2", send)
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("Older response")
    await expect(page).toHaveURL(original)
    expect(data.requests.some((request) => request.path.endsWith("/message") && request.method === "GET")).toBe(true)
    expect(data.state.historyPages).toContain("copy-older-page")
    expect(data.mutations()).toEqual([])
    await submit(page, "/copy 3", send)
    await expect(page.getByText("Only 2 assistant messages available to copy", { exact: true })).toBeVisible()
    await expect(page.locator('[data-component="prompt-input"]')).toHaveText("/copy 3")
    expect(data.mutations()).toEqual([])
  })
}

test("copy picker selects a code block, downloads a browser file, and persists Always full without replacing settings", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const data = await setup(page, { crossServer: true })
  await submit(page, "/copy")
  const panel = page.locator('[data-component="web-copy"]')
  await expect(panel).toBeVisible()
  await panel.getByRole("radio", { name: /const answer/ }).check()
  await panel.getByRole("button", { name: "Copy", exact: true }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(code)
  await submit(page, "/copy")
  const downloaded = page.waitForEvent("download")
  await panel.getByRole("button", { name: "Write to file", exact: true }).click()
  const download = await downloaded
  expect(download.suggestedFilename()).toBe("response.md")
  expect(await readFile((await download.path())!, "utf8")).toBe(full)
  await submit(page, "/copy")
  await panel.getByRole("radio", { name: /Always copy full response/ }).check()
  await panel.getByRole("button", { name: "Copy", exact: true }).click()
  await expect(panel).not.toBeVisible()
  expect(data.config).toEqual({ copyFullResponse: true, editorMode: "vim", compaction: { auto: false } })
  expect(data.mutations()).toEqual([
    { method: "PATCH", origin: data.target, path: "/global/config", body: { copyFullResponse: true } },
  ])
  await page.reload()
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  await submit(page, "/copy")
  await expect
    .poll(async () => (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n"))
    .toBe(full)
  await expect(panel).not.toBeVisible()
  await submit(page, "/config")
  const preference = page.getByRole("button", { name: "Always copy full response", exact: true })
  await expect(preference).toHaveAttribute("aria-pressed", "true")
  await preference.click()
  await expect(preference).toHaveAttribute("aria-pressed", "false")
  expect(data.config).toEqual({ copyFullResponse: false, editorMode: "vim", compaction: { auto: false } })
  expect(data.mutations().filter((request) => request.path === "/global/config")).toEqual([
    { method: "PATCH", origin: data.target, path: "/global/config", body: { copyFullResponse: true } },
    { method: "PATCH", origin: data.target, path: "/global/config", body: { copyFullResponse: false } },
  ])
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).not.toBeVisible()
  await submit(page, "/copy")
  await expect(panel).toBeVisible()
})

test("a failed copy preference stays in the picker and never reports a saved preference", async ({ page }) => {
  const data = await setup(page, { failPreference: true })
  await submit(page, "/copy")
  const panel = page.locator('[data-component="web-copy"]')
  await panel.getByRole("radio", { name: /Always copy full response/ }).check()
  await panel.getByRole("button", { name: "Copy", exact: true }).click()
  await expect(panel.getByRole("alert")).toContainText("Preference is read-only")
  expect(data.config.copyFullResponse).toBe(false)
  await panel.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(panel).not.toBeVisible()
})

test("a failed Settings preference reset keeps the confirmed value and unrelated configuration", async ({ page }) => {
  const data = await setup(page, { failPreference: true, crossServer: true })
  data.config.copyFullResponse = true
  await submit(page, "/config")
  const row = page.locator('[data-web-setting="copyFullResponse"]')
  const toggle = row.getByRole("button", { name: "Always copy full response", exact: true })
  await expect(toggle).toHaveAttribute("aria-pressed", "true")
  await toggle.click()
  await expect(row.getByRole("status")).toHaveText("Save failed")
  await expect(toggle).toHaveAttribute("aria-pressed", "true")
  expect(data.config).toEqual({ copyFullResponse: true, editorMode: "vim", compaction: { auto: false } })
  expect(data.mutations()).toEqual([
    { method: "PATCH", origin: data.target, path: "/global/config", body: { copyFullResponse: false } },
  ])
})

test("late preference completion does not close a replacement dialog or perform a late clipboard write", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const data = await setup(page, { delayPreference: true })
  await page.evaluate(() => navigator.clipboard.writeText("unchanged clipboard"))
  try {
    await submit(page, "/copy")
    const panel = page.locator('[data-component="web-copy"]')
    await panel.getByRole("radio", { name: /Always copy full response/ }).check()
    await panel.getByRole("button", { name: "Copy", exact: true }).click()
    await expect.poll(() => data.state.preferenceWrites).toBe(1)
    await panel.getByRole("button", { name: "Cancel", exact: true }).click()
    await submit(page, "/skills")
    await expect(page.getByRole("dialog")).toContainText("Skills")
    data.gate.resolve()
    await expect.poll(() => data.config.copyFullResponse).toBe(true)
    await expect(page.getByRole("dialog")).toContainText("Skills")
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("unchanged clipboard")
  } finally {
    data.gate.resolve()
  }
})

for (const failPreference of [false, true]) {
  test(`closing Copy immediately blocks a ${failPreference ? "failed" : "successful"} preference response during the exit animation`, async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const data = await setup(page, { delayPreference: true, failPreference })
    await page.evaluate(() => navigator.clipboard.writeText("keep clipboard after closing"))
    try {
      await submit(page, "/copy")
      const panel = page.locator('[data-component="web-copy"]')
      await panel.getByRole("radio", { name: /Always copy full response/ }).check()
      await panel.getByRole("button", { name: "Copy", exact: true }).click()
      await expect.poll(() => data.state.preferenceWrites).toBe(1)
      // Keep the real DialogProvider's 100 ms cleanup pending while allowing
      // the in-flight HTTP response to finish: isOpen, not disposal, must guard it.
      await page.clock.install()
      await page.clock.pauseAt(new Date(Date.now() + 1_000))
      const response = page.waitForResponse(
        (response) => response.request().method() === "PATCH" && new URL(response.url()).pathname === "/global/config",
      )
      await panel.getByRole("button", { name: "Cancel", exact: true }).click()
      data.gate.resolve()
      await (await response).finished()
      await page.waitForTimeout(150)
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("keep clipboard after closing")
      await expect(page.getByText(/Copied to clipboard \(/)).toHaveCount(0)
      expect(data.config.copyFullResponse).toBe(!failPreference)
      await page.clock.runFor(101)
      await expect(panel).not.toBeVisible()
      await submit(page, "/skills")
      await expect(page.getByRole("dialog")).toContainText("Skills")
    } finally {
      data.gate.resolve()
    }
  })
}

for (const slash of ["bg", "background"]) {
  test(`/${slash} keeps the same session and opens Agent View using the route server`, async ({ page }) => {
    const data = await setup(page, { crossServer: true })
    const original = page.url()
    await submit(page, `/${slash}`)
    await expect(page.locator(`[data-agent-job-id="${sessionID}"]`)).toContainText("Current same-session agent")
    await expect(page.locator(".web-navigation")).not.toContainText("Wrong server agent")
    await expect(page).toHaveURL(original)
    expect(data.mutations()).toEqual([
      { method: "POST", origin: data.target, path: `/api/agent-view/${sessionID}/background`, body: undefined },
    ])
    expect(
      data.requests
        .filter((request) => request.path === "/api/agent-view")
        .every((request) => request.origin === data.target),
    ).toBe(true)
  })
}

test("shared-host background error is shown without creating or forking a session", async ({ page }) => {
  const data = await setup(page, { failBackground: true })
  const original = page.url()
  await submit(page, "/bg")
  await expect(
    page.getByText("This session is running in a shared host that cannot detach", { exact: true }),
  ).toBeVisible()
  await expect(page).toHaveURL(original)
  await expect(page.locator('[data-component="prompt-input"]')).toHaveText("/bg")
  expect(data.mutations()).toHaveLength(1)
  expect(data.mutations()[0]?.path).toBe(`/api/agent-view/${sessionID}/background`)
})

test("draft copy/bg stays local and creates no empty session", async ({ page }) => {
  const data = await setup(page, { draft: true })
  const original = page.url()
  await submit(page, "/copy")
  await expect(page.getByText("No assistant message to copy", { exact: true })).toBeVisible()
  await submit(page, "/bg")
  await expect(page.locator(".web-rail").getByRole("button", { name: "Agents", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  )
  await expect(page).toHaveURL(original)
  expect(data.mutations()).toEqual([])
})

test("a background response after leaving its session does not open Agent View on Home", async ({ page }) => {
  const data = await setup(page, { delayBackground: true })
  try {
    await submit(page, "/bg")
    await expect.poll(() => data.requests.some((request) => request.path.endsWith("/background"))).toBe(true)
    await page.locator(".web-brand").click()
    await expect(page).toHaveURL(/\/$/)
    data.gate.resolve()
    await expect.poll(() => data.state.backgrounded).toBe(true)
    await expect(page.locator(".web-rail").getByRole("button", { name: "Agents", exact: true })).toHaveAttribute(
      "aria-pressed",
      "false",
    )
    expect(data.mutations()).toHaveLength(1)
  } finally {
    data.gate.resolve()
  }
})

test("copy falls back inside the real dialog focus trap when native clipboard rejects", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const data = await setup(page, { crossServer: true })
  await page.evaluate(() => navigator.clipboard.writeText("unchanged before fallback"))
  await submit(page, "/copy")
  const panel = page.locator('[data-component="web-copy"]')
  await expect(panel).toBeVisible()
  // Only the native failure is injected. The actual browser focus trap,
  // textarea selection, execCommand and OS clipboard remain in use.
  await page.evaluate(() =>
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: () => Promise.reject(new DOMException("Native clipboard denied", "NotAllowedError")),
    }),
  )
  await panel.getByRole("radio", { name: /const answer/ }).check()
  await panel.getByRole("button", { name: "Copy", exact: true }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(code)
  await expect(panel).not.toBeVisible()
  await expect(page.locator("textarea[readonly]")).toHaveCount(0)
  await expect(page.locator('[data-component="prompt-input"]')).toBeFocused()
  expect(data.mutations()).toEqual([])
})

test("a native clipboard rejection after closing Copy cannot run a late fallback", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const data = await setup(page, { crossServer: true })
  await page.evaluate(() => navigator.clipboard.writeText("retain clipboard after cancellation"))
  await submit(page, "/copy")
  const panel = page.locator('[data-component="web-copy"]')
  await expect(panel).toBeVisible()
  const native = await page.evaluateHandle(() => {
    const gate = Promise.withResolvers<void>()
    const state = {
      called: false,
      reject: () => gate.reject(new DOMException("Native clipboard denied", "NotAllowedError")),
    }
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: () => {
        state.called = true
        return gate.promise
      },
    })
    return state
  })
  try {
    await panel.getByRole("radio", { name: /const answer/ }).check()
    await panel.getByRole("button", { name: "Copy", exact: true }).click()
    await expect.poll(() => native.evaluate((state) => state.called)).toBe(true)
    await panel.getByRole("button", { name: "Cancel", exact: true }).click()
    await native.evaluate((state) => state.reject())
    await expect(panel).not.toBeVisible()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("retain clipboard after cancellation")
    await expect(page.getByText(/Copied to clipboard \(/)).toHaveCount(0)
    await expect(page.locator("textarea[readonly]")).toHaveCount(0)
    await submit(page, "/skills")
    await expect(page.getByRole("dialog")).toContainText("Skills")
    expect(data.mutations()).toEqual([])
  } finally {
    await native.evaluate((state) => state.reject())
    await native.dispose()
  }
})
