import { expect, test, type Page } from "@playwright/test"
import type { Agent, AgentConfig } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

test.beforeEach(async ({ page }) => {
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
})

async function setup(page: Page, fail = false) {
  const stream = await installSseTransport(page, { server: fixture.serverKey })
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: [] }),
  })
  const agents: Agent[] = [
    "main",
    "build",
    "general",
    "explore",
    "plan",
    "compaction",
    "title",
    "summary",
    "intake",
    "architect",
    "scheduler",
    "worker",
    "reviewer",
  ].map((name) => ({
    name,
    native: true,
    mode: name === "build" || name === "main" ? "primary" : "subagent",
    description: `Definition of ${name}`,
    prompt: `Prompt for ${name}`,
    permission: [],
    options: {},
  }))
  const patches: { agent: Record<string, AgentConfig> }[] = []
  const directories: (string | null)[] = []
  await page.route(
    (url) => url.pathname === "/agent",
    (route) => route.fulfill({ json: agents }),
  )
  await page.route(
    (url) => url.pathname === "/config",
    async (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: { autoMemoryEnabled: true } })
      directories.push(
        route.request().headers()["x-stodex-directory"] ?? new URL(route.request().url()).searchParams.get("directory"),
      )
      const patch = route.request().postDataJSON() as { agent: Record<string, AgentConfig> }
      patches.push(patch)
      if (fail) return route.fulfill({ status: 503, json: { message: "Agent config unavailable" } })
      for (const [name, config] of Object.entries(patch.agent)) {
        const existing = agents.find((agent) => agent.name === name)
        const model =
          config.model && config.model !== "inherit"
            ? { providerID: config.model.split("/")[0], modelID: config.model.slice(config.model.indexOf("/") + 1) }
            : undefined
        if (existing) Object.assign(existing, config, Object.hasOwn(config, "model") ? { model } : {})
        else
          agents.push({
            name,
            mode: "subagent",
            permission: [],
            options: {},
            description: config.description,
            prompt: config.prompt,
            memory: config.memory,
            model,
          })
      }
      return route.fulfill({ json: patch })
    },
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`)
  return { patches, directories, stream }
}

async function open(page: Page) {
  const editor = page.locator('[contenteditable="true"]').first()
  await editor.fill("/agents")
  await expect(page.getByText("/agents", { exact: true }).first()).toBeVisible()
  await editor.press("Enter")
  const manager = page.locator('[data-component="web-agent-manager"]')
  await expect(manager).toBeVisible()
  await expect(manager.locator('[data-agent-name="general"]')).toBeVisible()
  return manager
}

test("Web /agents shows definitions, separates Static Workflow and uses one Escape at the root", async ({ page }, info) => {
  await setup(page)
  const manager = await open(page)
  await expect(page).toHaveURL(/activity=agents/)
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await expect(manager.getByRole("button").first()).toHaveText("Create new agent")
  await expect(manager).toContainText("No custom agents found")
  await expect(manager.locator('[data-agent-name="main"], [data-agent-name="build"]')).toHaveCount(0)
  await expect(manager.locator('[data-agent-name="compaction"], [data-agent-name="title"], [data-agent-name="summary"]')).toHaveCount(0)
  await expect(manager.getByRole("heading", { name: /Static Workflow agents/ })).toBeVisible()
  await expect(manager.locator('[data-agent-name="general"]')).toContainText("inherit current model")
  await page.screenshot({ path: info.outputPath("agent-list.png"), animations: "disabled" })
  await manager.locator('[data-agent-name="general"]').click()
  await page.getByRole("button", { name: "Back to agents", exact: true }).click()
  await expect(manager.locator('[data-agent-name="general"]')).toBeVisible()
  await expect(page).toHaveURL(/activity=agents/)
  await manager.locator('[data-agent-name="general"]').click()
  await expect(manager).toContainText("Current model")
  await page.screenshot({ path: info.outputPath("agent-detail.png"), animations: "disabled" })
  await manager.getByRole("button", { name: "View Definition", exact: true }).click()
  await expect(manager).toContainText("Prompt for general")
  await page.keyboard.press("Escape")
  await expect(manager.getByRole("button", { name: "Edit Model", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(manager.getByRole("button", { name: "Create new agent", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Back to chat", exact: true }).focus()
  await page.keyboard.press("Escape")
  await expect(manager).toHaveCount(0)
})

test("Web agent model updates only the selected definition in the current directory and survives reopening", async ({
  page,
}) => {
  const state = await setup(page)
  const manager = await open(page)
  await manager.locator('[data-agent-name="worker"]').click()
  await manager.getByRole("button", { name: "Edit Model", exact: true }).click()
  await manager.getByRole("button", { name: /Claude Opus 4.6/ }).click()
  await expect(manager.getByRole("button", { name: "Edit Model", exact: true })).toBeVisible()
  expect(state.patches).toEqual([{ agent: { worker: { model: "stodex/claude-opus-4-6" } } }])
  expect(state.directories.map((directory) => directory && decodeURIComponent(directory))).toEqual([fixture.directory])
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await open(page)
  await manager.locator('[data-agent-name="worker"]').click()
  await expect(manager.locator(".agent-detail-model dd")).toHaveText("Claude Opus 4.6")
  await manager.getByRole("button", { name: "Edit Model", exact: true }).click()
  await manager.getByRole("button", { name: "Inherit current model", exact: true }).click()
  await expect(manager).toContainText("inherit current model")
  expect(state.patches.at(-1)).toEqual({ agent: { worker: { model: "inherit" } } })
})

test("Web agent creation validates names and persists a subagent with its prompt and memory", async ({ page }) => {
  const state = await setup(page)
  const manager = await open(page)
  await manager.getByRole("button", { name: "Create new agent", exact: true }).click()
  await manager.getByRole("textbox").fill("general")
  await manager.getByRole("button", { name: "Continue", exact: true }).click()
  await expect(manager.getByRole("alert")).toBeVisible()
  await manager.getByRole("textbox").fill("code-reviewer")
  await manager.getByRole("button", { name: "Continue", exact: true }).click()
  await manager.getByRole("textbox").fill("Review code changes")
  await manager.getByRole("button", { name: "Continue", exact: true }).click()
  await manager.getByRole("textbox").fill("Check correctness and report actionable defects.")
  await manager.getByRole("button", { name: "Continue", exact: true }).click()
  await manager.getByRole("button", { name: "Inherit current model", exact: true }).click()
  await manager.getByRole("button", { name: /Project scope/ }).click()
  await expect(manager.getByRole("button", { name: "View Definition", exact: true })).toBeVisible()
  await state.stream.waitForConnection()
  await Promise.all([
    page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/config" && response.request().method() === "GET",
    ),
    state.stream.send({ directory: fixture.directory, payload: { type: "server.instance.disposed", properties: {} } }),
  ])
  expect(state.patches).toEqual([
    {
      agent: {
        "code-reviewer": {
          mode: "subagent",
          description: "Review code changes",
          prompt: "Check correctness and report actionable defects.",
          memory: "project",
        },
      },
    },
  ])
  await manager.getByRole("button", { name: "View Definition", exact: true }).click()
  await expect(manager).toContainText("Check correctness and report actionable defects.")
  await expect(manager).toContainText("project")
  await page.keyboard.press("Escape")
  await manager.getByRole("button", { name: "Edit definition", exact: true }).click()
  const fields = manager.getByRole("textbox")
  await expect(fields.first()).toHaveValue("Review code changes")
  await expect(fields.last()).toHaveValue("Check correctness and report actionable defects.")
  await fields.first().fill("Unsaved change")
  await fields.last().press("Escape")
  await manager.getByRole("button", { name: "Edit definition", exact: true }).click()
  await expect(fields.first()).toHaveValue("Review code changes")
  await fields.first().fill("Review UI accessibility")
  await fields.last().fill("Check keyboard navigation and focus order.")
  await manager.getByRole("button", { name: "Save", exact: true }).click()
  await expect(manager.getByRole("button", { name: "View Definition", exact: true })).toBeVisible()
  expect(state.patches.at(-1)).toEqual({
    agent: {
      "code-reviewer": { description: "Review UI accessibility", prompt: "Check keyboard navigation and focus order." },
    },
  })
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await page.locator('.web-rail [data-action="agent-manager"]').click()
  await manager.locator('[data-agent-name="code-reviewer"]').click()
  await manager.getByRole("button", { name: "View Definition", exact: true }).click()
  await expect(manager).toContainText("Check keyboard navigation and focus order.")
  await expect(manager).toContainText("project")
})

test("Web failed agent model persistence leaves the confirmed definition unchanged", async ({ page }) => {
  const state = await setup(page, true)
  const manager = await open(page)
  await manager.locator('[data-agent-name="general"]').click()
  await manager.getByRole("button", { name: "Edit Model", exact: true }).click()
  await manager.getByRole("button", { name: /Claude Opus 4.6/ }).click()
  await expect(manager.getByRole("alert")).toBeVisible()
  await page.locator(".agent-page-toolbar").getByRole("button", { name: "Back", exact: true }).click()
  await expect(manager).toContainText("inherit current model")
  expect(state.patches).toHaveLength(1)
})

test("The rail and singular slash command open the project manager without submitting a prompt", async ({ page }) => {
  await setup(page)
  const prompts: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/(prompt|prompt_async|command)$/.test(new URL(request.url()).pathname))
      prompts.push(request.url())
  })
  const manager = page.locator('[data-component="web-agent-manager"]')
  const editor = page.locator('[data-component="prompt-input"]')
  await page.locator('.web-rail [data-action="agent-manager"]').click()
  await expect(manager.locator('[data-agent-name="general"]')).toBeVisible()
  await page.keyboard.press("Escape")
  for (const action of ["Enter", "Send"]) {
    await editor.fill("/agent")
    await expect(page.locator('[data-slash-id="web.agents.manager"]')).toBeVisible()
    if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
    if (action === "Enter") await editor.press("Enter")
    await expect(manager.locator('[data-agent-name="general"]')).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(editor).toHaveText("")
  }
  expect(prompts).toEqual([])
})

test("The mobile drawer opens a scrollable manager that fits the viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 720 })
  await setup(page)
  await page.getByRole("banner").getByRole("button", { name: /menu/i }).click()
  await page.locator('.web-rail [data-action="agent-manager"]').click()
  const manager = page.locator('[data-component="web-agent-manager"]')
  await expect(manager.locator('[data-agent-name="general"]')).toBeVisible()
  const bounds = await manager.boundingBox()
  expect(bounds?.x).toBeGreaterThanOrEqual(0)
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390)
  const reviewer = manager.locator('[data-agent-name="reviewer"]')
  await reviewer.click()
  await expect(manager.getByRole("button", { name: "View Definition", exact: true })).toBeVisible()
})
