import { readFile } from "node:fs/promises"
import { expect, test, type Page } from "@playwright/test"
import type { ConfigPermissionSourceGetResponse, Session } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  assistantMessage,
  reasoningPart,
  session,
  sessionID,
  textPart,
  toolPart,
  userMessage,
  userText,
} from "../performance/timeline-stability/fixture"

const additional = "D:/Allowed work/目录"

async function setup(page: Page, options: { history?: boolean; historyFailure?: boolean; workflow?: boolean } = {}) {
  const state = {
    saved: session({
      metadata: options.workflow ? { dynamicWorkflow: { runID: "run_owned" } } : { permissionMode: "plan" },
      permission: [{ permission: "bash", pattern: "danger:*", action: "deny" }],
    }),
    sessionWrites: [] as Partial<Session>[],
    projectWrites: [] as ConfigPermissionSourceGetResponse[],
    picker: [] as unknown[],
    writes: [] as string[],
    pages: [] as (string | undefined)[],
    failSession: false,
    failProject: false,
    cancelPicker: false,
    hold: undefined as Promise<void> | undefined,
  }
  const older = [userMessage([userText("Earlier user message", { id: "prt_export_old" })], { id: "msg_0001_export" })]
  const latest = [
    assistantMessage(
      [
        reasoningPart("prt_export_001_thinking", "Exported thinking text"),
        toolPart("prt_export_002_tool", "read", "completed", { filePath: "README.md" }),
        textPart("prt_export_003_latest", "Latest assistant reply"),
      ],
      { id: "msg_0002_export", parentID: "msg_0001_export" },
    ),
  ]
  await mockStodexServer(page, {
    directory: state.saved.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [state.saved],
    pageMessages: (_id, _limit, before) => {
      state.pages.push(before)
      return !options.history ? { items: [] } : before ? { items: older } : { items: latest, cursor: "export-older" }
    },
    message: (_id, messageID) => older.find((message) => message.info.id === messageID),
    fileList: () => [],
  })
  if (options.historyFailure)
    await page.route(
      (url) => url.pathname === `/session/${sessionID}/message` && url.searchParams.has("before"),
      (route) => route.fulfill({ status: 503, json: { message: "Earlier history unavailable" } }),
    )
  await page.route(
    (url) => url.pathname === `/session/${sessionID}`,
    async (route) => {
      if (route.request().method() !== "PATCH") return route.fulfill({ json: state.saved })
      const body: Partial<Session> = route.request().postDataJSON()
      state.sessionWrites.push(body)
      await state.hold
      if (state.failSession) return route.fulfill({ status: 503, json: { message: "Session permission unavailable" } })
      Object.assign(state.saved, body)
      return route.fulfill({ json: state.saved })
    },
  )
  await page.route(
    (url) => url.pathname === "/config/permission-source/projectSettings",
    (route) => {
      if (route.request().method() === "GET")
        return route.fulfill({ json: { permission: { bash: { "danger:*": "deny" } }, permissionMode: "dontAsk" } })
      state.projectWrites.push(route.request().postDataJSON())
      if (state.failProject) return route.fulfill({ status: 503, json: { message: "Project permission unavailable" } })
      return route.fulfill({ json: state.projectWrites.at(-1) })
    },
  )
  await page.route(
    (url) => url.pathname === "/native/directory-picker",
    (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: { available: true } })
      state.picker.push(route.request().postDataJSON())
      return route.fulfill({ json: { paths: state.cancelPicker ? null : [additional] } })
    },
  )
  page.on("request", (request) => {
    if (["POST", "PATCH", "PUT", "DELETE"].includes(request.method()))
      state.writes.push(`${request.method()} ${new URL(request.url()).pathname}`)
  })
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  return state
}

async function command(page: Page, text: string, panel: string) {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill(text)
  await editor.press("Enter")
  const dialog = page.locator(`[data-component="${panel}"]`)
  await expect(dialog).toBeVisible()
  return dialog
}

function noModelWrites(writes: string[]) {
  expect(
    writes.filter(
      (request) =>
        /\/(prompt|prompt_async|model|agent|command|interrupt)$/.test(request) ||
        /^POST \/(?:api\/)?session$/.test(request),
    ),
  ).toEqual([])
}

test("export downloads and copies all history pages in order without invoking a model", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const state = await setup(page, { history: true })
  const dialog = await command(page, "/export full-review.txt", "web-export")
  const preview = dialog.locator("pre")
  await expect(preview).toContainText("Earlier user message")
  await expect(preview).toContainText("Latest assistant reply")
  const expected =
    "User:\nEarlier user message\n\nAssistant:\n[Thinking]\nExported thinking text\n[Tool: read]\nLatest assistant reply"
  await expect(preview).toHaveText(expected)
  expect(state.pages).toContain("export-older")
  const downloading = page.waitForEvent("download")
  await dialog.getByRole("button", { name: "Download text file", exact: true }).click()
  const download = await downloading
  expect(download.suggestedFilename()).toBe("full-review.txt")
  const path = await download.path()
  expect(path).not.toBeNull()
  expect(await readFile(path!, "utf8")).toBe(expected)
  await dialog.getByRole("button", { name: "Copy conversation", exact: true }).click()
  await expect(dialog.getByRole("button", { name: "Copied", exact: true })).toBeVisible()
  // Windows' system clipboard represents line breaks as CRLF.
  expect((await page.evaluate(() => navigator.clipboard.readText())).replaceAll("\r\n", "\n")).toBe(expected)
  noModelWrites(state.writes)
  expect(state.sessionWrites).toEqual([])
  expect(state.projectWrites).toEqual([])
})

test("add-dir uses the system picker and grants only this session while preserving plan restrictions", async ({
  page,
}) => {
  const state = await setup(page)
  const dialog = await command(page, "/add-dir", "web-add-directory")
  await expect(dialog.getByRole("checkbox")).not.toBeChecked()
  await expect(dialog.getByRole("button", { name: "Allow for this session" })).toBeDisabled()
  await dialog.getByRole("button", { name: "Choose folder" }).click()
  await expect(dialog).toContainText(additional)
  expect(state.picker).toEqual([{ title: "Add working directory", start: state.saved.directory }])
  await expect(page.locator(".directory-picker-v2")).toHaveCount(0)
  await dialog.getByRole("button", { name: "Allow for this session" }).click()
  await expect(dialog).not.toBeVisible()
  expect(state.sessionWrites).toHaveLength(1)
  const permission = state.sessionWrites[0]!.permission!
  expect(permission).toContainEqual({ permission: "external_directory", pattern: `${additional}/*`, action: "allow" })
  expect(permission).toContainEqual({ permission: "bash", pattern: "danger:*", action: "deny" })
  expect(permission.some((rule) => rule.origin === "mode" && rule.action === "deny")).toBe(true)
  expect(state.saved.metadata?.permissionMode).toBe("plan")
  expect(state.projectWrites).toEqual([])
  noModelWrites(state.writes)
})

test("export keeps a history-load failure visible and does not offer a partial download", async ({ page }) => {
  const state = await setup(page, { history: true, historyFailure: true })
  const dialog = await command(page, "/export", "web-export")
  await expect(dialog.getByRole("alert")).toContainText("Earlier history unavailable")
  await expect(dialog.getByRole("button", { name: "Download text file" })).toBeDisabled()
  await expect(dialog.getByRole("button", { name: "Copy conversation" })).toBeDisabled()
  await expect(dialog.locator("pre")).toHaveCount(0)
  expect(state.sessionWrites).toEqual([])
  expect(state.projectWrites).toEqual([])
  noModelWrites(state.writes)
})

test("add-dir cancellation and session failure keep the dialog and never write project configuration", async ({
  page,
}) => {
  const state = await setup(page)
  state.cancelPicker = true
  const dialog = await command(page, "/add-dir", "web-add-directory")
  await dialog.getByRole("button", { name: "Choose folder" }).click()
  await expect(dialog.getByRole("button", { name: "Allow for this session" })).toBeDisabled()
  expect(state.sessionWrites).toEqual([])
  state.cancelPicker = false
  await dialog.getByRole("button", { name: "Choose folder" }).click()
  await expect(dialog).toContainText(additional)
  state.failSession = true
  await dialog.getByRole("button", { name: "Allow for this session" }).click()
  await expect(dialog.getByRole("alert")).toContainText("Session permission unavailable")
  await expect(dialog).toContainText(additional)
  expect(state.projectWrites).toEqual([])
  state.failSession = false
  await dialog.getByRole("button", { name: "Allow for this session" }).click()
  await expect(dialog).not.toBeVisible()
  expect(state.sessionWrites).toHaveLength(2)
  noModelWrites(state.writes)
})

test("remember is explicit and retrying a project failure does not grant the session twice", async ({ page }) => {
  const state = await setup(page)
  state.failProject = true
  const dialog = await command(page, `/add-dir ${additional}`, "web-add-directory")
  await expect(dialog).toContainText(additional)
  await dialog.getByRole("checkbox", { name: "Also remember for this project" }).check()
  await dialog.getByRole("button", { name: "Allow for this session" }).click()
  await expect(dialog.getByRole("alert")).toContainText("Project permission unavailable")
  await expect(dialog.getByRole("status")).toContainText("Allowed for this session")
  expect(state.sessionWrites).toHaveLength(1)
  expect(state.projectWrites).toEqual([
    {
      permission: { bash: { "danger:*": "deny" }, external_directory: { [`${additional}/*`]: "allow" } },
      permissionMode: "dontAsk",
    },
  ])
  state.failProject = false
  await dialog.getByRole("button", { name: "Allow for this session" }).click()
  await expect(dialog).not.toBeVisible()
  expect(state.sessionWrites).toHaveLength(1)
  expect(state.projectWrites).toHaveLength(2)
  expect(state.projectWrites[1]).toEqual(state.projectWrites[0])
  noModelWrites(state.writes)
})

test("add-dir waits for an in-flight permission-mode save and preserves the resulting mode", async ({ page }) => {
  const state = await setup(page)
  const gate = Promise.withResolvers<void>()
  state.hold = gate.promise
  await page.locator('[data-action="prompt-permission"]').click()
  await page.getByRole("menuitemradio", { name: "Default", exact: true }).click()
  await expect.poll(() => state.sessionWrites.length).toBe(1)
  try {
    const dialog = await command(page, `/add-dir ${additional}`, "web-add-directory")
    await dialog.getByRole("button", { name: "Allow for this session" }).click()
    await expect(dialog.getByRole("button", { name: "Choose folder" })).toBeDisabled()
    expect(state.sessionWrites).toHaveLength(1)
    gate.resolve()
    await expect(dialog).not.toBeVisible()
    expect(state.sessionWrites).toHaveLength(2)
    expect(state.saved.metadata?.permissionMode).toBe("default")
    expect(state.saved.permission).toContainEqual({
      permission: "external_directory",
      pattern: `${additional}/*`,
      action: "allow",
    })
    expect(state.projectWrites).toEqual([])
    noModelWrites(state.writes)
  } finally {
    gate.resolve()
  }
})

test("add-dir refuses to override workflow-managed permissions", async ({ page }) => {
  const state = await setup(page, { workflow: true })
  const dialog = await command(page, `/add-dir ${additional}`, "web-add-directory")
  await dialog.getByRole("button", { name: "Allow for this session" }).click()
  await expect(dialog.getByRole("alert")).toContainText("Workflow permissions are managed by the workflow")
  expect(state.sessionWrites).toEqual([])
  expect(state.projectWrites).toEqual([])
  noModelWrites(state.writes)
})
