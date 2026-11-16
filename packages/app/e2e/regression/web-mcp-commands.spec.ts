import { expect, test, type Page } from "@playwright/test"
import type { McpProjectResponse, McpStatus } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

async function setup(page: Page, options?: { approval?: boolean; failure?: boolean }) {
  await installSseTransport(page, { server: fixture.serverKey })
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: [] }),
  })
  const statuses: Record<string, McpStatus> = {
    alpha: { status: "disabled" },
    beta: { status: "connected" },
    ide: { status: "connected" },
  }
  const project: McpProjectResponse = {
    pending: options?.approval ? [{ name: "alpha", configPath: `${fixture.directory}/.mcp.json` }] : [],
    errors: [],
  }
  const writes: { name: string; enabled: boolean; directory: string | null }[] = []
  const approvals: string[] = []
  const prompts: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/(prompt|prompt_async|command)$/.test(new URL(request.url()).pathname))
      prompts.push(request.url())
  })
  await page.route(
    (url) => url.pathname === "/mcp",
    (route) => route.fulfill({ json: statuses }),
  )
  await page.route(
    (url) => url.pathname === "/mcp/project",
    (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: project })
      const input = route.request().postDataJSON() as { choice: string }
      approvals.push(input.choice)
      project.pending = []
      if (input.choice !== "no") statuses.alpha = { status: "connected" }
      return route.fulfill({ json: true })
    },
  )
  await page.route(
    (url) => /^\/mcp\/[^/]+\/enabled$/.test(url.pathname),
    (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const name = decodeURIComponent(url.pathname.split("/")[2]!)
      const input = request.postDataJSON() as { enabled: boolean }
      writes.push({
        name,
        enabled: input.enabled,
        directory: request.headers()["x-stodex-directory"]
          ? decodeURIComponent(request.headers()["x-stodex-directory"]!)
          : url.searchParams.get("directory"),
      })
      if (options?.failure) return route.fulfill({ status: 403, json: { message: "Configuration is read-only" } })
      statuses[name] = { status: input.enabled ? "connected" : "disabled" }
      return route.fulfill({ json: true })
    },
  )
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${fixture.sessions[0]!.id}`)
  const editor = page.locator('[data-component="prompt-input"]')
  await expect(editor).toBeVisible()
  const command = async (text: string, action: "Send" | "Enter" = "Enter") => {
    await editor.fill(text)
    if (action === "Enter") await editor.press("Enter")
    if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
    await expect(page.locator('[data-component="web-mcp-command"]')).toBeVisible()
  }
  return { writes, approvals, prompts, statuses, editor, command }
}

for (const failure of [false, true]) {
  test(`MCP initial loading does not claim an empty configuration, failed=${failure}`, async ({ page }) => {
    const data = await setup(page)
    const gate = Promise.withResolvers<void>()
    await page.route(
      (url) => url.pathname === "/mcp",
      async (route) => {
        await gate.promise
        return route.fulfill(
          failure ? { status: 503, json: { message: "MCP catalog unavailable" } } : { json: data.statuses },
        )
      },
    )
    try {
      await data.command("/mcp")
      const dialog = page.getByRole("dialog")
      await expect(dialog.locator('[data-component="web-loading"] .web-loading-ring')).toBeVisible()
      await expect(dialog.getByText("Loading", { exact: true })).toHaveCount(0)
      await expect(dialog).not.toContainText("No MCPs configured")
      await expect(dialog).not.toContainText("0 of 0")
      gate.resolve()
      if (failure) {
        await expect(dialog.getByRole("alert")).toBeVisible()
        await expect(dialog).not.toContainText("No MCPs configured")
      }
      if (!failure) await expect(dialog.getByRole("switch", { name: "beta", exact: true })).toBeChecked()
      expect(data.writes).toEqual([])
      expect(data.prompts).toEqual([])
    } finally {
      gate.resolve()
    }
  })
}

for (const action of ["Send", "Enter"] as const) {
  test(`MCP named arguments persist through ${action}, stay idempotent and never reach a model`, async ({ page }) => {
    const data = await setup(page)
    await data.command("/mcp enable alpha", action)
    await expect(page.getByRole("dialog")).toContainText('MCP server "alpha" enabled')
    expect(data.writes).toEqual([{ name: "alpha", enabled: true, directory: fixture.directory }])
    await page.keyboard.press("Escape")
    await data.command("/mcp enable alpha", action)
    await expect(page.getByRole("dialog")).toContainText("already enabled")
    expect(data.writes).toHaveLength(1)
    await page.keyboard.press("Escape")
    await data.command("/mcp disable alpha", action)
    await expect(page.getByRole("dialog")).toContainText('MCP server "alpha" disabled')
    expect(data.writes).toHaveLength(2)
    expect(data.prompts).toEqual([])
    expect(data.statuses.ide?.status).toBe("connected")
    await expect(data.editor).toHaveText("")
  })
}

test("a switch named all remains single-server for mouse and keyboard, while the slash command changes all", async ({ page }) => {
  const data = await setup(page)
  data.statuses.all = { status: "connected" }
  await data.command("/mcp")
  const toggle = page.getByRole("dialog").getByRole("switch", { name: "all", exact: true })
  await expect(toggle).toBeChecked()
  await toggle.locator("..").locator('[data-slot="switch-control"]').click()
  await expect(toggle).not.toBeChecked()
  expect(data.writes).toEqual([{ name: "all", enabled: false, directory: fixture.directory }])
  await toggle.focus()
  await toggle.press("Space")
  await expect(toggle).toBeChecked()
  expect(data.writes).toEqual([
    { name: "all", enabled: false, directory: fixture.directory },
    { name: "all", enabled: true, directory: fixture.directory },
  ])
  await page.keyboard.press("Escape")
  await data.command("/mcp")
  await expect(page.getByRole("dialog").getByRole("switch", { name: "all", exact: true })).toBeChecked()
  expect(data.writes).toHaveLength(2)
  await page.keyboard.press("Escape")
  await data.command("/mcp disable all")
  await expect(page.getByRole("dialog")).toContainText("Disabled 2 MCP server(s)")
  expect(data.writes.slice(2).map((write) => write.name).sort()).toEqual(["all", "beta"])
  expect(data.statuses.ide?.status).toBe("connected")
  expect(data.prompts).toEqual([])
})

test("MCP unknown names and backend errors stay local and visible", async ({ page }) => {
  const data = await setup(page, { failure: true })
  await data.command("/mcp enable missing", "Send")
  await expect(page.getByRole("alert")).toContainText('MCP server "missing" not found')
  expect(data.writes).toEqual([])
  await page.keyboard.press("Escape")
  await data.command("/mcp enable alpha")
  await expect(page.getByRole("alert")).toContainText("Configuration is read-only")
  expect(data.statuses.alpha?.status).toBe("disabled")
  expect(data.prompts).toEqual([])
})

for (const choice of ["no", "yes", "yes_all"] as const) {
  test(`MCP enable all waits for project approval and respects ${choice}`, async ({ page }) => {
    const data = await setup(page, { approval: true })
    await data.command("/mcp enable", "Send")
    const approval = page.locator('[data-component="mcp-project-approval"]')
    await expect(approval).toContainText("alpha")
    expect(data.writes).toEqual([])
    expect(data.approvals).toEqual([])
    const label =
      choice === "no"
        ? "Continue without using this MCP server"
        : choice === "yes"
          ? "Use this MCP server"
          : "Use this and all future MCP servers in this project"
    await approval.getByRole("button", { name: label, exact: true }).click()
    await expect(approval).toHaveCount(0)
    expect(data.approvals).toEqual([choice])
    expect(data.writes).toEqual([])
    expect(data.statuses.alpha?.status).toBe(choice === "no" ? "disabled" : "connected")
    expect(data.statuses.ide?.status).toBe("connected")
    expect(data.prompts).toEqual([])
  })
}
