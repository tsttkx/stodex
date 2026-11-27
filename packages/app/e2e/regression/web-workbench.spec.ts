import { expect, test, type Page } from "@playwright/test"
import type { Workbench } from "@stodex-ai/schema/workbench"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { session, sessionID, historyMessages } from "../performance/timeline-stability/fixture"

const identifier = () => `wsi_${Date.now().toString(16).padStart(12, "0")}_${crypto.randomUUID()}`
const libraryDirectory = "C:/Stodex/PersonalLibrary"
const item = (data: Workbench.Data, title: string): Workbench.Item => ({
  id: identifier(),
  revision: crypto.randomUUID(),
  title,
  description: `Description of ${title}`,
  data,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  sourceSessionID: sessionID,
})

async function setup(page: Page, unavailable = false) {
  const state = {
    items: [
      item({ kind: "page", content: "# Actual page\n\nA saved page with $E=mc^2$." }, "Project notes"),
      item({ kind: "file", path: "report.html" }, "Project report"),
      item(
        {
          kind: "workflow",
          name: "review-document",
          nodes: [
            { id: "n_start", title: "Start", kind: "start", prompt: "", agent: "general", x: 35, y: 140 },
            {
              id: "n_review",
              title: "Review",
              kind: "agent",
              prompt: "Review the document carefully",
              agent: "explore",
              x: 315,
              y: 140,
            },
            { id: "n_output", title: "Deliver", kind: "output", prompt: "", agent: "general", x: 595, y: 140 },
          ],
          edges: [
            { source: "n_start", target: "n_review" },
            { source: "n_review", target: "n_output" },
          ],
        },
        "Document review",
      ),
      item(
        {
          kind: "experience",
          status: "ready",
          when: "Before delivery",
          steps: ["Open the generated file", "Check the actual layout"],
          exceptions: "Only applies to generated documents",
          source: "A real delivery review",
        },
        "Check the delivered file",
      ),
    ],
    publications: new Map<string, { name: string; path: string; revision: string; publishedAt: number }>(),
    saves: [] as Workbench.Save[],
    fail: unavailable,
  }
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: { ...fixture.project, worktree: session().directory },
    provider: fixture.provider,
    pageMessages: () => ({ items: historyMessages(10) }),
  })
  await page.route(
    (url) => url.pathname === "/agent",
    (route) =>
      route.fulfill({
        json: ["general", "explore", "plan", "worker"].map((name) => ({
          name,
          native: true,
          mode: "subagent",
          permission: [],
          options: {},
        })),
      }),
  )
  await page.route(
    (url) => url.pathname.startsWith("/web/workbench"),
    async (route) => {
      const url = new URL(route.request().url())
      if (state.fail) return route.fulfill({ status: 503, json: { message: "Workspace unavailable" } })
      if (url.pathname === "/web/workbench/library/initialize")
        return route.fulfill({ json: { directory: libraryDirectory } })
      if (url.pathname === "/web/workbench")
        return route.fulfill({
          json: {
            items: state.items.filter((entry) => !url.searchParams.has("kind") || entry.data.kind === url.searchParams.get("kind")).map((entry) => ({
              id: entry.id,
              revision: entry.revision,
              kind: entry.data.kind,
              title: entry.title,
              description: entry.description,
              sourceSessionID: entry.sourceSessionID,
              updatedAt: entry.updatedAt,
              ...(entry.data.kind === "workflow"
                ? { nodes: entry.data.nodes.length }
                : entry.data.kind === "file"
                  ? { path: entry.data.path }
                  : entry.data.kind === "experience"
                    ? { status: entry.data.status }
                    : {}),
            })),
          },
        })
      if (url.pathname.endsWith("/workflow/check")) return route.fulfill({ json: { issues: [] } })
      if (url.pathname.endsWith("/workflow")) {
        if (route.request().method() === "GET")
          return route.fulfill({ json: state.publications.get(url.searchParams.get("id") ?? "") ?? null })
        const body = route.request().postDataJSON() as { id: string; expectedRevision: string }
        const saved = state.items.find((entry) => entry.id === body.id)
        if (saved?.revision !== body.expectedRevision) return route.fulfill({ status: 409, json: { message: "Stale draft" } })
        const publication = { name: "studio-review-document-test", path: ".stodex/workflows/studio-review-document-test.js", revision: saved.revision, publishedAt: Date.now() }
        state.publications.set(body.id, publication)
        return route.fulfill({ json: publication })
      }
      if (route.request().method() === "GET")
        return route.fulfill({ json: state.items.find((entry) => entry.id === url.searchParams.get("id")) })
      const body = route.request().postDataJSON() as Workbench.Save
      state.saves.push(body)
      const previous = state.items.find((entry) => entry.id === body.id)
      if (previous && previous.revision !== body.expectedRevision)
        return route.fulfill({ status: 409, json: { message: "This item changed. Reload it before saving." } })
      const next = {
        ...body,
        id: body.id ?? identifier(),
        revision: crypto.randomUUID(),
        createdAt: previous?.createdAt ?? Date.now(),
        updatedAt: Date.now(),
      }
      state.items = [...state.items.filter((entry) => entry.id !== next.id), next]
      return route.fulfill({ json: next })
    },
  )
  await page.route(
    (url) => url.pathname === "/web/memory",
    (route) =>
      route.fulfill({
        json: {
          files: [],
          folders: [{ path: "C:/memory", label: "Auto-memory", scope: "auto" }],
          autoMemoryEnabled: true,
          autoMemoryLocked: false,
          autoDreamEnabled: false,
          lastDreamAt: 0,
          dreamRunning: false,
        },
      }),
  )
  await page.route(
    (url) => url.pathname === "/web/memory/folder",
    (route) =>
      route.fulfill({
        json: { path: "C:/memory", entries: [{ path: "C:/memory/delivery.md", name: "delivery.md", type: "file" }] },
      }),
  )
  await page.route(
    (url) => url.pathname === "/web/memory/file",
    (route) =>
      route.fulfill({
        json: {
          path: "C:/memory/delivery.md",
          exists: true,
          content: "# Delivery lessons\nAlways open and inspect the delivered file.",
        },
      }),
  )
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`, { waitUntil: "domcontentloaded" })
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  return { state, errors }
}

test("library creates and edits a real page, preserves its draft across navigation and saves by revision", async ({
  page,
}, info) => {
  const data = await setup(page)
  await page.locator('[data-action="activity-library"]').click()
  const library = page.locator('.wb-page[data-page="library"]')
  const catalog = library.getByRole("table", { name: "Library", exact: true })
  await expect(catalog.getByRole("button", { name: "Project notes", exact: true })).toBeVisible()
  await expect(catalog.getByRole("button", { name: "Project report", exact: true })).toBeVisible()
  await library.locator(".wb-heading").getByRole("button", { name: "Create", exact: true }).click()
  await page.getByRole("menuitem", { name: "Create page", exact: true }).click()
  await library.getByLabel("Title", { exact: true }).fill("New project outline")
  const editor = library.getByRole("textbox", { name: "Content", exact: true })
  await editor.click()
  await editor.evaluate((element) => {
    const clipboard = new DataTransfer()
    clipboard.setData("text/plain", "## Deliverables\n\n- A verified page\n- $x^2 + y^2$")
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }))
  })
  await expect(editor.getByRole("heading", { name: "Deliverables", level: 2 })).toBeVisible()
  await page.locator('[data-action="activity-home"]').click()
  await page.locator('[data-action="activity-library"]').click()
  await catalog.getByRole("button", { name: "New project outline", exact: true }).click()
  await expect(editor).toContainText("A verified page")
  await expect(library.locator(".wb-detail-toolbar [role=status]")).toHaveText("Saved")
  await expect(library.getByRole("button", { name: "Save", exact: true })).toBeDisabled()
  const saved = data.state.items.find((entry) => entry.title === "New project outline")
  expect(saved?.data).toMatchObject({ kind: "page", content: expect.stringContaining("A verified page") })
  await expect(editor.locator(".katex")).toBeVisible()
  await page.screenshot({ path: info.outputPath("workspace-page-preview.png") })
  await library.getByLabel("Title", { exact: true }).fill("Updated project outline")
  await expect.poll(() => data.state.saves.at(-1)).toMatchObject({
    id: saved?.id, expectedRevision: saved?.revision, title: "Updated project outline",
  })
  await expect(library.locator(".wb-detail-toolbar [role=status]")).toHaveText("Saved")
  expect(data.errors).toEqual([])
})

test("visual workflow edits prompts, inserts a condition, connects with the keyboard and retains positions after a drag", async ({
  page,
}, info) => {
  const data = await setup(page)
  await page.locator('[data-action="activity-workflows"]').click()
  const view = page.locator('.wb-page[data-page="workflows"]')
  const button = (name: string) => view.getByRole("button", { name, exact: true })
  const output = view.locator('[data-input-node="n_output"]')
  await view.locator(".wb-item").click()
  await button("Review").click()
  await view.getByLabel("User prompt", { exact: true }).fill("Check the inputs independently, then explain all findings.")
  await expect(view.locator('[data-node-id="n_review"]')).toContainText("Check the inputs independently")
  await expect(view.locator(".wb-studio-status [role=status]")).toHaveText("Unsaved changes")
  await expect(view.getByLabel("Who handles it", { exact: true }).locator("option[value=worker]")).toHaveCount(0)
  await button("Cancel").click()
  await button("Fit to canvas").click()
  await button("Deliver").click()
  await button("Fit to canvas").click()
  await view.getByText("Receives results from", { exact: true }).click()
  await view.getByRole("checkbox", { name: "Review", exact: true }).uncheck()
  await button("Review").click()
  await view.locator(".wb-toolgroup-add").getByRole("button", { name: "Add node", exact: true }).click()
  await view.getByLabel("Search nodes").fill("conditional")
  await button("Conditional branch").click()
  await view.getByLabel("Variable reference", { exact: true }).fill("task")
  const accepted = view.getByLabel("Value", { exact: true })
  await accepted.fill('"accepted"')
  await accepted.press("Tab")
  await expect(view.locator(".wb-node")).toHaveCount(4)
  for (const branch of ["IF", "Else"]) {
    await button(`Connect nodes Conditional branch · ${branch}`).press("Enter")
    await output.press("Enter")
  }
  await expect(view.locator(".wb-edge-line")).toHaveCount(4)
  await button("Undo").click()
  await expect(view.locator(".wb-edge-line")).toHaveCount(3)
  await button("Redo").click()
  await expect(view.locator(".wb-edge-line")).toHaveCount(4)
  await button("Cancel").click()
  await button("Fit to canvas").click()
  const title = view.locator('[data-node-id="n_review"] h3')
  const before = await title.boundingBox()
  if (!before) throw new Error("Missing node")
  await page.mouse.move(before.x + 45, before.y + 10)
  await page.mouse.down()
  await page.mouse.move(before.x + 90, before.y + 75, { steps: 6 })
  await page.mouse.up()
  await expect.poll(() => {
    const saved = data.state.items.find((entry) => entry.data.kind === "workflow")?.data
    return saved?.kind === "workflow" ? saved.nodes.find((node) => node.id === "n_review")?.x : 0
  }).toBeGreaterThan(340)
  await expect(view.locator(".wb-studio-status [role=status]")).toContainText("Saved")
  const saved = data.state.items.find((entry) => entry.data.kind === "workflow")?.data
  if (saved?.kind !== "workflow") throw new Error("Missing workflow")
  expect(saved.edges.filter((edge) => edge.branch).map((edge) => edge.branch)).toEqual(["yes", "else"])
  expect(saved.nodes.find((node) => node.kind === "condition")?.config?.branches?.[0].rules[0]).toMatchObject({ input: "task", value: "accepted" })
  await page.screenshot({ path: info.outputPath("workspace-visual-workflow.png") })
  await button("Run").click()
  await view.getByRole("region", { name: "Test run", exact: true }).getByRole("button", { name: "Use in a conversation" }).click()
  const modal = page.getByRole("dialog", { name: "What should this workflow do this time?", exact: true })
  await modal.getByRole("textbox").fill("Review the latest release notes and deliver a findings file.")
  await modal.getByRole("button", { name: "Prepare conversation", exact: false }).click()
  const published = data.state.items.find((entry) => entry.data.kind === "workflow")
  if (!published) throw new Error("Missing workflow for the prepared conversation")
  await expect(page.locator('[data-component="prompt-input"]')).toContainText("canvas_workflow_run")
  await expect(page.locator('[data-component="prompt-input"]')).toContainText(published.id)
  await expect(page.locator('[data-component="prompt-input"]')).toContainText(published.revision)
  await expect(page.locator('[data-component="prompt-input"]')).toContainText(/mode[：:]\s*published/)
  await expect(page.locator('[data-component="prompt-input"]')).toContainText("Review the latest release notes")
  expect(data.errors).toEqual([])
})

test("the workflow node picker aligns icons and names in both tabs", async ({ page }, info) => {
  test.setTimeout(150_000)
  await page.setViewportSize({ width: 1440, height: 900 })
  const data = await setup(page)
  await page.locator('[data-action="activity-workflows"]').click()
  const view = page.locator('.wb-page[data-page="workflows"]')
  await view.locator(".wb-item").click()
  const palette = view.locator(".wb-node-palette")
  const search = palette.getByRole("textbox", { name: "Search nodes" })
  const add = view.locator(".wb-toolgroup-add").getByRole("button", { name: "Add node", exact: true })
  const rows = palette.locator(".wb-palette-item")
  const columns = () => rows.evaluateAll((items) => items.map((row) => {
    const left = row.getBoundingClientRect().left
    const icon = row.querySelector(".wb-node-symbol")!.getBoundingClientRect()
    const name = row.lastElementChild!.getBoundingClientRect()
    return { icon: icon.left - left, name: name.left - left, iconWidth: icon.width }
  }))
  await add.click()
  await expect(search).toBeFocused()
  await expect(palette.getByRole("button", { name: "LLM", exact: true })).toBeVisible()
  const nodeColumns = await columns()
  expect(nodeColumns.length).toBeGreaterThan(6)
  expect(nodeColumns[0]).toEqual({ icon: 8, name: 40, iconWidth: 23 })
  expect(nodeColumns.every((row) => row.icon === 8 && row.name === 40 && row.iconWidth === 23)).toBe(true)
  await palette.screenshot({ path: info.outputPath("node-picker.png") })

  await palette.getByRole("button", { name: "Tools", exact: true }).click()
  await expect(palette.getByRole("button", { name: "Tools", exact: true })).toHaveAttribute("aria-pressed", "true")
  await search.fill("workspace")
  await expect(rows).toHaveText(["Read workspace", "Write workspace"])
  expect(await columns()).toEqual(nodeColumns.slice(0, 2))

  await page.setViewportSize({ width: 840, height: 700 })
  await search.press("Escape")
  await expect(palette).toBeHidden()
  await add.click()
  await search.fill("conditional")
  await expect(rows).toHaveText(["Conditional branch"])
  expect(await columns()).toEqual(nodeColumns.slice(0, 1))
  await rows.first().press("Enter")
  await expect(palette).toBeHidden()
  await expect(view.locator('.wb-node[data-kind="condition"]')).toHaveCount(1)
  expect(data.errors).toEqual([])
})

test("deployments with a saved Loop scope can edit, connect, delete and undo inside the same canvas", async ({ page }, info) => {
  test.setTimeout(180_000)
  await page.setViewportSize({ width: 1440, height: 900 })
  const data = await setup(page)
  const saved = () => {
    const workflow = data.state.items.find((item) => item.data.kind === "workflow")?.data
    if (workflow?.kind !== "workflow") throw new Error("Missing workflow fixture")
    return workflow
  }
  const root = saved()
  const loop = root.nodes.find((node) => node.id === "n_review")!
  const inner = {
    nodes: [
      { ...loop, id: "n_loop_start", kind: "start" as const, title: "Loop start", prompt: "", x: 72, y: 100 },
      { ...loop, id: "n_loop_template", kind: "template" as const, title: "Loop template", prompt: "{{task}}", x: 400, y: 100 },
      { ...loop, id: "n_loop_output", kind: "output" as const, title: "Loop output", prompt: "", x: 728, y: 100 },
    ],
    edges: [{ source: "n_loop_start", target: "n_loop_output" }],
  }
  Object.assign(loop, { kind: "loop", config: { count: 3 }, prompt: "" })
  Object.assign(root, { scopes: { [loop.id]: inner } })
  await page.locator('[data-action="activity-workflows"]').click()
  const view = page.locator('.wb-page[data-page="workflows"]')
  await view.locator(".wb-item").click()
  const canvas = view.getByLabel("Workflow canvas", { exact: true })
  const nested = canvas.locator('[data-loop-scope="n_review"]')
  const template = nested.locator('[data-node-id="n_loop_template"]')
  const templateBody = template.getByRole("button", { name: "Loop template", exact: true })
  const rootOutput = canvas.locator('[data-node-id="n_output"]')
  const fit = view.getByRole("button", { name: "Fit to canvas", exact: true })
  await expect(template).toBeVisible()
  await fit.click()
  await expect(nested.locator('[data-add-loop-node="n_review"]')).toBeVisible()
  await expect(view.locator(".wb-flow-crumb")).toHaveCount(0)
  const [loopBox, outputBox] = await Promise.all([nested.boundingBox(), rootOutput.boundingBox()])
  expect(outputBox!.x).toBeGreaterThan(loopBox!.x + loopBox!.width)

  await templateBody.click()
  await templateBody.press("ArrowDown")
  const local = () => saved().scopes?.n_review
  await expect.poll(() => local()?.nodes.find((node) => node.id === "n_loop_template")?.y).toBe(120)
  await fit.click()
  const output = template.locator(":scope > .wb-port-out")
  await output.click()
  await nested.locator('[data-input-node="n_loop_output"]').click()
  const connection = { source: "n_loop_template", target: "n_loop_output" }
  await expect.poll(() => local()?.edges).toContainEqual(connection)

  await fit.click()
  await output.click()
  await rootOutput.locator(":scope > .wb-port-in").click()
  await expect(nested.getByRole("button", { name: "Loop template → Loop output", exact: true })).toHaveCount(1)
  expect(saved().edges.some((edge) => edge.source === connection.source || edge.target === connection.source)).toBe(false)
  await fit.click()
  await templateBody.click()
  await templateBody.press("Delete")
  await expect(template).toHaveCount(0)
  await expect(rootOutput).toBeVisible()
  await view.getByRole("button", { name: "Undo", exact: true }).click()
  await expect(template).toBeVisible()
  await expect(nested.getByRole("button", { name: "Loop template → Loop output", exact: true })).toHaveCount(1)
  await expect.poll(() => local()?.edges).toContainEqual(connection)
  expect(data.errors).toEqual([])
  await fit.click()
  await page.screenshot({ path: info.outputPath("inline-loop.png"), animations: "disabled" })
})

test("the canvas pans a fitting graph, zooms at the mouse, and routes shortcuts to the active surface", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const data = await setup(page)
  await page.locator('[data-action="activity-workflows"]').click()
  const view = page.locator('.wb-page[data-page="workflows"]')
  await view.locator(".wb-item").click()
  const button = (name: string) => view.getByRole("button", { name, exact: true })
  const canvas = view.getByLabel("Workflow canvas", { exact: true })
  const first = view.locator('[data-node-id="n_start"]')
  const second = view.locator('[data-node-id="n_review"]')
  const box = async (locator: ReturnType<Page["locator"]>) => {
    const result = await locator.boundingBox()
    if (!result) throw new Error("Missing canvas geometry")
    return result
  }
  const drag = async (from: { x: number; y: number }, dx: number, dy: number) => {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(from.x + dx, from.y + dy, { steps: 8 })
    await page.mouse.up()
  }
  await button("Fit to canvas").click()
  const viewport = await box(canvas)
  const start = await box(first)
  await button("Hand mode").click()
  await expect(button("Hand mode")).toHaveAttribute("aria-pressed", "true")
  await drag({ x: viewport.x + 70, y: viewport.y + 70 }, 75, 46)
  expect((await box(first)).x - start.x).toBeCloseTo(75, 0)
  expect((await box(first)).y - start.y).toBeCloseTo(46, 0)
  expect(data.state.saves).toHaveLength(0)
  await page.keyboard.press("v")
  await expect(button("Pointer mode")).toHaveAttribute("aria-pressed", "true")
  await page.keyboard.down("Space")
  await expect(canvas).toHaveAttribute("data-tool", "pan")
  await drag({ x: viewport.x + 70, y: viewport.y + 70 }, -23, 17)
  await page.keyboard.up("Space")
  await expect(canvas).toHaveAttribute("data-tool", "select")

  for (const mode of ["Pointer mode", "Hand mode"]) {
    await button(mode).click()
    await button("Fit to canvas").click()
    const node = await box(first)
    const anchor = { x: node.x + node.width / 2, y: node.y + node.height / 2 }
    await page.mouse.move(anchor.x, anchor.y)
    await page.mouse.wheel(0, -140)
    await expect.poll(async () => (await box(first)).width).toBeGreaterThan(node.width)
    const zoomed = await box(first)
    expect(zoomed.x + zoomed.width / 2).toBeCloseTo(anchor.x, 0)
    expect(zoomed.y + zoomed.height / 2).toBeCloseTo(anchor.y, 0)
  }
  await page.screenshot({ path: info.outputPath("workflow-hand-mode.png"), animations: "disabled" })
  await page.keyboard.press("v")
  await button("Fit to canvas").click()
  const left = await box(first)
  const middle = await box(second)
  await drag({ x: left.x - 13, y: left.y - 16 }, middle.x + middle.width - left.x + 18, middle.height + 39)
  await expect(first).toHaveAttribute("data-selected", "true")
  await expect(second).toHaveAttribute("data-selected", "true")
  await page.screenshot({ path: info.outputPath("workflow-pointer-mode.png"), animations: "disabled" })
  await page.keyboard.press("Control+c")
  await page.keyboard.press("Control+v")
  await expect(view.locator(".wb-node")).toHaveCount(4)
  await page.keyboard.press("Delete")
  await expect(view.locator(".wb-node")).toHaveCount(3)
  await page.keyboard.press("Control+z")
  await expect(view.locator(".wb-node")).toHaveCount(4)
  await page.keyboard.press("Control+Shift+z")
  await expect(view.locator(".wb-node")).toHaveCount(3)
  await view.getByRole("button", { name: "Start → Review", exact: true }).focus()
  await page.keyboard.press("Delete")
  await expect(view.locator(".wb-edge-line")).toHaveCount(1)
  await page.keyboard.press("Control+z")
  await expect(view.locator(".wb-edge-line")).toHaveCount(2)
  await button("Fit to canvas").click()
  await button("Review").click()
  const prompt = view.getByLabel("User prompt", { exact: true })
  await prompt.fill("")
  await prompt.pressSequentially("vh")
  await expect(prompt).toHaveValue("vh")
  await prompt.press("Backspace")
  await expect(prompt).toHaveValue("v")
  await expect(button("Pointer mode")).toHaveAttribute("aria-pressed", "true")
  await expect(view.locator(".wb-node")).toHaveCount(3)
  await prompt.press("Control+s")
  await expect.poll(() => data.state.saves.length).toBeGreaterThan(0)
  await button("Cancel").click()
  await canvas.focus()
  await page.keyboard.press("Alt+r")
  const run = view.getByRole("region", { name: "Test run", exact: true })
  await expect(run).toBeVisible()
  await run.getByRole("textbox").focus()
  await page.keyboard.press("Escape")
  await expect(run).toBeHidden()
  await button("API access").click()
  await page.keyboard.press("Alt+r")
  await expect(run).toHaveCount(0)
  expect(data.errors).toEqual([])
})

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`switching home from a workspace respects reduced motion: ${reducedMotion}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion })
    await setup(page)
    const layout = page.locator('[data-component="web-layout"]')
    await page.locator('[data-action="activity-workflows"]').click()
    await expect(layout).toHaveAttribute("data-application-page", "true")
    await layout.evaluate((element) => {
      const observer = new MutationObserver(() => {
        if (element.getAttribute("data-application-page") !== "false") return
        observer.disconnect()
        const motion = element.querySelector(".web-conversation-surface")?.getAnimations().length ?? 0
        element.setAttribute("data-home-animations", String(motion))
      })
      observer.observe(element, { attributes: true, attributeFilter: ["data-application-page"] })
    })
    await page.locator('[data-action="activity-home"]').click()
    await expect(layout).toHaveAttribute("data-application-page", "false")
    await expect(layout).toHaveAttribute("data-home-animations", reducedMotion === "reduce" ? "0" : "1")
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  })
}

test("work experience can import real memory, be reviewed and saved without changing auto-memory settings", async ({
  page,
}, info) => {
  const data = await setup(page)
  await page.locator('[data-action="activity-experience"]').click()
  const view = page.locator('.wb-page[data-page="experience"]')
  await expect(view.locator(".wb-item")).toContainText("Check the delivered file")
  await view.getByRole("button", { name: "Organize existing memory", exact: false }).click()
  const modal = page.getByRole("dialog", { name: "Existing memory", exact: true })
  await modal.getByRole("button", { name: "Auto-memory", exact: false }).click()
  await modal.getByRole("button", { name: "delivery.md", exact: true }).click()
  await expect(modal).toBeHidden()
  await expect(view.getByLabel("How to do it", { exact: true })).toHaveValue(/Always open and inspect/)
  await view.getByLabel("When to use it", { exact: true }).fill("Before sharing generated documents")
  await view
    .getByLabel("Exceptions and limits", { exact: true })
    .fill("Source code needs its own test and review process")
  await view.getByRole("combobox").selectOption("ready")
  await view.getByRole("button", { name: "Save", exact: true }).click()
  await expect(view.locator(".wb-detail-toolbar [role=status]")).toHaveText("Saved")
  expect(data.state.saves.at(-1)?.data.kind).toBe("experience")
  expect(data.state.saves.at(-1)?.data).toMatchObject({ status: "ready", source: "C:/memory/delivery.md" })
  await page.screenshot({ path: info.outputPath("workspace-experience-editor.png") })
  expect(data.errors).toEqual([])
})

for (const width of [1440, 768, 390])
  test(`workspace pages fill the main area, filter correctly and fit ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 960 })
    const data = await setup(page)
    for (const section of ["library", "workflows", "experience"]) {
      await page.locator(`[data-action="activity-${section}"]`).click()
      await page.setViewportSize({ width, height: 960 })
      const view = page.locator(`.wb-page[data-page="${section}"]`)
      await expect(view).toBeVisible()
      await expect(page.locator(`[data-action="activity-${section}"]`)).toHaveAttribute("aria-pressed", "true")
      expect(await view.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
      await page.screenshot({ path: info.outputPath(`workspace-${section}-${width}.png`) })
      await view.getByRole("searchbox").fill("NoSuchWorkspaceItem")
      await expect(view.getByRole("heading", { name: "No matching items", exact: true })).toBeVisible()
      await page.setViewportSize({ width: 1440, height: 960 })
    }
    expect(data.errors).toEqual([])
  })

test("canvas draft tests keep an independent panel and reopen the archived graph", async ({ page }, info) => {
  const { state, errors } = await setup(page)
  const item = state.items.find((entry) => entry.data.kind === "workflow")!
  if (item.data.kind !== "workflow") throw new Error("Workflow fixture is missing")
  const snapshot = {
    ...item.data,
    nodes: item.data.nodes.map((node) => node.id === "n_review" ? { ...node, title: "Previously tested review" } : node),
  }
  const draft = {
    runId: "test-run", canvas: { itemID: item.id, revision: "archived-revision", mode: "draft" },
    workflowName: item.data.name, status: "completed", startedAt: Date.now(), updatedAt: Date.now(),
    phases: [], declaredPhases: [], currentPhase: null, agents: [], agentCount: 0, returnValue: { result: "archived output" },
    nodeTrace: [{ scope: "root", node: "n_review", kind: "agent", title: "Previously tested review", status: "completed", time: Date.now(),
      startedAt: Date.now() - 150, input: '{"task":"archived input"}', output: '"archived output"' }],
  }
  const api = { ...draft, runId: "api-run", canvas: { ...draft.canvas, mode: "published" } }
  await page.route((url) => url.pathname.endsWith("/workflow/runs"), (route) => {
    const query = new URL(route.request().url()).searchParams
    return route.fulfill({
      json: query.has("runId")
        ? { runs: [draft, api].filter((run) => run.runId === query.get("runId")), ...(query.has("snapshot") ? { snapshot } : {}) }
        : { runs: [api, draft] },
    })
  })
  await page.locator('[data-action="activity-workflows"]').click()
  const view = page.locator('.wb-page[data-page="workflows"]')
  await view.locator(".wb-item").click()
  await view.getByRole("button", { name: "Review", exact: true }).click()
  const inspector = view.getByRole("complementary", { name: "Edit", exact: true })
  const title = inspector.locator("input").first()
  await expect(title).toHaveValue("Review")
  await title.fill("Review edited now")
  await view.getByRole("button", { name: "Run", exact: true }).click()
  const run = view.getByRole("region", { name: "Test run", exact: true })
  await expect(run.getByRole("tab", { name: "Input", exact: true })).toHaveAttribute("aria-selected", "true")
  await expect(run.getByRole("tab", { name: "Trace", exact: true })).toBeDisabled()
  const inspectorBounds = (await inspector.boundingBox())!
  const runBounds = (await run.boundingBox())!
  expect(inspectorBounds.x + inspectorBounds.width).toBeLessThanOrEqual(runBounds.x + 1)
  await run.getByRole("button", { name: "Close", exact: true }).click()
  await expect(inspector).toBeVisible()
  await expect(title).toHaveValue("Review edited now")
  await view.getByRole("button", { name: "Run history", exact: true }).click()
  const history = view.getByRole("region", { name: "Run history", exact: true })
  await expect(history.getByRole("listitem")).toHaveCount(1)
  await history.getByRole("button", { name: /Test run #1/ }).click()
  const graph = view.locator('.wb-flow-editor[data-read-only="true"]')
  await expect(graph.getByRole("button", { name: "Previously tested review", exact: true })).toBeVisible()
  await expect(graph.getByRole("button", { name: "Add node", exact: true })).toBeHidden()
  const detail = view.getByRole("complementary", { name: "Log details", exact: true })
  await detail.getByRole("tab", { name: "Input", exact: true }).click()
  await expect(detail.getByRole("tabpanel")).toContainText("archived input")
  await detail.getByRole("tab", { name: "Trace", exact: true }).click()
  await detail.getByRole("button", { name: /Previously tested review/ }).click()
  await expect(detail.getByRole("tabpanel")).toContainText("archived output")
  await page.screenshot({ path: info.outputPath("archived-canvas-run.png") })
  await view.getByRole("button", { name: "Return to editing", exact: true }).click()
  await expect(inspector).toBeVisible()
  await expect(title).toHaveValue("Review edited now")
  expect(errors).toEqual([])
})

test("personal workflows load once independently of unavailable projects and support retry", async ({ page }) => {
  const data = await setup(page)
  const failedDirectory = "D:/unavailable-workflow-project"
  const directories: string[] = []
  let unavailable = true
  await page.route((url) => url.pathname === "/project", (route) => route.fulfill({
    json: [fixture.project, { ...fixture.project, id: "unavailable-workflow-project", worktree: failedDirectory }],
  }))
  await page.route((url) => url.pathname === "/web/workbench" && url.searchParams.get("kind") === "workflow", (route) => {
    const directory = route.request().headers()["x-stodex-directory"] ?? new URL(route.request().url()).searchParams.get("directory") ?? ""
    directories.push(decodeURIComponent(directory))
    if (unavailable)
      return route.fulfill({ status: 503, json: { message: "Personal workflow storage is unavailable" } })
    return route.fallback()
  })
  await page.reload()
  await page.locator('[data-action="activity-workflows"]').click()
  const workspace = page.locator('.wb-page[data-page="workflows"]')
  const notice = workspace.getByRole("alert")
  await expect(notice).toContainText("Couldn’t load your workflows")
  await notice.getByText("View details", { exact: true }).click()
  await expect(notice.locator("details")).toContainText("Personal workflow storage is unavailable")
  await notice.getByRole("button", { name: "Retry", exact: true }).focus()
  unavailable = false
  await page.keyboard.press("Enter")
  await expect(notice).toHaveCount(0)
  await expect(workspace.locator(".wb-item").filter({ hasText: "Document review" }).first()).toBeVisible()
  expect(directories).not.toContain(failedDirectory)
  expect(data.errors).toEqual([])
})

test("service errors offer a working retry and do not present a fabricated empty library", async ({ page }) => {
  const data = await setup(page, true)
  await page.locator('[data-action="activity-library"]').click()
  const initialization = page.locator(".wb-page:not([data-page])")
  await expect(initialization.getByRole("alert")).toHaveText("Workspace unavailable")
  await expect(page.getByRole("heading", { name: "Nothing here yet", exact: true })).toHaveCount(0)
  const view = page.locator('.wb-page[data-page="library"]')
  const retry = initialization.getByRole("button", { name: "Retry", exact: true })
  const attempt = page.waitForResponse((response) => new URL(response.url()).pathname === "/web/workbench/library/initialize")
  await retry.click()
  expect((await attempt).status()).toBe(503)
  await retry.focus()
  data.state.fail = false
  await page.keyboard.press("Enter")
  const catalog = view.getByRole("table", { name: "Library", exact: true })
  await expect(catalog.getByRole("button", { name: "Project notes", exact: true })).toBeVisible()
  await expect(catalog.getByRole("button", { name: "Project report", exact: true })).toBeVisible()
  expect(data.errors).toEqual([])
})
