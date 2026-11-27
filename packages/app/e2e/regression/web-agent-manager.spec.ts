import { expect, test, type Page } from "@playwright/test"
import type { Agent, AgentConfig } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const reviewerDescription = `Review ${"project_dependency_with_a_long_identifier_".repeat(5)}`

test.beforeEach(async ({ page }) => {
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
})

async function setup(page: Page, fail = false, custom = false) {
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
    "statusline-setup",
    "coordinator",
    "intake",
    "architect",
    "scheduler",
    "worker",
    "reviewer",
  ].map((name) => ({
    name,
    native: true,
    mode: name === "build" || name === "main" ? "primary" : "subagent",
    description: name === "reviewer" ? reviewerDescription : `Definition of ${name}`,
    prompt:
      name === "reviewer"
        ? Array.from({ length: 130 }, (_, i) => `Review requirement ${i + 1}.`).join("\n")
        : `Prompt for ${name}`,
    permission: [],
    options: {},
  }))
  if (custom)
    agents.push({
      name: "custom-researcher",
      mode: "subagent",
      description: reviewerDescription,
      prompt: Array.from({ length: 130 }, (_, i) => `Review requirement ${i + 1}.`).join("\n"),
      permission: [],
      options: {},
    })
  const patches: { agent: Record<string, AgentConfig> }[] = []
  const directories: (string | null)[] = []
  await page.route(
    (url) => url.pathname === "/agent",
    (route) => route.fulfill({ json: agents }),
  )
  await page.route(
    (url) => url.pathname === "/config" || url.pathname === "/global/config",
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

test("Web /agents shows definitions, separates Static Workflow and uses one Escape at the root", async ({
  page,
}, info) => {
  await setup(page)
  const manager = await open(page)
  await expect(page).toHaveURL(/activity=project-agents/)
  await expect(page.locator(".web-conversation-heading")).toHaveText("Agents")
  await expect(page.locator('[data-component="web-session-header"]')).toHaveCount(0)
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await expect(manager.getByRole("button").first()).toHaveText("Create new agent")
  await expect(manager).toContainText("Create an agent to use across your projects.")
  await expect(manager.locator('[data-agent-name="main"], [data-agent-name="build"]')).toHaveCount(0)
  await expect(manager.getByRole("heading", { name: /Static Workflow agents/ })).toBeVisible()
  await expect(manager.locator('[data-agent-name="general"] img')).toBeVisible()
  await expect(manager.locator('[data-agent-name="statusline-setup"]')).toHaveCount(0)
  await expect(manager.locator('[data-agent-name="compaction"], [data-agent-name="title"], [data-agent-name="summary"]')).toHaveCount(0)
  await expect(manager.locator("[data-agent-name]")).toHaveCount(9)
  expect(
    await manager
      .locator("[data-agent-name] img")
      .evaluateAll((images) => new Set(images.map((image) => image.getAttribute("src"))).size),
  ).toBe(9)
  const row = manager.locator('[data-agent-name="general"]')
  const layout = () =>
    row.evaluate((el) => {
      const description = el.querySelector(".web-agent-manager-summary")!.getBoundingClientRect()
      const art = el.querySelector(".agent-character-art")!.getBoundingClientRect()
      return {
        beside: art.left >= description.right - 1,
        height: el.getBoundingClientRect().height,
        fits: el.scrollWidth <= el.clientWidth + 1,
      }
    })
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect.poll(layout).toMatchObject({ beside: true, fits: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(layout).toMatchObject({ beside: true, fits: true })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.screenshot({ path: info.outputPath("agent-list.png"), animations: "disabled" })
  await manager.locator('[data-agent-name="general"]').click()
  await page.getByRole("button", { name: "Back to agents", exact: true }).click()
  await expect(manager.locator('[data-agent-name="general"]')).toBeVisible()
  await expect(page).toHaveURL(/activity=project-agents/)
  await manager.locator('[data-agent-name="general"]').click()
  await expect(manager).toContainText("Current model")
  await page.screenshot({ path: info.outputPath("agent-detail.png"), animations: "disabled" })
  await expect(manager.getByRole("button", { name: "View Definition", exact: true })).toHaveCount(0)
  await expect(manager.getByRole("heading", { name: "Work instructions", exact: true })).toBeVisible()
  await expect(manager.locator(".agent-detail-tasks li")).toHaveCount(2)
  await expect(manager.locator(".agent-detail-illustration img")).toHaveAttribute("src", /buddy.*\.webp/)
  await page.keyboard.press("Escape")
  await expect(manager.getByRole("button", { name: "Create new agent", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Back to chat", exact: true }).focus()
  await page.keyboard.press("Escape")
  await expect(manager).toHaveCount(0)
  await expect(page.locator('[data-component="web-session-header"]')).toBeVisible()
})

test("reopening cached roles keeps the card layout visible during a slow refresh", async ({ page }) => {
  await setup(page)
  await open(page)
  await page.keyboard.press("Escape")
  const gate = Promise.withResolvers<void>()
  await page.route(
    (url) => url.pathname === "/agent",
    async (route) => {
      await gate.promise
      await route.fallback()
    },
  )
  try {
    const manager = await open(page)
    await expect(manager).toHaveAttribute("data-loading", "false")
    await expect(manager.locator(".agent-character-placeholder")).toHaveCount(0)
    await expect(manager.locator("[data-agent-name]")).toHaveCount(9)
  } finally {
    gate.resolve()
  }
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
  await expect(manager.locator(".agent-detail-model-name")).toHaveText("Claude Opus 4.6")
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
  await manager.locator('[data-character="keeper"]').click()
  await manager.locator('[data-character-color="#edf5ee"]').click()
  await manager.getByRole("button", { name: "Continue", exact: true }).click()
  await manager.getByRole("textbox").fill("Review code changes")
  await manager.getByRole("button", { name: "Continue", exact: true }).click()
  await manager.getByRole("textbox").fill("Check correctness and report actionable defects.")
  await manager.getByRole("button", { name: "Continue", exact: true }).click()
  await manager.getByRole("button", { name: "Inherit current model", exact: true }).click()
  await manager.getByRole("button", { name: /Project scope/ }).click()
  await expect(manager.getByRole("button", { name: "Edit character", exact: true })).toBeVisible()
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
  await expect(manager).toContainText("Check correctness and report actionable defects.")
  await expect(manager).toContainText("project")
  await manager.getByRole("button", { name: "Edit character", exact: true }).click()
  const fields = manager.getByRole("textbox")
  await expect(fields.first()).toHaveValue("Review code changes")
  await expect(fields.last()).toHaveValue("Check correctness and report actionable defects.")
  await fields.first().fill("Unsaved change")
  await manager.locator('[data-character="worker"]').click()
  await fields.last().press("Escape")
  await manager.getByRole("button", { name: "Edit character", exact: true }).click()
  await expect(fields.first()).toHaveValue("Review code changes")
  await expect(manager.locator('[data-character="keeper"]')).toHaveAttribute("aria-pressed", "true")
  await fields.first().fill("Review UI accessibility")
  await manager.locator('[data-character="scout"]').click()
  await manager.locator('[data-character-color="#fff3ec"]').click()
  await fields.last().fill("Check keyboard navigation and focus order.")
  await manager.getByRole("button", { name: "Save", exact: true }).click()
  await expect(manager.getByRole("button", { name: "Edit character", exact: true })).toBeVisible()
  expect(state.patches.at(-1)).toEqual({
    agent: {
      "code-reviewer": { description: "Review UI accessibility", prompt: "Check keyboard navigation and focus order." },
    },
  })
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await page.locator('.web-rail [data-action="agent-manager"]').click()
  await manager.locator('[data-agent-name="code-reviewer"]').click()
  await expect(manager).toContainText("Check keyboard navigation and focus order.")
  await expect(manager).toContainText("project")
  await page.keyboard.press("Escape")
  await page.reload()
  await page.locator('.web-rail [data-action="agent-manager"]').click()
  const card = manager.locator('[data-agent-name="code-reviewer"]')
  await expect(card.locator("img")).toHaveAttribute("src", /scout.*\.webp/)
  await expect.poll(() => card.evaluate((el) => el.style.getPropertyValue("--role-pale"))).toBe("#fff3ec")
})

test("Character cards and details fit desktop, tablet, and narrow content areas", async ({ page }) => {
  await setup(page)
  const manager = await open(page)
  for (const width of [1920, 1440, 1100, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 })
    await expect.poll(() => manager.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    const cards = manager.locator('[data-agent-group="builtin"] [data-agent-name]')
    const layout = await manager.evaluate((el) => ({
      width:
        el.clientWidth - parseFloat(getComputedStyle(el).paddingLeft) - parseFloat(getComputedStyle(el).paddingRight),
      columns: getComputedStyle(el.querySelector(".agent-directory")!).gridTemplateColumns.split(" ").length,
    }))
    expect(layout.columns).toBe(layout.width >= 760 ? 2 : 1)
    for (const card of await cards.all()) {
      const box = await card.boundingBox()
      expect(box!.height).toBeLessThanOrEqual(240)
      expect(box!.width).toBeLessThanOrEqual(720)
      const image = card.locator("img")
      await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true)
      expect(await card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    }
    await manager.locator('[data-agent-name="explore"]').click()
    await expect.poll(() => manager.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    const hero = manager.locator(".agent-detail-hero")
    const heroBounds = await hero.boundingBox()
    const managerBounds = await manager.boundingBox()
    expect(heroBounds!.x + heroBounds!.width).toBeLessThanOrEqual(managerBounds!.x + managerBounds!.width)
    const identity = await manager.locator(".agent-detail-identity").boundingBox()
    const illustration = await manager.locator(".agent-detail-illustration").boundingBox()
    expect(identity!.x + identity!.width).toBeLessThanOrEqual(illustration!.x + 1)
    await page.keyboard.press("Escape")
  }
})

test("A failed custom edit keeps the saved introduction and appearance after cancel and reload", async ({ page }) => {
  const state = await setup(page, true, true)
  const manager = await open(page)
  const card = manager.locator('[data-agent-name="custom-researcher"]')
  const original = await card.locator("img").getAttribute("src")
  await card.click()
  await manager.getByRole("button", { name: "Edit character", exact: true }).click()
  await manager.getByRole("textbox").first().fill("Unsaved description")
  await manager.locator('[data-character="worker"]').click()
  await manager.locator('[data-character-color="#fff3ec"]').click()
  await manager.getByRole("button", { name: "Save", exact: true }).click()
  await expect(manager.getByRole("alert")).toBeVisible()
  await expect(manager.getByRole("textbox").first()).toHaveValue("Unsaved description")
  expect(state.patches).toHaveLength(1)
  await page.keyboard.press("Escape")
  await expect(manager.locator(".agent-detail-description")).toHaveText(reviewerDescription)
  await expect(manager.locator(".agent-detail-illustration img")).toHaveAttribute("src", original!)
  await page.keyboard.press("Escape")
  await page.reload()
  await page.locator('.web-rail [data-action="agent-manager"]').click()
  await expect(card.locator("img")).toHaveAttribute("src", original!)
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

test("The rail opens personal agents and the slash command also exposes project model settings", async ({ page }) => {
  await setup(page)
  const prompts: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/(prompt|prompt_async|command)$/.test(new URL(request.url()).pathname))
      prompts.push(request.url())
  })
  const manager = page.locator('[data-component="web-agent-manager"]')
  const editor = page.locator('[data-component="prompt-input"]')
  await page.locator('.web-rail [data-action="agent-manager"]').click()
  await expect(manager).toHaveAttribute("data-scope", "user")
  await expect(manager.locator('[data-agent-name="general"]')).toBeVisible()
  await page.keyboard.press("Escape")
  for (const action of ["Enter", "Send"]) {
    await editor.fill("/agent")
    await expect(page.locator('[data-slash-id="web.agents.manager"]')).toBeVisible()
    if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
    if (action === "Enter") await editor.press("Enter")
    await expect(manager).toHaveAttribute("data-scope", "project")
    await expect(manager.locator('[data-agent-name="general"]')).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(editor).toHaveText("")
  }
  expect(prompts).toEqual([])
})

test("The mobile drawer opens a scrollable manager that fits the viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 720 })
  await setup(page, false, true)
  await page.getByRole("banner").getByRole("button", { name: /menu/i }).click()
  await page.locator('.web-rail [data-action="agent-manager"]').click()
  const manager = page.locator('[data-component="web-agent-manager"]')
  await expect(manager.locator('[data-agent-name="general"]')).toBeVisible()
  const bounds = await manager.boundingBox()
  expect(bounds?.x).toBeGreaterThanOrEqual(0)
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390)
  const reviewer = manager.locator('[data-agent-name="custom-researcher"]')
  await reviewer.click()
  await expect(manager.locator(".agent-detail-description")).toHaveText(reviewerDescription)
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 720 })
    await expect.poll(() => manager.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  }
  await expect(manager.getByRole("button", { name: "View Definition", exact: true })).toHaveCount(0)
  const panel = page.locator(".agent-manager-page")
  const back = panel.getByRole("button", { name: "Back to agents", exact: true })
  await expect(back).toBeFocused()
  await expect.poll(() => panel.evaluate((el) => el.scrollTop)).toBe(0)
  await panel.evaluate((el) => el.scrollTo(0, el.scrollHeight))
  await expect.poll(() => panel.evaluate((el) => el.scrollTop)).toBeGreaterThan(100)
  // A locator click would scroll a missing button into view and mask a broken sticky toolbar.
  await expect(back).toBeInViewport({ ratio: 1 })
  const button = await back.boundingBox()
  if (!button) throw new Error("The agent back button has no layout box")
  await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2)
  await expect(reviewer).toBeFocused()
})
