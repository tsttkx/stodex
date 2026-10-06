import { expect, test, type Page } from "@playwright/test"
import type { Agent, AgentConfig } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

async function setup(page: Page, fail = false) {
  await installSseTransport(page, { server: fixture.serverKey })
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
        if (existing) Object.assign(existing, { model })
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
  return { patches, directories }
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

test("Web /agents shows definitions, separates Static Workflow and uses one Escape at the root", async ({ page }) => {
  await setup(page)
  const manager = await open(page)
  await expect(manager.getByRole("button").first()).toHaveText("Create new agent")
  await expect(manager).toContainText("No custom agents found")
  await expect(manager.locator('[data-agent-name="main"], [data-agent-name="build"]')).toHaveCount(0)
  await expect(manager.getByRole("heading", { name: /Static Workflow agents/ })).toBeVisible()
  await expect(manager.locator('[data-agent-name="general"]')).toContainText("inherit current model")
  await manager.locator('[data-agent-name="general"]').click()
  await expect(manager).toContainText("Current model")
  await manager.getByRole("button", { name: "View Definition", exact: true }).click()
  await expect(manager).toContainText("Prompt for general")
  await page.keyboard.press("Escape")
  await expect(manager.getByRole("button", { name: "Edit Model", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(manager.getByRole("button", { name: "Create new agent", exact: true })).toBeVisible()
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
  await expect(manager).toContainText("Current model: Claude Opus 4.6")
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
})

test("Web failed agent model persistence leaves the confirmed definition unchanged", async ({ page }) => {
  const state = await setup(page, true)
  const manager = await open(page)
  await manager.locator('[data-agent-name="general"]').click()
  await manager.getByRole("button", { name: "Edit Model", exact: true }).click()
  await manager.getByRole("button", { name: /Claude Opus 4.6/ }).click()
  await expect(manager.getByRole("alert")).toBeVisible()
  await manager.getByRole("button", { name: "Back", exact: true }).click()
  await expect(manager).toContainText("inherit current model")
  expect(state.patches).toHaveLength(1)
})
