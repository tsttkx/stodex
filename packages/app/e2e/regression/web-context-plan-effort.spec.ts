import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

const alternateID = "ses_context_plan_other"
const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
const report = {
  categories: [
    { name: "Messages", tokens: 100, color: "purple_FOR_SUBAGENTS_ONLY" },
    { name: "Free space", tokens: 900, color: "promptBorder" },
  ],
  totalTokens: 100,
  maxTokens: 1000,
  rawMaxTokens: 1000,
  percentage: 10,
  gridRows: [
    [
      {
        color: "purple_FOR_SUBAGENTS_ONLY",
        isFilled: true,
        categoryName: "Messages",
        tokens: 100,
        percentage: 10,
        squareFullness: 1,
      },
    ],
  ],
  model: "Context fixture",
  modelID: "fixture",
  memoryFiles: [{ path: "C:\\workspace\\STODEX.md", type: "Project", tokens: 25, characters: 100 }],
  mcpTools: [{ name: "mcp__fixture__read", serverName: "fixture", tokens: 10, isLoaded: true }],
  agents: [],
  skills: {
    totalSkills: 1,
    includedSkills: 1,
    tokens: 5,
    skillFrontmatter: [{ name: "actual-project-skill", source: "Project", tokens: 5 }],
  },
  isAutoCompactEnabled: true,
  apiUsage: null,
}

async function setup(page: Page, planMode = false, drafts: string[] = []) {
  const original = session({ metadata: { permissionMode: planMode ? "plan" : "default" } })
  const other = session({ id: alternateID, title: "Other plan conversation", metadata: { permissionMode: "default" } })
  const records = [original, other]
  const writes: string[] = []
  const prompts: unknown[] = []
  const selections: { sessionID: string; model: { variant?: string } }[] = []
  const agents: { sessionID: string; agent: string }[] = []
  const provider = {
    ...fixture.provider,
    all: fixture.provider.all.map((item) => ({
      ...item,
      models: Object.fromEntries(
        Object.entries(item.models).map(([id, model]) => [
          id,
          {
            ...model,
            capabilities: { reasoning: true },
            variants: { low: {}, medium: {}, high: {}, max: { disabled: true } },
            options: { reasoningEffort: "medium" },
          },
        ]),
      ),
    })),
  }
  await mockStodexServer(page, {
    sessions: records,
    directory: original.directory,
    project: fixture.project,
    provider,
    pageMessages: () => ({ items: [] }),
    sessionStatus: {},
  })
  await page.route(/\/api\/session\/[^/]+\/runtime\/open(?:\?.*)?$/, (route) => route.fulfill({ status: 204 }))
  await page.route(/\/api\/session\/[^/]+\/model(?:\?.*)?$/, async (route) => {
    selections.push({
      sessionID: new URL(route.request().url()).pathname.split("/")[3]!,
      model: route.request().postDataJSON().model,
    })
    await route.fulfill({ status: 204 })
  })
  await page.route(/\/api\/session\/[^/]+\/agent(?:\?.*)?$/, async (route) => {
    agents.push({
      sessionID: new URL(route.request().url()).pathname.split("/")[3]!,
      agent: route.request().postDataJSON().agent,
    })
    await route.fulfill({ status: 204 })
  })
  await page.route(/\/(?:api\/)?session\/[^/]+\/(?:prompt|prompt_async|shell)(?:\?.*)?$/, (route) => {
    prompts.push(route.request().postDataJSON())
    return route.fulfill({ status: 204 })
  })
  await page.route(/\/web\/session\/context(?:\?.*)?$/, (route) => route.fulfill({ json: report }))
  await page.route(/\/session\/[^/?]+(?:\?.*)?$/, async (route) => {
    const id = new URL(route.request().url()).pathname.split("/")[2]
    const record = records.find((item) => item.id === id)
    if (!record) return route.fallback()
    if (route.request().method() === "PATCH") Object.assign(record, route.request().postDataJSON())
    await route.fulfill({ json: record })
  })
  page.on("request", (request) => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) writes.push(new URL(request.url()).pathname)
  })
  await page.addInitScript(
    ({ server, ids, drafts, directory }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([
          ...ids.map((sessionId) => ({ type: "session", server, sessionId })),
          ...drafts.map((draftID) => ({ type: "draft", server, directory, draftID })),
        ]),
      )
    },
    { server: fixture.serverKey, ids: [sessionID, alternateID], drafts, directory: original.directory },
  )
  const opened = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/session/${sessionID}/runtime/open` &&
      response.request().method() === "POST",
  )
  await page.goto(href(sessionID))
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  await expect(page.getByRole("button", { name: "Claude Opus 4.6", exact: true })).toBeVisible()
  expect((await opened).status()).toBe(204)
  // Account for page bootstrap separately; every subsequent command mutation remains observable.
  expect(writes).toEqual([
    `/web/session/${sessionID}/connect`,
    `/api/session/${sessionID}/runtime/open`,
  ])
  writes.length = 0
  return { original, records, writes, prompts, selections, agents }
}

async function submit(page: Page, value: string, action: "Enter" | "Send" = "Enter") {
  const input = page.locator('[data-component="prompt-input"]')
  await input.fill(value)
  await expect(input).toHaveText(value)
  if (action === "Enter") await input.press("Enter")
  if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
}

for (const action of ["Enter", "Send"] as const) {
  test(`context all through ${action} uses the captured report and never admits a model prompt`, async ({ page }) => {
    const state = await setup(page)
    const requests: string[] = []
    await page.route(/\/web\/session\/context(?:\?.*)?$/, (route) => {
      requests.push(route.request().url())
      return route.fulfill({ json: {
        ...report, autoCompactThreshold: 850,
        lastCompaction: { trigger: action === "Enter" ? "threshold" : "overflow", source: "provider-count", threshold: 850, projectedInput: 875, previousInput: 650 },
      } })
    })
    await submit(page, "/context all", action)
    const output = page.locator('[data-component="web-context-report"]')
    await expect(output).toContainText("Context fixture")
    await expect(output).toContainText(action === "Enter" ? "input crossed the threshold" : "provider reported context overflow")
    await expect(output).toContainText("Next input provider count: 875")
    await expect(output).toContainText("Previous input: 650 · change +225")
    await expect(output).toContainText("actual-project-skill")
    await expect(output).toContainText("STODEX.md")
    expect(new URL(requests[0]!).searchParams.get("sessionID")).toBe(sessionID)
    expect(state.prompts).toEqual([])
    expect(state.writes).toEqual([])
    await page.keyboard.press("Escape")
    await submit(page, "/ctx_viz", action)
    await expect(output).toContainText("/context all to expand")
  })

  test(`plan description through ${action} waits for the actual mode write and uses one normal prompt`, async ({
    page,
  }) => {
    const state = await setup(page)
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    await page.route(
      (url) => url.pathname === `/session/${sessionID}`,
      async (route) => {
        if (route.request().method() !== "PATCH") return route.fulfill({ json: state.original })
        started.resolve()
        await gate.promise
        Object.assign(state.original, route.request().postDataJSON())
        await route.fulfill({ json: state.original })
      },
    )
    try {
      await submit(page, "/plan Describe this fixture plan", action)
      await started.promise
      expect(state.prompts).toEqual([])
      gate.resolve()
      await expect.poll(() => state.prompts.length).toBe(1)
      expect(JSON.stringify(state.prompts[0])).toContain("Describe this fixture plan")
      expect(JSON.stringify(state.prompts[0])).not.toContain("/plan")
      expect(state.original.metadata?.permissionMode).toBe("plan")
      expect(state.agents).toHaveLength(1)
      expect(state.agents[0]?.sessionID).toBe(sessionID)
    } finally {
      gate.resolve()
    }
  })
}

for (const change of ["session", "shell", "draft", "attachment"] as const) {
  test(`delayed plan mode response cannot submit its description after ${change} changes`, async ({ page }) => {
    const state = await setup(page)
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<void>()
    await page.route(
      (url) => url.pathname === `/session/${sessionID}`,
      async (route) => {
        if (route.request().method() !== "PATCH") return route.fulfill({ json: state.original })
        started.resolve()
        await gate.promise
        Object.assign(state.original, route.request().postDataJSON())
        await route.fulfill({ json: state.original })
        finished.resolve()
      },
    )
    try {
      await submit(page, "/plan This stale description must not run")
      await started.promise
      if (change === "session") {
        await page
          .locator(`.web-session-sidebar a[data-action="history-session-select"][href="${href(alternateID)}"]`)
          .click()
        await expect(page).toHaveURL(new RegExp(`/session/${alternateID}$`))
      }
      if (change === "shell") await page.keyboard.press("Control+Shift+X")
      if (change === "draft") await page.locator('[data-component="prompt-input"]').fill("new unsent draft")
      if (change === "attachment") {
        const inputs = page.locator('input[type="file"]')
        await expect(inputs.first()).toBeAttached()
        await inputs.first().setInputFiles({
          name: "new-note.png",
          mimeType: "image/png",
          buffer: Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=",
            "base64",
          ),
        })
        await expect(page.getByAltText("new-note.png", { exact: true })).toBeVisible()
      }
      gate.resolve()
      await finished.promise
      // A second local command completes after the original response on the same event loop;
      // it must not reveal a deferred model/shell admission.
      if (change === "shell") await page.keyboard.press("Control+Shift+E")
      if (change === "draft")
        await expect(page.locator('[data-component="prompt-input"]')).toHaveText("new unsent draft")
      await submit(page, "/context")
      await expect(page.locator('[data-component="web-context-report"]')).toContainText("Context fixture")
      expect(state.prompts).toEqual([])
    } finally {
      gate.resolve()
    }
  })
}

test("draft context, effort and plan mode do not create a session", async ({ page }) => {
  const state = await setup(page)
  await submit(page, "/new")
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await submit(page, "/context all")
  await expect(page.locator('[data-component="web-context-report"]')).toContainText("actual-project-skill")
  await page.keyboard.press("Escape")
  await submit(page, "/effort status")
  await submit(page, "/plan")
  await expect(page.getByText("Enabled plan mode", { exact: true })).toBeVisible()
  expect(
    state.writes.filter((value) => value === "/session" || /\/(prompt|prompt_async|model|command)$/.test(value)),
  ).toEqual([])
  expect(state.prompts).toEqual([])
})

test("effort sets and resets the actual session model while queries and invalid arguments never reach a provider", async ({
  page,
}) => {
  const state = await setup(page)
  await submit(page, "/effort high", "Send")
  await expect.poll(() => state.selections.length).toBe(1)
  expect(state.selections[0]).toMatchObject({ sessionID, model: { variant: "high" } })
  await submit(page, "/effort current")
  await expect(page.getByText("Current effort level: high", { exact: true })).toBeVisible()
  await submit(page, "/effort max")
  await expect(page.getByText(/Invalid argument: max/)).toBeVisible()
  expect(state.selections).toHaveLength(1)
  await submit(page, "/effort unset")
  await expect.poll(() => state.selections.length).toBe(2)
  expect(state.selections[1]!.model.variant).toBeUndefined()
  await submit(page, "/effort")
  await expect(page.locator('[data-component="web-effort"]')).toContainText("medium")
  await expect(
    page.locator('[data-component="web-effort"]').getByRole("button", { name: "max", exact: true }),
  ).toHaveCount(0)
  expect(state.prompts).toEqual([])
})

test("plan editor retains unsaved content after a real 409 response and reopening", async ({ page }) => {
  const state = await setup(page, true)
  const original = "# Plan\r\noriginal\r\n"
  const saves: { content: string; expectedContent: string }[] = []
  await page.route(/\/web\/session\/[^/]+\/plan(?:\?.*)?$/, async (route) => {
    if (route.request().method() === "PUT") {
      saves.push(route.request().postDataJSON())
      return route.fulfill({ status: 409, json: { message: "Plan changed on disk. Your edits have not been saved." } })
    }
    await route.fulfill({ json: { path: "C:\\plans\\fixture.md", exists: true, content: original } })
  })
  await submit(page, "/plan open")
  const plan = page.locator('[data-component="web-plan"]')
  const editor = plan.locator(".monaco-editor")
  await expect(editor).toBeVisible()
  await editor.locator(".view-lines").click()
  await page.keyboard.press("Control+A")
  await page.keyboard.insertText("Keep this plan draft")
  await expect(plan.locator('[data-slot="editor-save-state"]')).toContainText(/Unsaved|未保存/)
  await page.keyboard.press("Control+S")
  await expect(plan.getByRole("alert")).toContainText("Plan changed on disk")
  expect(saves).toEqual([{ content: "Keep this plan draft", expectedContent: original }])
  await page.keyboard.press("Escape")
  await submit(page, "/plan open")
  await expect(plan.locator(".view-lines")).toContainText("Keep this plan draft")
  expect(state.prompts).toEqual([])
})

test("effort picker captured by one draft cannot edit another draft in the same directory", async ({ page }) => {
  const drafts = ["2b465923-6627-4a7f-8610-cc706c77ad30", "2b465923-6627-4a7f-8610-cc706c77ad31"]
  const state = await setup(page, false, drafts)
  const first = `/new-session?draftId=${drafts[0]}`
  const second = `/new-session?draftId=${drafts[1]}`
  // Restore real persisted tabs and same-document history; New session deliberately
  // reuses an empty same-directory draft and cannot create this restoration fixture.
  await page.evaluate(
    ({ first, second }) => {
      history.pushState(null, "", second)
      history.pushState(null, "", first)
      window.dispatchEvent(new PopStateEvent("popstate"))
      document.documentElement.dataset.effortDocument = "same-document"
    },
    { first, second },
  )
  await expect(page).toHaveURL(new RegExp(`draftId=${drafts[0]}$`))
  await expect(page.locator('[data-component="session-new-composer"]')).toBeVisible()
  await submit(page, "/effort")
  const picker = page.locator('[data-component="web-effort"]')
  await expect(picker.getByRole("button", { name: "high", exact: true })).toBeEnabled()
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(`draftId=${drafts[1]}$`))
  await expect(page.locator("html")).toHaveAttribute("data-effort-document", "same-document")
  // The browser's actual history navigation must close or invalidate the old picker.
  await expect
    .poll(
      async () =>
        !(await picker.count()) || (await picker.getByRole("button", { name: "high", exact: true }).isDisabled()),
    )
    .toBe(true)
  await page.keyboard.press("Escape")
  await submit(page, "/effort current")
  await expect(page.getByText("Current effort level: medium", { exact: true })).toBeVisible()
  expect(state.selections).toEqual([])
  expect(state.prompts).toEqual([])
})

test("context shows the actual server error instead of a fabricated empty report", async ({ page }) => {
  const state = await setup(page)
  await page.route(/\/web\/session\/context(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 400, json: { message: "Session does not belong to the selected working directory" } }),
  )
  await submit(page, "/context")
  await expect(page.locator('[data-component="web-context-report"]').getByRole("alert")).toHaveText(
    "Session does not belong to the selected working directory",
  )
  expect(state.prompts).toEqual([])
})
