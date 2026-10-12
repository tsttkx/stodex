import { expandHistorySession } from "../utils/history-navigation"
import { expect, test, type Locator, type Page, type Request } from "@playwright/test"
import type { WebMemory } from "@stodex-ai/schema/web-memory"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { session, sessionID } from "../performance/timeline-stability/fixture"

const userPath = "C:/Users/Memory/STODEX.md"
const projectPath = "C:/Stodex/TimelineStability/STODEX.md"
const memoryRoot = "C:/Users/Memory/projects/fixture/memory"
const nestedPath = `${memoryRoot}/nested/notes.md`
const secondID = "ses_memory_other"
const secondServer = fixture.serverKey.replace("127.0.0.1", "localhost")
const href = (id: string, server = fixture.serverKey) => `/server/${base64Encode(server)}/session/${id}`

function requestDirectory(request: Request) {
  // SDK GET/HEAD requests move this header into the query; writes retain the header.
  return (
    new URL(request.url()).searchParams.get("directory") ??
    decodeURIComponent(request.headers()["x-stodex-directory"] ?? "")
  )
}

async function setup(page: Page, locked = false) {
  const headers = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "*",
    "access-control-allow-methods": "GET,PUT,PATCH,POST,OPTIONS",
  }
  const sessions = [session(), session({ id: secondID, directory: "D:/MemoryOther", title: "Other memory project" })]
  const content = new Map<string, WebMemory.Content>()
  const state = {
    content,
    reads: [] as { path: string; scope: string }[],
    saves: [] as { body: WebMemory.Save; scope: string }[],
    requests: [] as { method: string; path: string; body: unknown; scope: string }[],
    writes: [] as string[],
    fail: "" as "" | "read" | "browse" | "toggle",
    autoMemory: true,
    autoDream: false,
    effectiveMemory: true,
    holdRead: undefined as Promise<void> | undefined,
    holdGlobal: undefined as Promise<void> | undefined,
    holdEffective: undefined as Promise<void> | undefined,
    settingStarted: Promise.withResolvers<void>(),
    readStarted: Promise.withResolvers<void>(),
  }
  await mockStodexServer(page, {
    directory: sessions[0]!.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions,
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.pathname.startsWith("/web/memory") || url.pathname === "/config" || url.pathname === "/global/config",
    async (route) => {
      const request = route.request()
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers })
      const url = new URL(request.url())
      const directory = requestDirectory(request)
      const scope = `${url.origin}|${directory}`
      const path = url.searchParams.get("path") ?? ""
      state.requests.push({
        method: request.method(),
        path: url.pathname,
        body: request.postData() ? request.postDataJSON() : undefined,
        scope,
      })
      if (url.pathname === "/global/config") {
        if (request.method() !== "GET") {
          if (state.fail === "toggle")
            return route.fulfill({ headers, status: 503, json: { message: "Memory setting unavailable" } })
          const body: { autoMemoryEnabled?: boolean; autoDreamEnabled?: boolean } = request.postDataJSON()
          if (body.autoMemoryEnabled !== undefined) state.autoMemory = body.autoMemoryEnabled
          if (body.autoDreamEnabled !== undefined) state.autoDream = body.autoDreamEnabled
          if (state.holdGlobal) {
            state.settingStarted.resolve()
            await state.holdGlobal
          }
        }
        return route.fulfill({
          headers,
          json: { autoMemoryEnabled: state.autoMemory, autoDreamEnabled: state.autoDream },
        })
      }
      if (url.pathname === "/config") {
        if (request.method() === "GET" && state.holdEffective) {
          state.settingStarted.resolve()
          await state.holdEffective
        }
        if (request.method() !== "GET") {
          const body: { autoMemoryEnabled?: boolean } = request.postDataJSON()
          if (body.autoMemoryEnabled !== undefined) state.effectiveMemory = body.autoMemoryEnabled
        }
        return route.fulfill({ headers, json: { autoMemoryEnabled: state.effectiveMemory } })
      }
      if (url.pathname === "/web/memory")
        return route.fulfill({
          headers,
          json: {
            files: [
              { path: userPath, type: "User", exists: true },
              { path: projectPath, type: "Project", exists: content.get(`${scope}|${projectPath}`)?.exists ?? false },
            ],
            folders: [{ path: memoryRoot, label: "Project memories", scope: "auto" }],
            autoMemoryEnabled: state.autoMemory,
            autoMemoryLocked: locked,
            autoDreamEnabled: state.autoDream,
            lastDreamAt: 0,
            dreamRunning: false,
          } satisfies WebMemory.Panel,
        })
      if (url.pathname === "/web/memory/folder" && state.fail === "browse")
        return route.fulfill({ headers, status: 503, json: { message: "Memory folder unavailable" } })
      if (url.pathname === "/web/memory/folder")
        return route.fulfill({
          headers,
          json: {
            path,
            entries:
              path === memoryRoot
                ? [{ path: `${memoryRoot}/nested`, name: "nested", type: "directory" }]
                : [{ path: nestedPath, name: "notes.md", type: "file" }],
          } satisfies WebMemory.Listing,
        })
      const initial = (path: string): WebMemory.Content => ({
        path,
        exists: path !== projectPath,
        content:
          path === projectPath
            ? ""
            : `${directory === sessions[0]!.directory ? "First" : "Other"} ${url.origin === fixture.serverKey ? "host" : "second host"} memory\n`,
      })
      if (request.method() === "GET") {
        state.reads.push({ path, scope })
        state.readStarted.resolve()
        if (state.fail === "read")
          return route.fulfill({ headers, status: 503, json: { message: "Memory file unavailable" } })
        const snapshot = structuredClone(content.get(`${scope}|${path}`) ?? initial(path))
        if (state.holdRead) await state.holdRead
        return route.fulfill({ headers, json: snapshot })
      }
      const body: WebMemory.Save = request.postDataJSON()
      state.saves.push({ body, scope })
      const previous = content.get(`${scope}|${body.path}`) ?? initial(body.path)
      if (previous.exists !== body.expectedExists || previous.content !== body.expectedContent)
        return route.fulfill({
          headers,
          status: 409,
          json: { _tag: "ConflictError", message: "Memory changed on disk" },
        })
      const saved: WebMemory.Content = { path: body.path, exists: true, content: body.content }
      content.set(`${scope}|${body.path}`, saved)
      return route.fulfill({ headers, json: saved })
    },
  )
  await page.addInitScript(
    ({ server, other, id, second }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [other] }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([
          { type: "session", server, sessionId: id },
          { type: "session", server, sessionId: second },
          { type: "session", server: other, sessionId: id },
        ]),
      )
    },
    { server: fixture.serverKey, other: secondServer, id: sessionID, second: secondID },
  )
  await page.goto(href(sessionID))
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  return state
}

async function selectServerSession(page: Page, server: string) {
  // The sidebar now lists one server's history, not tabs from every server.
  // Use the real Home server picker while retaining the in-app memory drafts.
  await page.locator(".web-brand").click()
  await page
    .getByRole("button")
    .filter({ has: page.locator('[data-action="home-server-collapse"]') })
    .filter({ hasText: new URL(server).host })
    .click()
  await page.locator('[data-component="home-session-row"]').filter({ hasText: session().title }).click()
  await expect(page).toHaveURL(href(sessionID, server))
}

async function open(page: Page) {
  const input = page.locator('[data-component="prompt-input"]')
  await input.fill("/memory")
  await input.press("Enter")
  const dialog = page.locator('[data-component="web-memory"]')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole("checkbox", { name: "Auto memory", exact: true })).toBeVisible()
  return dialog
}

async function file(dialog: Locator, path: string) {
  await dialog
    .getByRole("button")
    .filter({ has: dialog.page().getByText(path, { exact: true }) })
    .click()
  const editor = dialog.locator('[data-component="web-file-editor"]')
  await expect(editor.locator(".monaco-editor")).toBeVisible()
  return editor
}

async function edit(page: Page, editor: Locator, text: string) {
  await editor.locator(".view-lines").click()
  await page.keyboard.press("Control+a")
  await page.keyboard.insertText(text)
  await expect(editor.locator('[data-slot="editor-save-state"]')).toContainText("Unsaved")
}

async function close(page: Page) {
  await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click()
  await expect(page.locator('[data-component="web-memory"]')).toHaveCount(0)
}

test("memory browses folders and saves existing and new STodex instructions through real Monaco input", async ({
  page,
}) => {
  const state = await setup(page)
  const dialog = await open(page)
  await dialog.getByRole("button", { name: /Project memories/ }).click()
  await dialog.getByRole("button", { name: "nested/", exact: true }).click()
  await dialog.getByRole("button", { name: "notes.md", exact: true }).click()
  await expect(dialog.locator(".view-lines")).toContainText("First host memory")
  await dialog.locator('[data-action="memory-back"]').click()
  await expect(dialog.getByRole("button", { name: "notes.md", exact: true })).toBeVisible()
  await dialog.locator('[data-action="memory-back"]').click()
  await expect(dialog.getByRole("button", { name: "nested/", exact: true })).toBeVisible()
  await dialog.locator('[data-action="memory-back"]').click()
  const existing = await file(dialog, userPath)
  await edit(page, existing, "Updated user instructions\n")
  await page.keyboard.press("Control+s")
  await expect(existing.locator('[data-slot="editor-save-state"]')).toHaveText("")
  expect(state.saves[0]?.body).toEqual({
    path: userPath,
    content: "Updated user instructions\n",
    expectedExists: true,
    expectedContent: "First host memory\n",
  })
  page.on("request", (request) => {
    if (["POST", "PATCH", "PUT", "DELETE"].includes(request.method()))
      state.writes.push(new URL(request.url()).pathname)
  })
  await dialog.locator('[data-action="memory-back"]').click()
  const created = await file(dialog, projectPath)
  expect(state.saves[1]?.body).toEqual({ path: projectPath, content: "", expectedExists: false, expectedContent: "" })
  await edit(page, created, "New project instructions\n")
  await created.getByRole("button", { name: "Save", exact: true }).click()
  await expect(created.locator('[data-slot="editor-save-state"]')).toHaveText("")
  expect(state.saves[2]?.body).toEqual({
    path: projectPath,
    content: "New project instructions\n",
    expectedExists: true,
    expectedContent: "",
  })
  await dialog.locator('[data-action="memory-back"]').click()
  await expect(
    dialog.getByRole("button").filter({ has: page.getByText(projectPath, { exact: true }) }),
  ).not.toContainText("Create file")
  expect(state.requests.filter((request) => request.method !== "GET").map((request) => request.path)).toEqual([
    "/web/memory/file",
    "/web/memory/file",
    "/web/memory/file",
  ])
})

test("memory disk conflicts retain the draft when the dialog closes and reopens", async ({ page }) => {
  const state = await setup(page)
  const dialog = await open(page)
  const editor = await file(dialog, userPath)
  await edit(page, editor, "Unsaved conflict draft\n")
  const scope = `${fixture.serverKey}|${session().directory}`
  state.content.set(`${scope}|${userPath}`, { path: userPath, exists: true, content: "External replacement\n" })
  await editor.getByRole("button", { name: "Save", exact: true }).click()
  await expect(editor.getByRole("alert")).toContainText("Memory changed on disk")
  await expect(editor.locator(".view-lines")).toContainText("Unsaved conflict draft")
  await close(page)
  const reopened = await file(await open(page), userPath)
  await expect(reopened.locator(".view-lines")).toContainText("Unsaved conflict draft")
  await reopened.getByRole("button", { name: "Save", exact: true }).click()
  await expect.poll(() => state.saves.length).toBe(2)
  expect(state.saves[1]?.body.expectedContent).toBe("First host memory\n")
  expect(state.content.get(`${scope}|${userPath}`)?.content).toBe("External replacement\n")
  page.once("dialog", (dialog) => void dialog.accept())
  await reopened.getByRole("button", { name: "Discard changes", exact: true }).click()
  await expect(reopened.locator(".view-lines")).toContainText("External replacement")
  await expect(reopened.getByRole("alert")).toHaveCount(0)
})

test("memory drafts are isolated by project directory and server while surviving same-project reopening", async ({
  page,
}) => {
  await setup(page)
  await edit(page, await file(await open(page), userPath), "First project private draft\n")
  await close(page)
  const historySessionLink = page.locator(
    `[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(secondID)}"]`,
  )
  await expandHistorySession(historySessionLink)
  await historySessionLink.click()
  const other = await file(await open(page), userPath)
  await expect(other.locator(".view-lines")).toContainText("Other host memory")
  await expect(other.locator(".view-lines")).not.toContainText("private draft")
  await close(page)
  await selectServerSession(page, secondServer)
  const host = await file(await open(page), userPath)
  await expect(host.locator(".view-lines")).toContainText("First second host memory")
  await expect(host.locator(".view-lines")).not.toContainText("private draft")
  await close(page)
  await selectServerSession(page, fixture.serverKey)
  await expect((await file(await open(page), userPath)).locator(".view-lines")).toContainText(
    "First project private draft",
  )
})

test("memory locked mode disables its toggle and listing or browsing never writes configuration", async ({ page }) => {
  const state = await setup(page, true)
  const dialog = await open(page)
  await expect(dialog.getByRole("checkbox", { name: "Auto memory", exact: true })).toBeDisabled()
  await expect(dialog).toContainText("STODEX_DISABLE_AUTO_MEMORY")
  await file(dialog, userPath)
  expect(state.requests.filter((request) => request.method !== "GET")).toEqual([])
  expect(state.writes.filter((path) => !path.endsWith("/runtime/open"))).toEqual([])
})

test("memory toggles write global config then read effective config before updating a project override", async ({
  page,
}) => {
  const state = await setup(page)
  const dialog = await open(page)
  const baseline = state.requests.length
  await dialog.getByRole("checkbox", { name: "Auto memory", exact: true }).click()
  await expect.poll(() => state.requests.slice(baseline).some((request) => request.path === "/web/memory")).toBe(true)
  const changes = state.requests
    .slice(baseline)
    .filter((request) => request.path === "/global/config" || request.path === "/config")
  expect(changes.map(({ method, path }) => `${method} ${path}`)).toEqual([
    "PATCH /global/config",
    "GET /config",
    "PATCH /config",
  ])
  expect(changes[0]?.body).toEqual({ autoMemoryEnabled: false })
  expect(changes[2]?.body).toEqual({ autoMemoryEnabled: false })
  expect(changes[2]?.scope).toBe(`${fixture.serverKey}|${session().directory}`)
  await expect(dialog.getByRole("checkbox", { name: "Auto memory", exact: true })).not.toBeChecked()
  const dreamBaseline = state.requests.length
  await dialog.getByRole("checkbox", { name: "Organize memories automatically", exact: true }).click()
  await expect
    .poll(() => state.requests.slice(dreamBaseline).some((request) => request.path === "/web/memory"))
    .toBe(true)
  expect(
    state.requests
      .slice(dreamBaseline)
      .filter((request) => request.path === "/global/config" || request.path === "/config")
      .map(({ method, path }) => `${method} ${path}`),
  ).toEqual(["PATCH /global/config", "GET /config"])
  expect(state.writes.filter((path) => /\/(prompt|model|agent|command|interrupt)$/.test(path))).toEqual([])
})

for (const kind of ["read", "browse"] as const)
  test(`memory retries the failed ${kind} operation rather than only reloading its home page`, async ({ page }) => {
    const state = await setup(page)
    const dialog = await open(page)
    state.fail = kind
    if (kind === "read")
      await dialog
        .getByRole("button")
        .filter({ has: page.getByText(userPath, { exact: true }) })
        .click()
    if (kind === "browse") await dialog.getByRole("button", { name: /Project memories/ }).click()
    await expect(dialog.getByRole("alert")).toContainText(
      kind === "read" ? "Memory file unavailable" : "Memory folder unavailable",
    )
    state.fail = ""
    await dialog.getByRole("button", { name: "Retry", exact: true }).click()
    if (kind === "read") await expect(dialog.locator(".view-lines")).toContainText("First host memory")
    if (kind === "browse") await expect(dialog.getByRole("button", { name: "nested/", exact: true })).toBeVisible()
    await expect(dialog.getByRole("alert")).toHaveCount(0)
    expect(state.writes.filter((path) => !path.endsWith("/runtime/open"))).toEqual([])
  })

test("a failed memory toggle keeps the confirmed checkbox value and reports the error", async ({ page }) => {
  const state = await setup(page)
  const dialog = await open(page)
  state.fail = "toggle"
  const checkbox = dialog.getByRole("checkbox", { name: "Auto memory", exact: true })
  await expect(checkbox).toBeChecked()
  await checkbox.click()
  await expect(dialog.getByRole("alert")).toContainText("Memory setting unavailable")
  await expect(checkbox).toBeChecked()
  expect(state.requests.filter((request) => request.path === "/config" && request.method !== "GET")).toEqual([])
})

test("closing a pending memory file read cannot replace the editor opened in another project", async ({ page }) => {
  const state = await setup(page)
  const gate = Promise.withResolvers<void>()
  const dialog = await open(page)
  state.holdRead = gate.promise
  try {
    await dialog
      .getByRole("button")
      .filter({ has: page.getByText(userPath, { exact: true }) })
      .click()
    await state.readStarted.promise
    await close(page)
    state.holdRead = undefined
    const historySessionLink = page.locator(
      `[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(secondID)}"]`,
    )
    await expandHistorySession(historySessionLink)
    await historySessionLink.click()
    const editor = await file(await open(page), userPath)
    await expect(editor.locator(".view-lines")).toContainText("Other host memory")
    gate.resolve()
    await expect(editor.locator(".view-lines")).not.toContainText("First host memory")
    expect(state.saves).toEqual([])
    expect(state.writes.filter((path) => !path.endsWith("/runtime/open"))).toEqual([])
  } finally {
    gate.resolve()
  }
})

for (const boundary of ["global", "effective"] as const)
  test(`memory stops subsequent project writes when its owner changes during the ${boundary} response`, async ({
    page,
  }) => {
    const state = await setup(page)
    const dialog = await open(page)
    const gate = Promise.withResolvers<void>()
    if (boundary === "global") state.holdGlobal = gate.promise
    if (boundary === "effective") state.holdEffective = gate.promise
    const baseline = state.requests.length
    try {
      await dialog.getByRole("checkbox", { name: "Auto memory", exact: true }).click()
      await state.settingStarted.promise
      await close(page)
      state.holdGlobal = undefined
      state.holdEffective = undefined
      const historySessionLink = page.locator(
        `[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(secondID)}"]`,
      )
      await expandHistorySession(historySessionLink)
      await historySessionLink.click()
      await expect(page).toHaveURL(href(secondID))
      const responded = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === (boundary === "global" ? "/global/config" : "/config") &&
          requestDirectory(response.request()) === session().directory,
      )
      gate.resolve()
      await responded
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      )
      const owned = state.requests
        .slice(baseline)
        .filter((request) => request.scope === `${fixture.serverKey}|${session().directory}`)
      expect(owned.filter((request) => request.path === "/config" && request.method !== "GET")).toEqual([])
      if (boundary === "global") expect(owned.filter((request) => request.path === "/config")).toEqual([])
      if (boundary === "effective")
        expect(owned.filter((request) => request.path === "/config" && request.method === "GET")).toHaveLength(1)
      expect(
        state.requests
          .slice(baseline)
          .filter((request) => request.method !== "GET")
          .map((request) => request.path),
      ).toEqual(["/global/config"])
    } finally {
      gate.resolve()
    }
  })
