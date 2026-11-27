import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { installSseTransport } from "../utils/sse-transport"

const serverA = process.env.PLAYWRIGHT_CANONICAL_SERVER ?? fixture.serverKey
const serverB = `http://127.0.0.1:${Number(new URL(serverA).port) + 1}`
const sessionID = "ses_same_id_two_servers"
const directoryB = "C:/settings-target-B"

async function setup(page: Page, draft = false, delayed = false) {
  await page.setViewportSize({ width: 1600, height: 1000 })
  await installSseTransport(page, { server: serverA })
  await installSseTransport(page, { server: serverB })
  const writes: { origin: string; path: string; body: unknown; directory: string | null }[] = []
  const gate = Promise.withResolvers<void>()
  const failures = { auth: false, config: false }
  const statuses: Record<string, { status: "disabled" | "connected" }> = {
    [serverA]: { status: "disabled" },
    [serverB]: { status: "disabled" },
  }
  const sessions = Object.fromEntries(
    [serverA, serverB].map((origin) => [
      origin,
      {
        ...fixture.sessions[0],
        id: sessionID,
        directory: origin === serverB ? directoryB : "C:/settings-default-A",
        title: origin === serverB ? "Settings B" : "Settings A",
        metadata: { permissionMode: "default" },
      },
    ]),
  )
  const configs = {
    [serverA]: { compaction: { auto: delayed }, snapshot: false, autoMemoryEnabled: false },
    [serverB]: { compaction: { auto: true }, snapshot: true, autoMemoryEnabled: true },
  }
  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (
      ![serverA, serverB].includes(url.origin) ||
      ["document", "script", "stylesheet", "font", "image", "manifest"].includes(request.resourceType())
    )
      return route.fallback()
    const tag = url.origin === serverB ? "B" : "A"
    const directory = tag === "B" ? directoryB : "C:/settings-default-A"
    const current = sessions[url.origin]
    const project = { ...fixture.project, worktree: directory, icon: { color: "purple" } }
    const json = (data: unknown) => route.fulfill({ json: data, headers: { "access-control-allow-origin": "*" } })
    const header = request.headers()["x-stodex-directory"]
    const scope =
      url.searchParams.get("directory") ??
      url.searchParams.get("location[directory]") ??
      (header ? decodeURIComponent(header) : null)
    if (scope && scope !== directory) return route.fulfill({ status: 400, json: { message: `Wrong ${tag} directory` } })
    // Opening a visible session adopts its existing runtime; it is not a Settings write.
    if (/^\/web\/session\/[^/]+\/connect$/.test(url.pathname)) return json({ connection: null })
    if (url.pathname === `/api/session/${sessionID}/runtime/open`) {
      expect(request.method()).toBe("POST")
      expect(url.origin).toBe(serverB)
      expect(scope).toBe(directoryB)
      return json({})
    }
    if (!["GET", "OPTIONS"].includes(request.method()))
      writes.push({ origin: url.origin, path: url.pathname, body: request.postDataJSON(), directory: scope })
    if (request.method() === "OPTIONS")
      return route.fulfill({
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,POST,PATCH,PUT,DELETE",
          "access-control-allow-headers": "*",
        },
      })
    if (url.pathname === "/global/health") return json({ healthy: true, version: `0.0.0-server-${tag}` })
    if (url.pathname === "/global/config") {
      if (delayed && url.origin === serverB && request.method() !== "GET") await gate.promise
      if (request.method() !== "GET" && failures.config)
        return route.fulfill({ status: 503, json: { message: "Provider save failed" }, headers: { "access-control-allow-origin": "*" } })
      if (request.method() !== "GET") Object.assign(configs[url.origin], request.postDataJSON())
      return json(configs[url.origin])
    }
    if (url.pathname === "/provider")
      return json({
        all: [
          {
            id: `audit-${tag}`,
            name: `Provider ${tag}`,
            source: "config",
            env: [],
            options: {},
            models: {
              [`model-${tag}`]: {
                ...Object.values(fixture.provider.all[0].models)[0],
                id: `model-${tag}`,
                name: `Only target ${tag}`,
                status: "active",
              },
            },
          },
        ],
        connected: [`audit-${tag}`],
        default: { [`audit-${tag}`]: `model-${tag}` },
      })
    if (url.pathname === "/path")
      return json({ home: directory, config: `${directory}/config`, state: directory, directory, worktree: directory })
    if (url.pathname === "/project") return json([project])
    if (url.pathname === "/project/current") return json(project)
    if (url.pathname === "/session") return json([current])
    if (url.pathname === "/experimental/session") return json([current])
    if (url.pathname === `/api/session/${sessionID}/message`) return json({ data: [], cursor: {} })
    if (url.pathname === `/session/${sessionID}`) {
      if (request.method() !== "GET") Object.assign(current, request.postDataJSON())
      return json(current)
    }
    if (url.pathname === "/agent") return json([{ name: "build", mode: "primary" }])
    if (url.pathname === "/api/skill")
      return json({
        data: [
          { name: `skill-${tag}`, mode: "on", content: "", location: `${directory}/.stodex/skills/test/SKILL.md` },
        ],
      })
    if (url.pathname === "/mcp") return json({ [`mcp-${tag}`]: statuses[url.origin] })
    if (url.pathname === "/mcp/project") return json({ pending: [], errors: [] })
    if (/^\/mcp\/[^/]+\/enabled$/.test(url.pathname)) {
      if (delayed && url.origin === serverB) await gate.promise
      statuses[url.origin].status = request.postDataJSON().enabled ? "connected" : "disabled"
      return json(true)
    }
    if (url.pathname.startsWith("/auth/")) {
      if (delayed && url.origin === serverB) await gate.promise
      if (failures.auth)
        return route.fulfill({
          status: 503,
          json: { message: "Old B provider save failed" },
          headers: { "access-control-allow-origin": "*" },
        })
      return json(true)
    }
    if (url.pathname === "/vcs") return json({ branch: "main", default_branch: "main" })
    if (
      [
        "/skill",
        "/command",
        "/permission",
        "/question",
        "/lsp",
        "/formatter",
        "/pty/shells",
        "/find/file",
        "/vcs/diff",
      ].includes(url.pathname) ||
      /^\/session\/[^/]+\/(message|children|todo|diff)$/.test(url.pathname)
    )
      return json([])
    return json({})
  })
  await page.addInitScript(
    ({ serverA, serverB, sessionID, directoryB, draft }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [serverA, serverB] }))
      localStorage.setItem("stodex.settings.dat:defaultServerUrl", serverA)
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify(
          draft
            ? [{ type: "draft", server: serverB, draftID: "settings-target-draft", directory: directoryB }]
            : [{ type: "session", server: serverB, sessionId: sessionID }],
        ),
      )
    },
    { serverA, serverB, sessionID, directoryB, draft },
  )
  await page.goto(
    draft ? "/new-session?draftId=settings-target-draft" : `/server/${base64Encode(serverB)}/session/${sessionID}`,
  )
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  return { writes, configs, sessions, statuses, gate, failures }
}

// Exercise a same-document route change while pending requests retain their original owner.
async function visitRoute(page: Page, path: string) {
  await page.evaluate((path) => {
    history.pushState(null, "", path)
    window.dispatchEvent(new PopStateEvent("popstate"))
  }, path)
}

async function open(page: Page, entry: "rail" | "keyboard" | "config" | "settings" | "palette") {
  if (entry === "rail") await page.locator(".web-rail").getByRole("button", { name: "Settings", exact: true }).click()
  if (entry === "keyboard") await page.keyboard.press("Control+,")
  if (entry === "palette") {
    await page.keyboard.press("Control+Shift+p")
    await page.getByPlaceholder("Search files, commands, and sessions").fill("Open settings")
    await page
      .getByRole("option", { name: /Open settings/ })
      .first()
      .click()
  }
  if (entry === "config" || entry === "settings") {
    const editor = page.locator('[data-component="prompt-input"]')
    await editor.fill(`/${entry}`)
    await editor.press("Enter")
  }
  await expect(page.locator(".settings-v2-nav-footer")).toContainText("v0.0.0-server-B")
}

for (const entry of ["rail", "keyboard", "config", "settings", "palette"] as const) {
  test(`Settings from ${entry} uses the route server for models and configuration writes`, async ({ page }) => {
    const { writes } = await setup(page)
    await open(page, entry)
    await page.getByRole("tab", { name: "Model settings", exact: true }).click()
    await expect(page.locator(".settings-v2-dialog, .settings-v2-page")).toContainText("model-B")
    await expect(page.locator(".settings-v2-dialog, .settings-v2-page")).not.toContainText("model-A")
    await page.getByRole("tab", { name: "General", exact: true }).click()
    const compact = page.getByRole("switch", { name: "Auto Compact Context", exact: true })
    await expect(compact).toBeChecked()
    await compact.press("Space")
    await expect(compact).not.toBeChecked()
    expect(writes.filter((write) => write.path === "/global/config")).toEqual([
      { origin: serverB, path: "/global/config", body: { compaction: { auto: false } }, directory: null },
    ])
    expect(writes.filter((write) => write.origin === serverA)).toEqual([])
  })
}

test("Provider editor Back preserves the same target Settings, models and capabilities", async ({ page }) => {
  const { writes } = await setup(page)
  await open(page, "rail")
  await page.getByRole("tab", { name: "Model settings", exact: true }).click()
  await expect(page.locator(".settings-v2-dialog, .settings-v2-page")).toContainText("Provider B")
  await page.getByRole("button", { name: "Add provider", exact: true }).click()
  await expect(page.locator(".model-detail h3")).toHaveText("New provider")
  await page.locator(".model-split nav").getByRole("button", { name: "Provider B" }).click()
  await expect(page.locator(".settings-v2-nav-footer")).toContainText("v0.0.0-server-B")
  await page.getByRole("tab", { name: "Skills", exact: true }).click()
  await expect(page.locator('[data-component="web-skills-manager"]')).toContainText("skill-B")
  await expect(page.locator('[data-component="web-skills-manager"]')).toContainText(directoryB)
  await page.getByRole("tab", { name: "MCP", exact: true }).click()
  await expect(page.locator(".settings-v2-dialog, .settings-v2-page")).toContainText("mcp-B")
  await expect(page.locator(".settings-v2-dialog, .settings-v2-page")).not.toContainText("mcp-A")
  expect(writes).toEqual([])
})

test("Draft Settings uses its selected server and directory before creating a session", async ({ page }) => {
  const { writes } = await setup(page, true)
  await open(page, "settings")
  await page.getByRole("tab", { name: "Model settings", exact: true }).click()
  await expect(page.locator(".settings-v2-dialog, .settings-v2-page")).toContainText("model-B")
  await page.getByRole("tab", { name: "Skills", exact: true }).click()
  await expect(page.locator('[data-component="web-skills-manager"]')).toContainText(directoryB)
  await expect(page.locator('[data-component="web-skills-manager"]')).toContainText("skill-B")
  await page.keyboard.press("Escape")
  await expect(page).toHaveURL(/\/new-session\?draftId=settings-target-draft$/)
  expect(writes).toEqual([])
})

test("Leaving the target restores the home Settings fallback", async ({ page }) => {
  await setup(page)
  await visitRoute(page, "/")
  await expect(page).toHaveURL(/\/(?:new-session\?draftId=[^/]+)?$/)
  await page.locator(".web-rail").getByRole("button", { name: "Settings", exact: true }).click()
  await expect(page.locator(".settings-v2-nav-footer")).toContainText("v0.0.0-server-A")
  await page.getByRole("tab", { name: "Model settings", exact: true }).click()
  await expect(page.locator(".settings-v2-dialog, .settings-v2-page")).toContainText("model-A")
  await expect(page.locator(".settings-v2-dialog, .settings-v2-page")).not.toContainText("model-B")
})

test("Permission mode updates the target server's session with the same ID only once", async ({ page }) => {
  const { writes, sessions } = await setup(page)
  await open(page, "rail")
  const mode = page.locator('[data-action="settings-permission-mode"]').getByRole("button")
  await expect(mode).toBeEnabled()
  await mode.click()
  await page.getByRole("option", { name: "Plan mode", exact: true }).click()
  await expect(mode).toContainText("Plan mode")
  await expect.poll(() => sessions[serverB].metadata.permissionMode).toBe("plan")
  expect(sessions[serverA].metadata.permissionMode).toBe("default")
  const updates = writes.filter((write) => write.path === `/session/${sessionID}`)
  expect(updates).toHaveLength(1)
  expect(updates[0]).toMatchObject({
    origin: serverB,
    directory: directoryB,
    body: { metadata: { permissionMode: "plan" } },
  })
  expect(writes.filter((write) => write.origin === serverA)).toEqual([])
})

test("A late config response stays on its captured server after Settings closes and the route changes", async ({
  page,
}) => {
  const { writes, configs, gate } = await setup(page, false, true)
  try {
    await open(page, "rail")
    await page.getByRole("switch", { name: "Auto Compact Context", exact: true }).press("Space")
    await expect.poll(() => writes.length).toBe(1)
    await page.keyboard.press("Escape")
    await visitRoute(page, "/")
    await expect(page).toHaveURL(/\/(?:new-session\?draftId=[^/]+)?$/)
    await page.locator(".web-rail").getByRole("button", { name: "Settings", exact: true }).click()
    await expect(page.locator(".settings-v2-nav-footer")).toContainText("v0.0.0-server-A")
    const completed = page.waitForResponse(
      (response) => response.url() === `${serverB}/global/config` && response.request().method() === "PATCH",
    )
    gate.resolve()
    await completed
    await expect(page.getByRole("switch", { name: "Auto Compact Context", exact: true })).toBeChecked()
    expect(writes.map((write) => write.origin)).toEqual([serverB])
    expect(configs[serverA].compaction.auto).toBe(true)
    expect(configs[serverB].compaction.auto).toBe(false)
  } finally {
    gate.resolve()
  }
})

test("A delayed Settings module cannot open for a session that was left during import", async ({ page }) => {
  const { writes } = await setup(page)
  const gate = Promise.withResolvers<void>()
  const loading = { url: "" }
  try {
    await page.route("**/assets/index-*.js", async (route) => {
      const response = await route.fetch()
      const body = await response.text()
      if (body.includes("settings-v2-dialog")) {
        loading.url = route.request().url()
        await gate.promise
      }
      await route.fulfill({ response, body })
    })
    const editor = page.locator('[data-component="prompt-input"]')
    await editor.fill("/settings")
    await editor.press("Enter")
    await expect.poll(() => loading.url).not.toBe("")
    await visitRoute(page, "/")
    await expect(page).toHaveURL(/\/(?:new-session\?draftId=[^/]+)?$/)
    const loaded = page.waitForResponse((response) => response.url() === loading.url)
    gate.resolve()
    await loaded
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    await expect(page.locator(".settings-v2-dialog, .settings-v2-page")).toHaveCount(0)
    await page.locator(".web-rail").getByRole("button", { name: "Settings", exact: true }).click()
    await expect(page.locator(".settings-v2-nav-footer")).toContainText("v0.0.0-server-A")
    expect(writes).toEqual([])
  } finally {
    gate.resolve()
    await page.unrouteAll({ behavior: "wait" })
  }
})

test("Pending MCP enable retains its captured server and directory after closing Settings", async ({ page }) => {
  const { writes, statuses, gate } = await setup(page, false, true)
  try {
    await open(page, "rail")
    await page.getByRole("tab", { name: "MCP", exact: true }).click()
    await page
      .locator('[data-component="switch"]')
      .filter({ has: page.getByLabel("mcp-B", { exact: true }) })
      .locator('[data-slot="switch-control"]')
      .click()
    await expect.poll(() => writes.length).toBe(1)
    await page.keyboard.press("Escape")
    await visitRoute(page, "/")
    await page.locator(".web-rail").getByRole("button", { name: "Settings", exact: true }).click()
    await page.getByRole("tab", { name: "MCP", exact: true }).click()
    gate.resolve()
    await expect.poll(() => statuses[serverB].status).toBe("connected")
    await expect(page.locator(".settings-v2-nav-footer")).toContainText("v0.0.0-server-A")
    await expect(page.getByLabel("mcp-A", { exact: true })).not.toBeChecked()
    expect(statuses[serverA].status).toBe("disabled")
    expect(writes).toEqual([
      { origin: serverB, path: "/mcp/mcp-B/enabled", body: { enabled: true }, directory: directoryB },
    ])
  } finally {
    gate.resolve()
  }
})

for (const outcome of ["success", "failure"] as const) {
  test(`A delayed nested provider ${outcome} stays on B and cannot affect new Settings on A`, async ({ page }) => {
    const { writes, gate, failures } = await setup(page, false, true)
    try {
      failures.config = outcome === "failure"
      await open(page, "rail")
      await page.getByRole("tab", { name: "Model settings", exact: true }).click()
      await page.getByRole("button", { name: "Add provider", exact: true }).click()
      await page.getByRole("button", { name: "Provider options", exact: true }).click()
      await page.getByRole("button", { name: "Name and advanced options", exact: true }).click()
      await page.getByLabel("Provider ID", { exact: true }).fill("scope-test")
      await page.getByLabel("Provider name", { exact: true }).fill("Scope test")
      await page.getByLabel("Base URL", { exact: true }).fill("https://example.invalid/v1")
      await page.locator(".model-secret input").fill("test-scope-only")
      await page.getByRole("button", { name: "Add model", exact: true }).click()
      await page.getByPlaceholder("Model ID", { exact: true }).fill("scope-model")
      await page.getByRole("button", { name: "Save", exact: true }).click()
      await page.getByRole("button", { name: "Save provider", exact: true }).click()
      await expect.poll(() => writes.length).toBe(1)
      await page.keyboard.press("Escape")
      await visitRoute(page, "/")
      await page.locator(".web-rail").getByRole("button", { name: "Settings", exact: true }).click()
      await expect(page.locator(".settings-v2-nav-footer")).toContainText("v0.0.0-server-A")
      const completed = page.waitForResponse(
        (response) =>
          new URL(response.url()).origin === serverB && new URL(response.url()).pathname === "/global/config" &&
          response.request().method() !== "GET",
      )
      gate.resolve()
      await completed
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      )
      expect(writes.map((write) => [write.origin, write.path])).toEqual(
        [[serverB, "/global/config"]],
      )
      await expect(
        page.getByRole("region", { name: "Notifications (alt+T)", exact: true }).getByRole("listitem"),
      ).toHaveCount(0)
      await expect(page.getByRole("tab", { name: "General", exact: true })).toBeVisible()
      await expect(page.locator(".settings-v2-nav-footer")).toContainText("v0.0.0-server-A")
    } finally {
      gate.resolve()
    }
  })
}

test("Settings registrations restore and re-register after repeated session unmounts", async ({ page }) => {
  const { writes } = await setup(page)
  for (const cycle of [0, 1]) {
    await open(page, "rail")
    await page.getByRole("tab", { name: "Model settings", exact: true }).click()
    await expect(page.locator(".settings-v2-dialog, .settings-v2-page")).toContainText("model-B")
    await page.keyboard.press("Escape")
    await visitRoute(page, "/")
    await expect(page).toHaveURL(/\/(?:new-session\?draftId=[^/]+)?$/)
    await page.locator(".web-rail").getByRole("button", { name: "Settings", exact: true }).click()
    await expect(page.locator(".settings-v2-nav-footer")).toContainText("v0.0.0-server-A")
    await page.getByRole("tab", { name: "Model settings", exact: true }).click()
    await expect(page.locator(".settings-v2-dialog, .settings-v2-page")).toContainText("model-A")
    await expect(page.locator(".settings-v2-dialog, .settings-v2-page")).not.toContainText("model-B")
    await page.keyboard.press("Escape")
    if (cycle === 0) {
      await visitRoute(page, `/server/${base64Encode(serverB)}/session/${sessionID}`)
      await expect(page).toHaveURL(new RegExp(`/session/${sessionID}$`))
      await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
    }
  }
  expect(writes).toEqual([])
})
