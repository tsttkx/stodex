import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"
import { dragColumn } from "../utils/resize"
import {
  assistantMessage,
  session,
  sessionID,
  textPart,
  toolPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

const change = {
  file: "src/layout.tsx",
  additions: 1,
  deletions: 1,
  status: "modified" as const,
  patch:
    "diff --git a/src/layout.tsx b/src/layout.tsx\n--- a/src/layout.tsx\n+++ b/src/layout.tsx\n@@ -1 +1 @@\n-export const layout = 'old'\n+export const layout = 'chat'\n",
}
const current = session({ title: "Review the conversation layout" })
const other = session({ id: "ses_chat_design_other", title: "Searchable project notes" })
const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`

test.use({ viewport: { width: 1440, height: 1000 } })

test("column boundaries resize both directions and retain widths through collapse and reload", async ({ page }) => {
  await setup(page)
  await page.locator(".web-change-summary").click()
  const navigation = page.getByRole("separator", { name: "Projects and sessions", exact: true })
  const chat = page.getByRole("separator", { name: "Review and files", exact: true })
  const panel = await page.locator('[data-component="session-panel"]').first().elementHandle()
  await dragColumn(page, navigation, -60)
  await expect(navigation).toHaveAttribute("aria-valuenow", "288")
  const before = Number(await chat.getAttribute("aria-valuenow"))
  await dragColumn(page, chat, -80)
  await expect(chat).toHaveAttribute("aria-valuenow", String(before - 80))
  await dragColumn(page, chat, 120)
  await expect(chat).toHaveAttribute("aria-valuenow", String(before + 40))
  expect(await panel!.evaluate((element) => element.isConnected)).toBe(true)
  await page.locator(".web-sidebar-heading").getByRole("button", { name: "Toggle sidebar", exact: true }).click()
  await expect(page.locator(".web-navigation")).toHaveCSS("width", "52px")
  await page.getByRole("button", { name: "Toggle menu", exact: true }).click()
  await expect(navigation).toHaveAttribute("aria-valuenow", "288")
  await page.reload()
  await expect(navigation).toHaveAttribute("aria-valuenow", "288")
  await expect(chat).toHaveAttribute("aria-valuenow", String(before + 40))
})

test("column limits remain draggable on a narrow desktop and restore saved widths after shrinking", async ({
  page,
}) => {
  await setup(page)
  await page.locator(".web-change-summary").click()
  const navigation = page.getByRole("separator", { name: "Projects and sessions", exact: true })
  const chat = page.getByRole("separator", { name: "Review and files", exact: true })
  await navigation.press("End")
  await expect(navigation).toHaveAttribute("aria-valuenow", "480")
  await chat.press("End")
  const saved = await chat.getAttribute("aria-valuenow")
  await page.setViewportSize({ width: 1100, height: 800 })
  await expect.poll(async () => Number(await navigation.getAttribute("aria-valuenow"))).toBeGreaterThan(430)
  await expect.poll(async () => Number(await navigation.getAttribute("aria-valuenow"))).toBeLessThanOrEqual(440)
  const before = Number(await chat.getAttribute("aria-valuenow"))
  await dragColumn(page, chat, -32)
  await expect(chat).toHaveAttribute("aria-valuenow", String(before - 32))
  await dragColumn(page, chat, 1000)
  await expect(chat).toHaveAttribute("aria-valuenow", (await chat.getAttribute("aria-valuemax"))!)
  await dragColumn(page, chat, -1000)
  await expect(chat).toHaveAttribute("aria-valuenow", (await chat.getAttribute("aria-valuemin"))!)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.setViewportSize({ width: 1440, height: 1000 })
  await expect(navigation).toHaveAttribute("aria-valuenow", "480")
  await chat.press("End")
  await expect(chat).toHaveAttribute("aria-valuenow", saved!)
  await page.setViewportSize({ width: 390, height: 800 })
  await expect(navigation).toHaveCount(0)
  await expect(chat).toHaveCount(0)
  await expect(page.locator('[data-component="session-composer"]')).toBeVisible()
})

async function setup(
  page: Page,
  commandDescription?: string,
  compact = false,
  shell = { output: "Typecheck passed", exit: 0 },
  longEdit = false,
  answer = true,
) {
  const state = { records: [current, other], fail: false, writes: [] as unknown[], searches: [] as string[] }
  await mockStodexServer(page.context(), {
    sessions: state.records,
    vcsDiff: [change],
    directory: current.directory,
    project: compact ? { ...fixture.project, vcs: undefined } : fixture.project,
    provider: fixture.provider,
    fileContent: (path) => ({ type: "text", content: `// ${path}\nexport const layout = 'chat'\n` }),
    pageMessages: () => ({
      items: [
        ...(compact
          ? [
              (() => {
                const message = userMessage()
                return { ...message, info: { ...message.info, summary: undefined } }
              })(),
            ]
          : [userMessage(undefined, { summary: { diffs: [change] } })]),
        assistantMessage([
          ...(compact
            ? [
                {
                  ...textPart("prt_restore", "RESTORED_INTERNAL_CONTEXT"),
                  synthetic: true,
                  metadata: { modelVisible: true, compactionAttachment: { type: "invoked_skills" } },
                },
                { id: "prt_compaction", type: "compaction" as const, auto: true },
              ]
            : []),
          textPart("prt_chat_00_note", "I will inspect the layout and adjust its interaction details."),
          toolPart(
            "prt_chat_01_read",
            "read",
            "completed",
            { filePath: "src/layout.tsx" },
            {
              output: "export const layout = 'chat'",
              metadata: { type: "text-page", offset: 1530, truncated: true, next: 1650 },
            },
          ),
          toolPart(
            "prt_chat_02_edit",
            "edit",
            "completed",
            { filePath: "src/layout.tsx", oldString: "old", newString: "chat" },
            { metadata: { filediff: change, diff: change.patch }, output: "Updated layout" },
          ),
          ...(compact
            ? [
                toolPart(
                  "prt_chat_02_patch",
                  "apply_patch",
                  "completed",
                  {},
                  {
                    metadata: {
                      files: [
                        change,
                        ...["b", "c", "d"].map((name) => ({
                          ...change,
                          file: `src/${name}.tsx`,
                          additions: longEdit && name === "d" ? 80 : 1,
                          deletions: longEdit && name === "d" ? 80 : 1,
                          patch:
                            longEdit && name === "d"
                              ? `--- a/src/d.tsx\n+++ b/src/d.tsx\n@@ -1,80 +1,80 @@\n${Array.from({ length: 80 }, (_, i) => `-old ${i}\n+new ${i}`).join("\n")}\n`
                              : change.patch.replaceAll("layout.tsx", `${name}.tsx`),
                        })),
                      ],
                    },
                    output: "Patched four files",
                  },
                ),
              ]
            : []),
          toolPart(
            "prt_chat_03_bash",
            "bash",
            "completed",
            { command: "bun typecheck", ...(commandDescription ? { description: commandDescription } : {}) },
            { output: shell.output, metadata: { exit: shell.exit } },
          ),
          ...(answer
            ? [
                textPart(
                  "prt_chat_99_answer",
                  "## Conversation layout\n\nThe final answer stays outside the process details.\n\n- Clear message hierarchy\n- Keyboard accessible actions\n\n```ts\nconst layout = 'chat'\n```",
                ),
              ]
            : []),
        ]),
      ],
    }),
  })
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) => {
      const search = new URL(route.request().url()).searchParams.get("search") || ""
      state.searches.push(search)
      return route.fulfill({
        json: state.records.filter(
          (record) => !record.time.archived && record.title.toLowerCase().includes(search.toLowerCase()),
        ),
      })
    },
  )
  await page.route(
    (url) => url.pathname.startsWith("/session/") && !url.pathname.slice(9).includes("/"),
    (route) => {
      if (route.request().method() !== "PATCH") return route.fallback()
      const body = route.request().postDataJSON()
      state.writes.push(body)
      if (state.fail) return route.fulfill({ status: 500, json: { message: "Save failed" } })
      const id = new URL(route.request().url()).pathname.split("/").at(-1)
      const record = state.records.find((item) => item.id === id)!
      const updated = { ...record, ...body, time: { ...record.time, ...body.time } }
      state.records = state.records.map((item) => (item.id === id ? updated : item))
      return route.fulfill({ json: updated })
    },
  )
  await page.context().addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({
        general: { newLayoutDesigns: true, editToolPartsExpanded: false, shellToolPartsExpanded: false },
      }),
    )
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  }, fixture.serverKey)
  await page.goto(href(sessionID))
  if ((page.viewportSize()?.width ?? 1440) >= 1024)
    await expect(page.locator('.web-session-sidebar [data-action="history-session-select"]')).toHaveCount(2)
  await expect(page.locator(".web-change-summary")).toBeVisible()
  return state
}

test("sidebar search stays in a dialog, filters on the server, and navigates with the keyboard", async ({ page }) => {
  const state = await setup(page)
  await page.locator(".web-sidebar-heading").getByRole("button", { name: "Search sessions", exact: true }).click()
  const dialog = page.getByRole("dialog")
  const input = dialog.getByRole("searchbox", { name: "Search sessions", exact: true })
  await expect(input).toBeFocused()
  await input.fill("Searchable")
  await expect(dialog.getByRole("link")).toHaveCount(1)
  await expect(dialog.getByRole("link")).toContainText(other.title)
  expect(state.searches).toContain("Searchable")
  await input.press("ArrowDown")
  await expect(dialog.getByRole("link")).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(page).toHaveURL(href(other.id))
  await expect(dialog).toHaveCount(0)
})

test("search handles empty results and Escape preserves the conversation", async ({ page }) => {
  await setup(page)
  await page.keyboard.press("Control+Shift+K")
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("searchbox").fill("no-such-conversation")
  await expect(dialog.getByRole("status")).toContainText("No sessions found")
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  await expect(page).toHaveURL(href(sessionID))
})

test("sidebar collapse is persisted and preserves the mounted conversation", async ({ page }) => {
  await setup(page)
  const panel = await page.locator('[data-component="session-panel"]').first().elementHandle()
  await page.locator(".web-sidebar-heading").getByRole("button", { name: "Toggle sidebar", exact: true }).click()
  await expect(page.locator(".web-session-sidebar")).toBeHidden()
  expect(await panel!.evaluate((element) => element.isConnected)).toBe(true)
  await page.reload()
  await expect(page.locator(".web-session-sidebar")).toBeHidden()
  await page.locator('[data-slot="titlebar-v2"] button[aria-expanded]').first().click()
  await expect(page.locator(".web-session-sidebar")).toBeVisible()
})

test("history rename and archive act on the selected row without switching to it", async ({ page }) => {
  const state = await setup(page)
  const row = page.locator(".web-history-row").filter({ hasText: other.title })
  await row.hover()
  await row.click({ button: "right" })
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("textbox", { name: "Rename" }).fill("Updated project notes")
  await dialog.getByRole("button", { name: "Save", exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator(".web-history-session").filter({ hasText: "Updated project notes" })).toBeVisible()
  await expect(page).toHaveURL(href(sessionID))
  const updated = page.locator(".web-history-row").filter({ hasText: "Updated project notes" })
  await updated.hover()
  await updated.getByRole("button", { name: "Archive", exact: true }).click()
  await expect(updated).toHaveCount(0)
  await expect(page).toHaveURL(href(sessionID))
  expect(state.writes).toHaveLength(2)
})

test("failed rename preserves the original title and allows retry", async ({ page }) => {
  const state = await setup(page)
  state.fail = true
  const row = page.locator(".web-history-row").filter({ hasText: other.title })
  await row.hover()
  await row.click({ button: "right" })
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("textbox").fill("Retry title")
  await dialog.getByRole("button", { name: "Save", exact: true }).click()
  await expect(dialog.getByRole("alert")).toBeVisible()
  await expect(row).toBeVisible()
  state.fail = false
  await dialog.getByRole("button", { name: "Save", exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator(".web-history-session").filter({ hasText: "Retry title" })).toBeVisible()
})

test("an explicit process disclosure choice survives execution state changes", async ({ page }) => {
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  await setup(page, undefined, false, undefined, false, false)
  await transport.waitForConnection()
  const process = page.locator(".assistant-process")
  const header = process.locator(".assistant-process-header")
  await header.click()
  await expect(header).toHaveAttribute("aria-expanded", "true")
  await transport.send({
    directory: current.directory,
    payload: { type: "session.status", properties: { sessionID, status: { type: "busy" } } },
  })
  await expect(process).toHaveAttribute("data-active", "true")
  await transport.send({
    directory: current.directory,
    payload: { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
  })
  await expect(process).toHaveAttribute("data-active", "false")
  await expect(header).toHaveAttribute("aria-expanded", "true")
  await header.click()
  await transport.send({
    directory: current.directory,
    payload: { type: "session.status", properties: { sessionID, status: { type: "busy" } } },
  })
  await expect(process).toHaveAttribute("data-active", "true")
  await expect(header).toHaveAttribute("aria-expanded", "false")
})

test("mobile history menus dismiss before the drawer and search returns to the conversation", async ({ page }) => {
  await setup(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('[data-slot="titlebar-v2"] button[aria-expanded]').first().click()
  const row = page.locator(".web-history-row").filter({ hasText: other.title })
  await row.click({ button: "right" })
  await expect(page.getByRole("menuitem", { name: "Rename", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("menu")).toHaveCount(0)
  await expect(page.locator(".web-navigation")).toBeVisible()
  await page.locator(".web-sidebar-heading").getByRole("button", { name: "Search sessions", exact: true }).click()
  await expect(page.locator(".web-navigation")).toBeHidden()
  await expect(page.getByRole("searchbox")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await expect(page).toHaveURL(href(sessionID))
})

for (const width of [1920, 390]) {
  test(`message hierarchy exposes keyboard disclosures and copy actions at ${width}px`, async ({ page }, info) => {
    await setup(page)
    await page.setViewportSize({ width, height: 1000 })
    const process = page.locator(".assistant-process")
    const header = process.locator(".assistant-process-header")
    const answer = page.locator('[data-component="text-part"]').filter({ hasText: "The final answer stays outside" })
    await expect(answer).toBeVisible()
    await expect(header).toHaveAttribute("aria-expanded", "false")
    const footer = page.locator(".web-response-footer")
    const copy = footer.getByRole("button", { name: "Copy response", exact: true })
    await footer.hover()
    await expect(copy).toBeVisible()
    await expect(footer.locator('[data-slot="text-part-copy-wrapper"]')).toHaveCSS("opacity", "1")
    await header.focus()
    await page.keyboard.press("Enter")
    const read = process.locator('[data-timeline-part-id="prt_chat_01_read"] > button')
    await read.focus()
    await page.keyboard.press("Enter")
    const id = await read.getAttribute("aria-controls")
    await expect(page.locator(`[id="${id}"] pre`)).toHaveText("export const layout = 'chat'")
    const hierarchy = await process.evaluate((element) => ({
      process: element.getBoundingClientRect().left,
      step: element.querySelector(".web-context-group")!.getBoundingClientRect().left,
      output: element.querySelector(".web-tool-output")!.getBoundingClientRect().left,
    }))
    expect(hierarchy.step).toBe(hierarchy.process)
    expect(hierarchy.output).toBe(hierarchy.step)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await header.click()
    await process.locator(".assistant-process-steps-outer").evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => undefined)))
    })
    await expect
      .poll(() =>
        process.locator(".assistant-process-steps-outer").evaluate((element) => element.getBoundingClientRect().height),
      )
      .toBeLessThan(8)
    await page.mouse.move(1, 1)
    await expect(page.locator('[data-component="assistant-avatar"]')).toHaveCount(0)
    await page.screenshot({ path: `.tmp/chat-reference-${width}.png`, fullPage: true })
    await info.attach("chat-design", { path: `.tmp/chat-reference-${width}.png`, contentType: "image/png" })
  })
}

test("history hover exposes the exact directory and running circles follow only their session", async ({ page }) => {
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  await setup(page)
  await transport.waitForConnection()
  const row = page.locator(".web-history-row").filter({ hasText: current.title })
  await row.locator("a").hover()
  const preview = page.locator('[data-component="web-history-preview"]')
  await expect(preview).toContainText(current.title)
  await expect(preview.locator("span[title]")).toHaveAttribute("title", current.directory)
  await page.mouse.move(500, 25)
  await expect(preview).toBeHidden()
  await transport.send({
    directory: current.directory,
    payload: { type: "session.status", properties: { sessionID, status: { type: "busy" } } },
  })
  await expect(row.locator(".web-running-ring")).toBeVisible()
  await expect(page.locator('[data-action="history-projects"] .web-running-ring')).toBeVisible()
  await expect(
    page.locator(".web-history-row").filter({ hasText: other.title }).locator(".web-running-ring"),
  ).toHaveCount(0)
  await transport.send({
    directory: current.directory,
    payload: { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
  })
  await expect(row.locator(".web-running-ring")).toHaveCount(0)
})

test("narration stays visible and edits open inline diffs or the matching review file", async ({ page }) => {
  await setup(page)
  const note = page.locator('[data-component="text-part"]').filter({ hasText: "I will inspect the layout" })
  await expect(note).toBeVisible()
  expect(await note.evaluate((element) => element.closest(".assistant-process"))).toBeNull()
  const header = page.locator(".assistant-process-header")
  await header.click()
  const edit = page.locator('[data-tool-part-id="prt_chat_02_edit"]')
  await edit.locator(".web-tool-row").click()
  await expect(edit.locator(".web-tool-detail")).toBeVisible()
  await expect(edit.locator('[data-component="file"][data-mode="diff"]')).toBeVisible()
  await page.screenshot({ path: ".tmp/chat-reference-inline.png", fullPage: true })
  await edit.locator(".web-tool-row").click()
  await expect(edit.locator(".web-tool-detail")).toBeHidden()
  const command = page.locator('[data-tool-part-id="prt_chat_03_bash"]')
  await command.locator(".web-tool-row").click()
  await expect(command.locator('[data-slot="bash-pre"]')).toContainText("Typecheck passed")
  await expect(command.locator(".web-shell-title")).toHaveText("Shell")
  await expect(command.locator(".web-shell-exit")).toHaveText("Exit code 0")
  await expect(command.locator('[data-slot="bash-copy"]')).toBeVisible()
  const copyBounds = (await command.locator('[data-slot="bash-copy"]').boundingBox())!
  const outputBounds = (await command.locator('[data-slot="bash-scroll"]').boundingBox())!
  expect(copyBounds.y + copyBounds.height).toBeLessThanOrEqual(outputBounds.y + 1)
  await command.locator('[data-slot="bash-copy"] button').click()
  await expect(command.locator('[data-slot="bash-copy"] button')).toHaveAttribute("aria-label", "Copied")
  await page.screenshot({ path: ".tmp/edit-layout-shell.png" })
  await command.locator(".web-tool-row").click()
  await edit.locator(".web-activity-file").click()
  await expect(page.getByRole("tab", { name: "layout.tsx", exact: true })).toHaveAttribute("data-selected", "")
  await page.locator(".web-change-summary").click()
  const review = page.locator('[data-component="web-review-panel"]')
  await expect(review).toBeVisible()
  const file = review.locator('.web-review-file[data-file="src/layout.tsx"]')
  await expect(file.locator(".web-review-file-toggle")).toHaveAttribute("aria-expanded", "true")
  await expect(file.locator('[data-slot="session-review-v2-file-name"]')).toHaveText("layout.tsx")
  await file.locator(".web-review-file-toggle").click()
  await expect(file.locator(".web-review-detail")).toHaveCount(0)
  await file.locator(".web-review-file-toggle").click()
  await expect(file.locator(".web-review-detail")).toBeVisible()
  await expect(file.locator('[data-component="file"][data-mode="diff"]')).toBeVisible()
  await expect(file.locator('[data-slot="session-review-v2-diff-scroll"]')).toHaveCSS("overflow-y", "auto")
  await page.locator(".web-sidebar-heading").getByRole("button", { name: "Toggle sidebar", exact: true }).click()
  await expect(page.getByRole("heading", { name: "Conversation layout", exact: true })).toBeVisible()
  await page.screenshot({ path: ".tmp/chat-reference-review.png", fullPage: true })
  await page.locator(".web-change-summary").click()
  await expect(page.getByRole("button", { name: "Change scope", exact: true })).toHaveText("Last turn")
})

test("Web changes scope menu reads staged, unstaged and commit history without replacing the conversation", async ({
  page,
}) => {
  await setup(page)
  const requests: string[] = []
  const sha = "a".repeat(40)
  await page.route("**/vcs/review?*", (route) => {
    const url = new URL(route.request().url())
    const mode = url.searchParams.get("mode")!
    requests.push(mode)
    return route.fulfill({
      json:
        mode === "history"
          ? { diffs: [], commits: [{ id: sha, title: "fix layout spacing", timestamp: 1700000000000 }], more: false }
          : { diffs: [{ ...change, file: `${mode}.tsx` }], commits: [], more: false },
    })
  })
  await page.locator(".web-change-summary").click()
  const review = page.locator('[data-component="web-review-panel"]')
  const scope = review.getByRole("button", { name: "Change scope", exact: true })
  for (const mode of ["Unstaged", "Staged", "Uncommitted", "Last turn", "Branch"]) {
    await scope.click()
    await page.getByRole("menuitem", { name: mode, exact: true }).click()
    await expect(scope).toHaveText(mode)
    if (["Unstaged", "Staged"].includes(mode))
      await expect(review.locator(".web-review-file-toggle")).toContainText(`${mode.toLowerCase()}.tsx`)
  }
  await scope.click()
  await page.getByRole("menuitem", { name: "Committed", exact: true }).hover()
  await page.getByRole("menuitem", { name: /fix layout spacing/ }).click()
  await expect(scope).toHaveText("aaaaaaa")
  await expect(review.locator(".web-review-file-toggle")).toContainText("commit.tsx")
  await review.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect.poll(() => requests.filter((mode) => mode === "commit").length).toBe(2)
  await review.getByRole("button", { name: "Open file in a tab: commit.tsx", exact: true }).click()
  await expect(page.getByRole("tab", { name: "commit.tsx", exact: true })).toHaveAttribute("data-selected", "")
  await page.getByRole("tab", { name: /^Changes/ }).click()
  await expect(scope).toHaveText("aaaaaaa")
  await expect(review.locator(".web-review-file-toggle")).toContainText("commit.tsx")
  await expect(page).toHaveURL(href(sessionID))
  expect(requests).toEqual(expect.arrayContaining(["staged", "unstaged", "history", "commit"]))
  await page.screenshot({ path: ".tmp/web-luna-acceptance/review-scopes-fixture.png" })
})

test("Web changes toolbar filters, sorts, collapses and copies real displayed diffs", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await setup(page)
  await page.route("**/vcs/review?*", (route) =>
    route.fulfill({ json: { diffs: [change, { ...change, file: "src/a.ts" }], commits: [], more: false } }),
  )
  await page.locator(".web-change-summary").click()
  const review = page.locator('[data-component="web-review-panel"]')
  await review.getByRole("button", { name: "Change scope", exact: true }).click()
  await page.getByRole("menuitem", { name: "Unstaged", exact: true }).click()
  const rows = review.locator(".web-review-file")
  await expect(rows).toHaveCount(2)
  await expect(rows.first()).toHaveAttribute("data-file", "src/a.ts")
  await review.getByRole("button", { name: "More options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Reverse file order", exact: true }).click()
  await expect(rows.first()).toHaveAttribute("data-file", change.file)
  await review.getByRole("button", { name: "Go to file", exact: true }).click()
  await review.getByRole("searchbox").fill("layout")
  await expect(rows).toHaveCount(1)
  await review.getByRole("button", { name: "Expand all diffs", exact: true }).click()
  await expect(rows.locator(".web-review-detail")).toBeVisible()
  await review.getByRole("button", { name: "Collapse all diffs", exact: true }).click()
  await expect(rows.locator(".web-review-detail")).toHaveCount(0)
  const openTab = rows.getByRole("button", { name: `Open file in a tab: ${change.file}`, exact: true })
  await openTab.hover()
  await expect(page.getByRole("tooltip")).toHaveText("Open file in a tab")
  await expect(rows.getByRole("link", { name: `Open in editor: ${change.file}`, exact: true })).toHaveCount(0)
  await rows.getByRole("button", { name: `More options: ${change.file}`, exact: true }).click()
  await expect(page.getByRole("menuitem", { name: "Open in editor", exact: true })).toHaveAttribute("href", /^vscode:\/\/file\/.*\/src\/layout.tsx$/)
  await expect(page.getByRole("menuitem")).toHaveText(["Open in editor", "Copy path", "Open file in a tab", "Expand file"])
  await page.getByRole("menuitem", { name: "Copy path", exact: true }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(change.file)
  await rows.getByRole("button", { name: `More options: ${change.file}`, exact: true }).click()
  await page.getByRole("menuitem", { name: "Expand file", exact: true }).click()
  await expect(rows.locator(".web-review-file-toggle")).toHaveAttribute("aria-expanded", "true")
  await expect(rows.locator("diffs-container")).toContainText("export const layout")
  await rows.getByRole("button", { name: `More options: ${change.file}`, exact: true }).click()
  await page.getByRole("menuitem", { name: "Open file in a tab", exact: true }).click()
  await expect(page.getByRole("tab", { name: "layout.tsx", exact: true })).toHaveAttribute("data-selected", "")
  await page.getByRole("tab", { name: /^Changes/ }).click()
  await review.getByRole("button", { name: "More options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Copy all diffs", exact: true }).click()
  await expect
    .poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replaceAll("\r\n", "\n")))
    .toBe([change.patch, change.patch].join("\n"))
})

test("review scrollbar keeps every file name, line count and action in the same column", async ({ page }) => {
  await setup(page)
  const changes = [5, 7, 158].map((count, index) => {
    const file = `notes-${index}.md`
    return {
      file, additions: count, deletions: 0, status: "added",
      patch: [`diff --git a/${file} b/${file}`, "--- /dev/null", `+++ b/${file}`, `@@ -0,0 +1,${count} @@`,
        ...Array.from({ length: count }, (_, line) => `+Paragraph ${line + 1}`), ""].join("\n"),
    }
  })
  await page.route("**/vcs/review?*", route => route.fulfill({ json: { diffs: changes, commits: [], more: false } }))
  await page.locator(".web-change-summary").click()
  const review = page.locator('[data-component="web-review-panel"]')
  await review.getByRole("button", { name: "Change scope", exact: true }).click()
  await page.getByRole("menuitem", { name: "Unstaged", exact: true }).click()
  const list = review.locator(".web-review-files")
  const rows = list.locator(".web-review-file-heading")
  await expect(rows).toHaveCount(3)
  const toggle = rows.last().locator(".web-review-file-toggle")
  const overflow = () => list.evaluate(el => el.scrollHeight > el.clientHeight)
  const columns = () => rows.evaluateAll(elements => elements.flatMap(el =>
    [".web-review-path strong", '[data-slot="diff-changes-additions"]', '[data-slot="diff-changes-deletions"]',
      'button[aria-label^="Open file in a tab"]', ".web-review-file-menu"].map(selector =>
      el.querySelector(selector)!.getBoundingClientRect().right - el.getBoundingClientRect().left)))
  for (const width of [1440, 1180]) {
    await page.setViewportSize({ width, height: 720 })
    await expect.poll(overflow).toBe(false)
    const before = await columns()
    for (let i = 0; i < 3; i++) {
      await toggle.click()
      await expect.poll(overflow).toBe(true)
      expect(await columns()).toEqual(before)
      await toggle.click()
      await expect.poll(overflow).toBe(false)
      expect(await columns()).toEqual(before)
    }
  }
})

test("review toolbar refresh, diff layout and file browser perform visible actions", async ({ page }) => {
  await setup(page)
  let requests = 0
  await page.route("**/vcs/review?*", async (route) => {
    requests++
    await new Promise((resolve) => setTimeout(resolve, 150))
    await route.fulfill({ json: { diffs: [{ ...change, additions: requests }], commits: [], more: false } })
  })
  await page.locator(".web-change-summary").click()
  const review = page.locator('[data-component="web-review-panel"]')
  await review.getByRole("button", { name: "Change scope", exact: true }).click()
  await page.getByRole("menuitem", { name: "Unstaged", exact: true }).click()
  await expect(review.locator(".web-review-file")).toHaveCount(1)
  await expect(review.getByRole("button", { name: "Expand all diffs", exact: true })).toBeEnabled()
  await review.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect(review.getByRole("status")).toHaveText("Refreshed")
  await expect.poll(() => requests).toBe(2)
  await expect(review.locator(".web-review-file")).toContainText("+2")
  await review.getByRole("button", { name: "Expand all diffs", exact: true }).click()
  await expect(review.locator('diffs-container [data-diff-type="single"]')).toBeVisible()
  const addition = review.locator('diffs-container [data-line][data-line-type="change-addition"]').first()
  const deletion = review.locator('diffs-container [data-line][data-line-type="change-deletion"]').first()
  await expect(addition).toBeVisible()
  expect(await addition.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(
    await deletion.evaluate((el) => getComputedStyle(el).backgroundColor),
  )
  await page.screenshot({ path: ".tmp/toolbar-contrast-unified.png" })
  await review.getByRole("button", { name: "Automatic diff view: switch to unified diff", exact: true }).click()
  await review.getByRole("button", { name: "Switch to split diff view", exact: true }).click()
  await expect(review.locator('diffs-container [data-diff-type="split"]')).toBeVisible()
  await expect(review.getByRole("button", { name: "Switch diff view to automatic layout", exact: true })).toHaveAttribute(
    "data-diff-layout",
    "split",
  )
  await review.getByRole("button", { name: "Show files", exact: true }).click()
  await expect(page.getByRole("tab", { name: "Open file", exact: true })).toHaveCount(0)
  await expect(page.getByRole("tab", { name: /^Changes/ })).toHaveAttribute("data-selected", "")
  const tree = review.locator(".web-review-tree")
  await expect(tree).toBeVisible()
  await expect(tree.getByRole("button", { name: /layout.tsx/ })).toContainText("+2")
  await tree.getByRole("button", { name: /layout.tsx/ }).click()
  await expect(review.locator(".web-review-detail")).toBeVisible()
  await review.getByRole("button", { name: "Show files", exact: true }).click()
  await expect(tree).toHaveCount(0)
  await expect(review.locator(".web-review-detail")).toBeVisible()
})

test("review file tree filters and locates changed files within the current review scope", async ({ page }) => {
  await setup(page)
  await page.route("**/vcs/review?*", (route) => {
    const staged = new URL(route.request().url()).searchParams.get("mode") === "staged"
    return route.fulfill({
      json: {
        diffs: staged
          ? []
          : Array.from({ length: 120 }, (_, index) => ({
              ...change,
              file: `src/group-${Math.floor(index / 10)}/${String(index).padStart(3, "0")}.ts`,
            })),
        commits: [],
        more: false,
      },
    })
  })
  await page.locator(".web-change-summary").click()
  const review = page.locator('[data-component="web-review-panel"]')
  const scope = review.getByRole("button", { name: "Change scope", exact: true })
  await scope.click()
  await page.getByRole("menuitem", { name: "Unstaged", exact: true }).click()
  const toggle = review.getByRole("button", { name: "Show files", exact: true })
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
  const tree = review.locator(".web-review-tree")
  const filter = tree.getByRole("searchbox")
  await filter.fill("119")
  const entry = tree.getByRole("button", { name: /119.ts/ })
  await expect(entry).toContainText("+1")
  await expect(tree.getByRole("button", { name: /118.ts/ })).toHaveCount(0)
  await entry.click()
  await expect(review.locator('.web-review-file[data-file="src/group-11/119.ts"] .web-review-detail')).toBeVisible()
  await filter.fill("")
  // Selecting the same path again must locate a row even after the diff list becomes virtualized.
  await tree.locator(".scroll-view__viewport").evaluate((element) => {
    element.scrollTop = element.clientHeight
  })
  await expect(entry).toBeVisible()
  await review.locator(".web-review-files").evaluate((element) => {
    element.scrollTop = 0
  })
  await entry.press("Enter")
  const selected = review.locator('.web-review-file[data-file="src/group-11/119.ts"]')
  await expect(selected).toBeInViewport()
  await expect(entry).toHaveAttribute("data-selected", "")
  await expect(page.getByRole("tab", { name: "Open file", exact: true })).toHaveCount(0)
  await expect(page.getByRole("tab", { name: /^Changes/ })).toHaveAttribute("data-selected", "")
  const body = await review.locator(".web-review-files").boundingBox()
  const sidebar = await tree.boundingBox()
  expect(sidebar!.x).toBeGreaterThanOrEqual(body!.x + body!.width - 1)
  await scope.click()
  await page.getByRole("menuitem", { name: "Last turn", exact: true }).click()
  await expect(tree.getByRole("button", { name: /layout.tsx/ })).toBeVisible()
  await expect(tree.getByRole("button", { name: /119.ts/ })).toHaveCount(0)
  await tree.getByRole("button", { name: "src", exact: true }).click()
  await expect(tree.getByRole("button", { name: /layout.tsx/ })).toHaveCount(0)
  await tree.getByRole("button", { name: "src", exact: true }).click()
  await expect(tree.getByRole("button", { name: /layout.tsx/ })).toBeVisible()
  await scope.click()
  await page.getByRole("menuitem", { name: "Staged", exact: true }).click()
  await expect(tree.locator('[data-slot="file-tree-v2-row"]')).toHaveCount(0)
  await toggle.click()
  await expect(tree).toHaveCount(0)
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
})

test("multi-file edits have independent one-click diffs, accurate counts and bounded scrolling", async ({ page }) => {
  await setup(page, undefined, true, undefined, true)
  const header = page.locator(".assistant-process-header")
  await expect(header).toContainText("Edited 4 files")
  await header.click()
  const patch = page.locator('[data-tool-part-id="prt_chat_02_patch"]')
  await expect(patch.locator("[data-edit-file]")).toHaveCount(4)
  await expect(page.locator("[data-edit-file]")).toHaveCount(5)
  await expect(patch.locator(".web-tool-detail")).toHaveCount(0)
  const first = patch.locator('[data-edit-file="src/layout.tsx"]')
  await first.locator(".web-tool-row").click()
  await expect(first.locator('diffs-container [data-line][data-line-type="change-addition"]')).toContainText("chat")
  await expect(patch.locator('[data-slot="accordion-trigger"]')).toHaveCount(0)
  const long = patch.locator('[data-edit-file="src/d.tsx"]')
  await long.locator(".web-tool-row").click()
  await expect(first.locator(".web-tool-row")).toHaveAttribute("aria-expanded", "true")
  await expect(long.locator("diffs-container pre")).toContainText("new 79")
  const scroll = long.locator(".web-edit-diff-scroll")
  expect((await scroll.boundingBox())!.height).toBeLessThanOrEqual(240)
  expect(await scroll.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
  await scroll.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  expect(await scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  expect((await page.locator(".assistant-process-steps").boundingBox())!.height).toBeLessThanOrEqual(360)
  for (const step of await page.locator(".assistant-process-step").all())
    expect(await step.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: ".tmp/individual-edit-scroll.png" })
  await first.locator(".web-tool-row").click()
  await expect(first.locator(".web-tool-detail")).toHaveCount(0)
  await expect(long.locator(".web-tool-row")).toHaveAttribute("aria-expanded", "true")
})

test("read pagination is a joined footer rather than a second JSON block", async ({ page }) => {
  await setup(page)
  await page.locator(".assistant-process-header").click()
  const read = page.locator('[data-timeline-part-id="prt_chat_01_read"]')
  await read.locator(".web-tool-row").click()
  await expect(read.locator(".web-tool-output pre")).toHaveCount(1)
  await expect(read.locator(".web-read-pagination")).toContainText("Next offset 1650")
  await expect(read.locator(".web-read-pagination")).not.toContainText('"truncated"')
  // Both edges must come from the same animation frame during disclosure.
  const gap = await read.locator(".web-tool-output").evaluate((element) => {
    const body = element.querySelector("pre")!.getBoundingClientRect()
    const footer = element.querySelector(".web-read-pagination")!.getBoundingClientRect()
    return Math.abs(body.bottom - footer.top)
  })
  expect(gap).toBeLessThanOrEqual(1)
  await page.screenshot({ path: ".tmp/read-joined-footer.png" })
})

test("Web changes reports failed scope queries instead of showing a clean workspace", async ({ page }) => {
  await setup(page)
  await page.route("**/vcs/review?*", (route) =>
    route.fulfill({ status: 500, json: { message: "Git review unavailable" } }),
  )
  await page.locator(".web-change-summary").click()
  const review = page.locator('[data-component="web-review-panel"]')
  await review.getByRole("button", { name: "Change scope", exact: true }).click()
  await page.getByRole("menuitem", { name: "Staged", exact: true }).click()
  await expect(review.getByRole("alert")).toBeVisible()
  await expect(review.locator(".web-review-file")).toHaveCount(0)
  await page.route("**/vcs/review?*", (route) => route.fulfill({ json: { diffs: [change], commits: [], more: false } }))
  await review.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect(review.locator(".web-review-file")).toHaveCount(1)
  await expect(review.getByRole("alert")).toHaveCount(0)
})

test("Web changes commit submenu keeps loaded pages and supports keyboard selection", async ({ page }) => {
  await setup(page)
  const offsets: string[] = []
  await page.route("**/vcs/review?*", (route) => {
    const url = new URL(route.request().url())
    if (url.searchParams.get("mode") !== "history")
      return route.fulfill({ json: { diffs: [change], commits: [], more: false } })
    offsets.push(url.searchParams.get("offset")!)
    const more = url.searchParams.get("offset") === "0"
    return route.fulfill({
      json: {
        diffs: [],
        commits: Array.from({ length: more ? 50 : 1 }, (_, index) => ({
          id: (index + (more ? 1 : 51)).toString(16).padStart(40, "0"),
          title: `revision-${index + (more ? 1 : 51)}`,
          timestamp: 1700000000000,
        })),
        more,
      },
    })
  })
  await page.locator(".web-change-summary").click()
  await page.getByRole("button", { name: "Change scope", exact: true }).click()
  await page.getByRole("menuitem", { name: "Committed", exact: true }).focus()
  await page.keyboard.press("ArrowRight")
  await page.getByRole("menuitem", { name: "Load more", exact: true }).click()
  await expect(page.getByRole("menuitem", { name: /revision-51/ })).toBeVisible()
  await page.getByRole("menuitem", { name: /revision-51/ }).press("Enter")
  await expect(page.locator(".web-review-file")).toHaveCount(1)
  expect(offsets).toEqual(["0", "50"])
})

for (const width of [390, 1100])
  test(`Web changes scope and file actions remain reachable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    await setup(page)
    await page.locator(".web-change-summary").click()
    const review = page.locator('[data-component="web-review-panel"]')
    await expect(review).toBeVisible()
    for (const button of await review.locator(".web-review-toolbar button").all()) {
      const box = await button.boundingBox()
      expect(box).toBeTruthy()
      expect(box!.x).toBeGreaterThanOrEqual(0)
      expect(box!.x + box!.width).toBeLessThanOrEqual(width)
    }
    await review.getByRole("button", { name: "Change scope", exact: true }).click()
    const menu = await page.getByRole("menu", { name: "Change scope", exact: true }).boundingBox()
    expect(menu!.x).toBeGreaterThanOrEqual(0)
    expect(menu!.x + menu!.width).toBeLessThanOrEqual(width)
    await page.keyboard.press("Escape")
    await expect(review.locator(".web-review-detail")).toBeVisible()
    await review.locator(".web-review-file-toggle").click()
    await expect(review.locator(".web-review-detail")).toHaveCount(0)
    await review.locator(".web-review-file-toggle").click()
    await expect(review.locator(".web-review-detail")).toBeVisible()
    await page.screenshot({ path: `.tmp/web-luna-acceptance/review-${width}-fixture.png` })
  })

test("projects and recent coexist, hover keeps selection and pinning persists", async ({ page }) => {
  await setup(page)
  await page.locator('[data-action="history-projects"]').click()
  await page.locator('[data-action="history-directory-toggle"]').click()
  const projectRows = page.locator(".web-history-projects .web-history-row")
  const recentRows = page.locator(".web-history-recent .web-history-row")
  await expect(projectRows).toHaveCount(2)
  await expect(recentRows).toHaveCount(2)
  const selected = recentRows.filter({ hasText: current.title })
  const hovered = recentRows.filter({ hasText: other.title })
  await hovered.locator("a").hover()
  await expect(selected).toHaveAttribute("data-active", "true")
  await expect(hovered).toHaveAttribute("data-active", "false")
  expect(await selected.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
    await hovered.evaluate((el) => getComputedStyle(el).backgroundColor),
  )
  const preview = page.locator('[data-component="web-history-preview"]')
  await expect(preview.locator("time")).toBeVisible()
  await expect(preview.locator("span[title]")).toHaveAttribute("title", other.directory)
  await page.screenshot({ path: ".tmp/chat-reference-sidebar.png" })
  await hovered.getByRole("button", { name: "Pin chat", exact: true }).click()
  await expect(recentRows.first()).toContainText(other.title)
  await expect(
    projectRows.filter({ hasText: other.title }).getByRole("button", { name: "Unpin chat", exact: true }),
  ).toHaveAttribute("aria-pressed", "true")
  await page.reload()
  await expect(recentRows.first()).toContainText(other.title)
  await recentRows.first().hover()
  await recentRows.first().getByRole("button", { name: "Unpin chat", exact: true }).click()
  await expect(recentRows.first().getByRole("button", { name: "Pin chat", exact: true })).toHaveAttribute(
    "aria-pressed",
    "false",
  )
  await expect(
    page.getByRole("complementary", { name: "Development performance diagnostics", exact: true }),
  ).toHaveCount(0)
})

test("a narrow desktop keeps all three columns with contained messages and reachable actions", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 })
  await setup(page)
  await page.locator(".web-change-summary").click()
  await expect(page.locator(".web-session-sidebar")).toBeVisible()
  const review = page.locator('[data-component="web-review-panel"]')
  await expect(review).toBeVisible()
  await expect(page.locator('[data-component="session-composer"]')).toBeVisible()
  await expect(page.getByRole("heading", { name: "Conversation layout", exact: true })).toBeVisible()
  const result = await page.evaluate(() => {
    const selectors = [".web-navigation", '[data-component="session-timeline"]', '[data-component="web-review-panel"]']
    return selectors.map((selector) => {
      const element = document.querySelector<HTMLElement>(selector)!
      const box = element.getBoundingClientRect()
      return { left: box.left, right: box.right, width: box.width, overflow: element.scrollWidth - element.clientWidth }
    })
  })
  for (const box of result) {
    expect(box.width).toBeGreaterThan(200)
    expect(box.left).toBeGreaterThanOrEqual(0)
    expect(box.right).toBeLessThanOrEqual(1100)
    expect(box.overflow).toBeLessThanOrEqual(1)
  }
  expect(result[0].right).toBeLessThanOrEqual(result[1].left + 1)
  expect(result[1].right).toBeLessThanOrEqual(result[2].left + 1)
  await expect(review.locator('[data-component="file"][data-mode="diff"]')).toBeVisible()
  await review.locator(".web-review-file-toggle").click()
  await expect(review.locator('[data-component="file"][data-mode="diff"]')).toHaveCount(0)
  await review.locator(".web-review-file-toggle").click()
  await expect(review.locator('[data-component="file"][data-mode="diff"]')).toBeVisible()
  await page.screenshot({ path: ".tmp/chat-reference-narrow.png" })
})

test("narration and operation summaries use compact spacing at desktop and phone widths", async ({ page }) => {
  await setup(page)
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 })
    const narration = page.locator('[data-component="text-part"]').filter({ hasText: "I will inspect the layout" })
    const summary = page.locator(".assistant-process-header")
    await expect(narration).toBeVisible()
    const gap = await page.evaluate(() => {
      const text = document.querySelector('[data-timeline-part-id="prt_chat_00_note"] [data-component="markdown"]')!
      const summary = document.querySelector(".assistant-process-header")!
      return summary.getBoundingClientRect().top - text.getBoundingClientRect().bottom
    })
    expect(gap).toBeGreaterThanOrEqual(8)
    expect(gap).toBeLessThanOrEqual(18)
    if ((await summary.getAttribute("aria-expanded")) !== "true") await summary.click()
    const rows = page.locator(".web-tool-row")
    await expect(rows).toHaveCount(3)
    for (const row of await rows.all()) expect((await row.boundingBox())!.height).toBeLessThanOrEqual(28)
    await expect(narration).toHaveCSS("margin-top", "0px")
    await summary.click()
  }
})

test("operation rows show the executed shell command and retain full output", async ({
  page,
}) => {
  await setup(page, "Check application types")
  await page.locator(".assistant-process-header").click()
  await expect(page.locator('[data-tool-part-id="prt_chat_02_edit"] .web-tool-row')).toHaveText("Edited")
  await expect(page.locator('[data-timeline-part-id="prt_chat_01_read"] .web-tool-row')).toHaveText(
    "Read src/layout.tsx",
  )
  const command = page.locator('[data-tool-part-id="prt_chat_03_bash"]')
  await expect(command.locator(".web-tool-row")).toHaveText(/Ran bun typecheck in \d+s/)
  await command.locator(".web-tool-row").click()
  await expect(command.locator('[data-slot="bash-pre"]')).toContainText("Typecheck passed")
  await expect(command).toContainText("bun typecheck")
})

test("edit disclosures show exact diffs and compact context never becomes an answer", async ({ page }) => {
  await setup(page, undefined, true)
  await expect(page.locator('[data-component="session-timeline"]')).not.toContainText("RESTORED_INTERNAL_CONTEXT")
  await expect(page.locator(".web-compaction-notice")).toContainText("compacted")
  const summary = page.locator(".web-edit-summary")
  await expect(summary).toContainText("layout.tsx")
  await expect(summary.locator('button[data-slot="session-turn-diff-trigger"]')).toHaveCount(3)
  await summary.locator('[data-slot="session-turn-diffs-more"]').click()
  await expect(summary.locator('button[data-slot="session-turn-diff-trigger"]')).toHaveCount(4)
  await page.locator(".assistant-process-header").click()
  const edit = page.locator('[data-tool-part-id="prt_chat_02_edit"]')
  const arrow = edit.locator(".web-disclosure-chevron")
  await edit.locator(".web-tool-row").hover()
  await expect(arrow).toHaveCSS("opacity", "1")
  await arrow.click()
  await expect(edit.locator('.web-tool-detail [data-component="file"][data-mode="diff"]')).toBeVisible()
  await expect(edit.locator(".web-tool-row")).toHaveAttribute("aria-expanded", "true")
  await arrow.click()
  await expect(edit.locator(".web-tool-detail")).toBeHidden()
  await page.locator(".web-change-summary").click()
  const review = page.locator('[data-component="web-review-panel"]')
  await expect(review.locator('.web-review-file[data-file="src/layout.tsx"]')).toBeVisible()
  await expect(
    review.locator('.web-review-file[data-file="src/layout.tsx"] [data-component="file"][data-mode="diff"]'),
  ).toHaveCount(2)
  await expect(page.locator('.web-workbench-tabs [role="tab"]', { hasText: "Changes" })).toBeVisible()
  await expect(page.getByText("Workbench", { exact: true })).toHaveCount(0)
  await page.screenshot({ path: ".tmp/edit-layout-verified.png" })
  await page.getByRole("button", { name: "Change scope", exact: true }).click()
  await page.getByRole("menuitem", { name: "This session", exact: true }).click()
  await expect(review.getByRole("status")).toHaveCount(0)
})

test("Web Shell empty results and long paths keep the reference hierarchy", async ({ page }) => {
  await setup(page, undefined, false, { output: "", exit: 1 })
  await page.locator(".assistant-process-header").click()
  const command = page.locator('[data-tool-part-id="prt_chat_03_bash"]')
  await command.locator(".web-tool-row").click()
  await expect(command.locator(".web-shell-empty")).toHaveText("No output")
  await expect(command.locator(".web-shell-exit")).toHaveText("Exit code 1")
  await page.screenshot({ path: ".tmp/edit-layout-shell-empty.png" })
  const path = "packages/app/src/pages/session/timeline/long-directory-name/another-directory/web-process-group.ts"
  await page.route("**/vcs/review?*", (route) =>
    route.fulfill({ json: { diffs: [{ ...change, file: path }], commits: [], more: false } }),
  )
  await page.locator(".web-change-summary").click()
  await page.getByRole("button", { name: "Change scope", exact: true }).click()
  await page.getByRole("menuitem", { name: "Unstaged", exact: true }).click()
  const file = page.locator(".web-review-file")
  await expect(file.locator(".web-review-file-badge")).toHaveText("TS")
  await expect(file.locator(".web-review-path strong")).toHaveText("web-process-group.ts")
  const directory = file.locator(".web-review-path > span")
  await expect(directory).toHaveCSS("direction", "rtl")
  expect(await directory.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
  expect(await directory.evaluate((el) => getComputedStyle(el).color)).not.toBe(
    await file.locator(".web-review-path strong").evaluate((el) => getComputedStyle(el).color),
  )
  await file.getByRole("button", { name: `More options: ${path}`, exact: true }).click()
  await page.screenshot({ path: ".tmp/edit-layout-paths-menu.png" })
})

for (const width of [390, 1280, 1920]) {
  test(`session header has consistent controls and anchored details at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 })
    await setup(page)
    const header = page.locator('[data-component="web-session-header"]')
    const details = header.locator('[data-action="subagents-menu"]')
    const card = page.locator(".web-session-card-popup")
    await expect(header.getByRole("button")).toHaveCount(3)
    await expect(header.getByRole("button").nth(0)).toHaveAttribute("aria-label", "More options")
    await expect(header.getByRole("button").nth(2)).toHaveAttribute("aria-label", "New tab")
    await expect(card).toHaveCount(0)
    const timeline = page.locator('[data-component="session-timeline"]')
    const before = await timeline.boundingBox()
    await details.click()
    await expect(card).toBeVisible()
    expect(await timeline.boundingBox()).toEqual(before)
    const anchor = (await details.boundingBox())!
    await expect.poll(async () => (await card.boundingBox())!.y).toBeGreaterThanOrEqual(anchor.y + anchor.height)
    const bounds = (await card.boundingBox())!
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width)
    await page.keyboard.press("Escape")
    await expect(card).toHaveCount(0)
    await expect(details).toBeFocused()
    await details.press("Enter")
    await expect(card.locator(".web-session-card-project")).toBeFocused()
    await page.keyboard.press("Escape")
    await details.click()
    await page.locator('[data-component="prompt-input"]').click()
    await expect(card).toBeVisible()
    await details.click()
    await expect(card).toHaveCount(0)
    await header.getByRole("button", { name: "More options", exact: true }).click()
    await expect(page.getByRole("menuitem", { name: "New side chat", exact: true })).toBeDisabled()
    await expect(page.getByRole("menuitem", { name: "Add scheduled task…", exact: true })).toBeDisabled()
    await page.keyboard.press("Escape")
    await page.goto(href(other.id))
    await expect(header.getByRole("button")).toHaveCount(3)
    await details.click()
    await expect(card).toBeVisible()
    await page.keyboard.press("Escape")
    const verifyBrowser = async () => {
      const before = page.url()
      const count = page.context().pages().length
      const add = header.getByRole("button", { name: "New tab", exact: true })
      await add.click()
      const browser = page.locator('[data-component="web-browser-tab"]:visible')
      await expect(browser).toBeVisible()
      await expect(add).toBeHidden()
      await expect(page).toHaveURL(before)
      expect(page.context().pages()).toHaveLength(count)
      await page.route("https://sidebar-example.test/**", (route) =>
        route.fulfill({ contentType: "text/html", body: "<body>Page inside the sidebar</body>" }),
      )
      const address = browser.getByRole("textbox")
      await address.fill("https://sidebar-example.test/loaded")
      await address.press("Enter")
      await expect(browser.frameLocator("iframe").locator("body")).toHaveText("Page inside the sidebar")
      await page
        .locator('[data-slot="tabs-trigger-wrapper"][data-value^="browser:"]:visible')
        .getByRole("button", { name: "Close tab" })
        .click()
      await expect(browser).toHaveCount(0)
      if ((await page.locator(".web-workbench-header").isVisible()) && width >= 768) {
        await expect(page.locator(".web-workbench-header").getByRole("button", { name: "Add to workbench" })).toBeVisible()
      } else {
        await expect(add).toBeVisible()
      }
    }
    await verifyBrowser()
    await page.goto(
      `/new-session?serverKey=${base64Encode(fixture.serverKey)}&directory=${encodeURIComponent(current.directory)}`,
    )
    await expect(page).toHaveURL(/new-session\?draftId=/)
    await header.getByRole("button", { name: "Session details", exact: true }).click()
    await expect(card).toContainText("Session details will appear here")
    await page.keyboard.press("Escape")
    await verifyBrowser()
  })
}

test("session menu renames, pins and copies the current chat and details work after changing workbench layouts", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await setup(page)
  const header = page.locator('[data-component="web-session-header"]')
  const more = header.getByRole("button", { name: "More options", exact: true })
  await more.click()
  await page.getByRole("menuitem", { name: /^Rename/ }).click()
  await page.getByRole("textbox", { name: "Rename", exact: true }).fill("Header rename verified")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await more.click()
  await page.getByRole("menuitem", { name: /^Pin chat/ }).click()
  await more.click()
  await expect(page.getByRole("menuitem", { name: /^Unpin chat/ })).toBeVisible()
  await page.getByRole("menuitem", { name: "Copy", exact: true }).click()
  await expect
    .poll(async () => (await page.getByRole("menu", { name: "Copy", exact: true }).boundingBox())?.x ?? 0)
    .toBeGreaterThan(0)
  // Fast pointer crossing must work without a staged hover through the submenu corridor.
  await page.getByRole("menuitem", { name: "Chat title", exact: true }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("Header rename verified")
  await page.locator(".web-change-summary").click()
  await header.locator('[data-action="subagents-menu"]').click()
  await expect(page.locator(".web-session-card-popup")).toBeVisible()
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "Enter full screen", exact: true }).click()
  await page.getByRole("button", { name: "Exit full screen", exact: true }).click()
  await header.locator('[data-action="subagents-menu"]').click()
  await expect(page.locator(".web-session-card-popup")).toBeVisible()
  await page.keyboard.press("Escape")
  const count = context.pages().length
  await page.keyboard.press("Control+Shift+B")
  await expect(page.locator('[data-component="web-browser-tab"]:visible')).toBeVisible()
  await expect(header.getByRole("button", { name: "New tab", exact: true })).toBeHidden()
  await expect(page).toHaveURL(href(sessionID))
  expect(context.pages()).toHaveLength(count)
})

test("header archive updates only the current session and opens a draft", async ({ page }) => {
  const state = await setup(page)
  await page
    .locator('[data-component="web-session-header"]')
    .getByRole("button", { name: "More options", exact: true })
    .click()
  await page.getByRole("menuitem", { name: /^Archive/ }).click()
  await expect(page).toHaveURL(/new-session/)
  expect(state.records.find((item) => item.id === current.id)?.time.archived).toBeGreaterThan(0)
  expect(state.records.find((item) => item.id === other.id)?.time.archived).toBeUndefined()
})

test("fork excludes internal notifications and keeps one working header after in-app navigation", async ({ page }) => {
  const state = await setup(page)
  const forked = session({ id: "ses_header_fork", title: "Forked chat" })
  state.records.push(forked)
  const envelope =
    "<task-notification><task-id>task_header</task-id><summary>Internal completion</summary></task-notification>"
  const original = userMessage([textPart("prt_original", "Original user request")])
  await page.route(
    (url) => url.pathname === `/session/${sessionID}/message`,
    (route) =>
      route.fulfill({
        json: [
          original,
          userMessage([textPart("prt_notification", envelope)], { id: "msg_workflow_notification_header" }),
          userMessage([textPart("prt_pasted", envelope)], { id: "msg_header_pasted" }),
        ],
      }),
  )
  await page.route(
    (url) => url.pathname === `/session/${sessionID}/fork`,
    (route) => route.fulfill({ json: forked }),
  )
  await page.route(
    (url) => url.pathname === `/session/${forked.id}/message`,
    (route) => route.fulfill({ json: [] }),
  )
  await page.reload()
  const header = page.locator('[data-component="web-session-header"]')
  await header.getByRole("button", { name: "More options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Branch", exact: true }).click()
  await page.getByRole("menuitem", { name: "Fork from message", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Fork from message" })
  // A user's pasted XML stays selectable; the reserved-ID notification does not.
  await expect(dialog.getByRole("button", { name: /Internal completion/ })).toHaveCount(1)
  await dialog.getByRole("button", { name: /Original user request/ }).click()
  await expect(page).toHaveURL(href(forked.id))
  await expect(header).toHaveCount(1)
  await expect(header.getByRole("button")).toHaveCount(3)
  await expect(page.locator('[data-component="prompt-input"]')).toContainText("Original user request")
  await header.getByRole("button", { name: "Session details", exact: true }).click()
  await expect(page.locator(".web-session-card-popup")).toBeVisible()
  await page.keyboard.press("Escape")
  await page.locator(".web-history-session").filter({ hasText: current.title }).click()
  await expect(page).toHaveURL(href(sessionID))
  await expect(header).toHaveCount(1)
  await expect(header.getByRole("button")).toHaveCount(3)
})

for (const width of [792, 1440]) {
  test(`header submenu accepts direct pointer selection and keyboard dismissal at ${width}px`, async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    await page.setViewportSize({ width, height: 900 })
    await setup(page)
    const more = page
      .locator('[data-component="web-session-header"]')
      .getByRole("button", { name: "More options", exact: true })
    for (const [name, expected] of [
      ["Chat title", current.title],
      ["Copy working directory", current.directory],
    ]) {
      await more.click()
      await page.getByRole("menuitem", { name: "Copy", exact: true }).click()
      await page.getByRole("menuitem", { name, exact: true }).click()
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected)
    }
    await more.click()
    await page.getByRole("menuitem", { name: "Copy", exact: true }).press("ArrowRight")
    await page.getByRole("menuitem", { name: "Chat title", exact: true }).press("Enter")
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(current.title)
    await more.click()
    await page.getByRole("menuitem", { name: "Copy", exact: true }).click()
    await page.keyboard.press("Escape")
    await expect(page.getByRole("menu", { name: "Copy", exact: true })).toHaveCount(0)
    await page.keyboard.press("Escape")
    await expect(more).toBeFocused()
  })
}

test("fork can load earlier user messages from paginated history", async ({ page }) => {
  await setup(page)
  const earlier = userMessage([textPart("prt_earlier_fork", "Earlier fork target")], {
    id: "msg_000_earlier_fork",
    created: 1,
  })
  await page.route(
    (url) => url.pathname === `/session/${sessionID}/message`,
    (route) => {
      const before = new URL(route.request().url()).searchParams.get("before")
      return route.fulfill({
        json: before
          ? [earlier]
          : Array.from({ length: 30 }, (_, index) =>
              userMessage([textPart(`prt_recent_${index}`, `Recent request ${index}`)], {
                id: `msg_100_recent_${String(index).padStart(2, "0")}`,
                created: index + 100,
              }),
            ),
        headers: before
          ? {}
          : { "x-next-cursor": "earlier-fork-page", "access-control-expose-headers": "x-next-cursor" },
      })
    },
  )
  await page.reload()
  await page
    .locator('[data-component="web-session-header"]')
    .getByRole("button", { name: "More options", exact: true })
    .click()
  await page.getByRole("menuitem", { name: "Branch", exact: true }).click()
  await page.getByRole("menuitem", { name: "Fork from message", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Fork from message" })
  await dialog.getByRole("button", { name: "Load earlier messages", exact: true }).click()
  await expect(dialog.getByRole("button", { name: /Earlier fork target/ })).toBeVisible()
  await expect(dialog.getByRole("button", { name: "Load earlier messages", exact: true })).toHaveCount(0)
})
