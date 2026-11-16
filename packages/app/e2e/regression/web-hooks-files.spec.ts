import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import type { WebHooks } from "@stodex-ai/schema/web-hooks"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  assistantMessage,
  session,
  sessionID,
  textPart,
  toolPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

test("Hooks browses the CLI event matcher hook detail hierarchy without writes or prompts", async ({ page }) => {
  const state = await setup(page)
  await open(page, "hooks")
  const panel = page.locator('[data-component="web-hooks"]')
  await panel.getByRole("button", { name: "PreToolUse (4)", exact: true }).click()
  await panel.getByRole("button", { name: "bash", exact: true }).click()
  await panel.getByRole("button", { name: /command: echo check/ }).click()
  await expect(panel.locator('[data-component="web-hook-detail"]')).toContainText('"timeout": 10')
  await expect(panel.locator('[data-component="web-hook-detail"]')).toContainText("C:/Stodex/stodex.json")
  await page.keyboard.press("Escape")
  await expect(panel.getByRole("button", { name: /command: echo check/ })).toBeFocused()
  await page.keyboard.press("Escape")
  await panel.getByRole("button", { name: "read", exact: true }).click()
  for (const [type, value] of [
    ["prompt", "Inspect input"],
    ["agent", "Verify tool"],
    ["http", "https://hooks.example.test/check"],
  ]) {
    await panel
      .getByRole("button", { name: `${type}: ${value} (${session().directory}/.stodex/stodex.json)`, exact: true })
      .click()
    await expect(panel.locator('[data-component="web-hook-detail"]')).toContainText(value!)
    await expect(panel.locator('[data-component="web-hook-detail"]')).toContainText(
      `${session().directory}/.stodex/stodex.json`,
    )
    await page.keyboard.press("Escape")
  }
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await panel.getByRole("button", { name: "Stop (1)", exact: true }).click()
  await expect(panel.getByRole("button", { name: /prompt: Verify result/ })).toBeVisible()
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await expect(panel).toHaveCount(0)
  expect(state.writes).toEqual([])
})

test("Hooks exposes read failures and disabled state without displaying stale configuration", async ({ page }) => {
  const state = await setup(page)
  state.failConfig = true
  await open(page, "hooks")
  const panel = page.locator('[data-component="web-hooks"]')
  await expect(panel.getByRole("alert")).toBeVisible()
  state.failConfig = false
  state.disabled = true
  await panel.getByRole("button", { name: "Retry", exact: true }).click()
  await expect(panel.getByRole("status")).toContainText("disableAllHooks")
  await expect(panel.locator("[data-hook-choice]")).toHaveCount(0)
  expect(state.writes).toEqual([])
})

test("Files includes older legacy and native tool paths without substituting a disk file tree", async ({ page }) => {
  const state = await setup(page)
  await open(page, "files")
  const panel = page.locator('[data-component="web-files"]')
  await expect(panel.locator("li")).toHaveText(["native.ts", "older.ts", "src/current.ts"])
  expect(state.olderRequests).toBeGreaterThan(0)
  await expect(panel).not.toContainText("disk-only.ts")
  await page.keyboard.press("Escape")
  await expect(panel).toHaveCount(0)
  expect(state.writes).toEqual([])
})

test("Files presents the empty transcript state without a model command", async ({ page }) => {
  const state = await setup(page)
  await page.route(
    (url) => url.pathname === `/session/${sessionID}/message`,
    (route) => route.fulfill({ json: [] }),
  )
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/message`,
    (route) => route.fulfill({ json: { data: [], cursor: {} } }),
  )
  await open(page, "files")
  await expect(page.locator('[data-component="web-files"]')).toContainText("No files in context")
  await expect(page.locator('[data-component="web-files"] li')).toHaveCount(0)
  expect(state.writes).toEqual([])
})

test("Files excludes the frozen reverted native and legacy message IDs", async ({ page }) => {
  const state = await setup(page)
  await page.route(
    (url) => url.pathname === `/session/${sessionID}`,
    (route) =>
      route.fulfill({
        json: {
          ...session(),
          revert: {
            messageID: "msg_native_assistant",
            messageIDs: ["msg_native_assistant", "msg_older"],
            boundary: "before",
          },
        },
      }),
  )
  await open(page, "files")
  await expect(page.locator('[data-component="web-files"] li')).toHaveText(["src/current.ts"])
  expect(state.writes).toEqual([])
})

test("Files reports an incomplete history failure and retries before showing its list", async ({ page }) => {
  const state = await setup(page)
  state.failOlder = true
  await open(page, "files")
  const panel = page.locator('[data-component="web-files"]')
  await expect(panel.getByRole("alert")).toBeVisible()
  await expect(panel.locator("li")).toHaveCount(0)
  state.failOlder = false
  await panel.getByRole("button", { name: "Retry", exact: true }).click()
  await expect(panel.locator("li")).toHaveText(["native.ts", "older.ts", "src/current.ts"])
  expect(state.writes).toEqual([])
})

test("Files closes while its older page is pending and does not reopen on a late response", async ({ page }) => {
  const state = await setup(page)
  const gate = Promise.withResolvers<void>()
  state.waitOlder = gate.promise
  await open(page, "files")
  const panel = page.locator('[data-component="web-files"]')
  await expect.poll(() => state.olderRequests).toBeGreaterThan(0)
  await expect(panel.locator('[data-component="web-loading"] .web-loading-ring')).toBeVisible()
  await expect(panel.getByText("Loading", { exact: true })).toHaveCount(0)
  await page.keyboard.press("Escape")
  await expect(panel).toHaveCount(0)
  gate.resolve()
  await open(page, "hooks")
  await expect(page.locator('[data-component="web-hooks"] [data-hook-choice]').first()).toBeVisible()
  await expect(panel).toHaveCount(0)
  expect(state.writes).toEqual([])
})

async function open(page: Page, name: "hooks" | "files") {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill(`/${name}`)
  await editor.press("Enter")
  await expect(page.locator(`[data-component="web-${name}"]`)).toBeVisible()
}

async function setup(page: Page) {
  const state = {
    writes: [] as string[],
    failConfig: false,
    disabled: false,
    failOlder: false,
    olderRequests: 0,
    waitOlder: undefined as Promise<void> | undefined,
  }
  const hooks: WebHooks.Entry[] = [
    {
      event: "PreToolUse",
      matcher: "bash",
      source: "file",
      path: "C:/Stodex/stodex.json",
      config: { type: "command", command: "echo check", timeout: 10 },
    },
    ...(
      [
        { type: "prompt", prompt: "Inspect input" },
        { type: "agent", prompt: "Verify tool" },
        { type: "http", url: "https://hooks.example.test/check" },
      ] satisfies WebHooks.Entry["config"][]
    ).map(
      (config): WebHooks.Entry => ({
        event: "PreToolUse",
        matcher: "read",
        source: "file",
        path: `${session().directory}/.stodex/stodex.json`,
        config,
      }),
    ),
    { event: "Stop", matcher: "", source: "inline", config: { type: "prompt", prompt: "Verify result" } },
  ]
  await mockStodexServer(page, {
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [session()],
    pageMessages: () => ({ items: [userMessage(), assistantMessage([textPart("prt_answer", "Ready.")])] }),
    findFiles: () => ["disk-only.ts"],
  })
  await page.route(
    (url) => url.pathname === "/web/hooks",
    async (route) => {
      if (route.request().method() !== "GET") state.writes.push(route.request().url())
      if (state.failConfig) return route.fulfill({ status: 503, json: { message: "Hook configuration unavailable" } })
      return route.fulfill({ json: { hooks, disabled: state.disabled } })
    },
  )
  await page.route(
    (url) => /\/(?:prompt|prompt_async|command|local-command)$/.test(url.pathname),
    (route) => {
      // GET /command bootstraps the slash catalog; only mutations dispatch work.
      if (["GET", "HEAD", "OPTIONS"].includes(route.request().method())) return route.fallback()
      state.writes.push(`${route.request().method()} ${route.request().url()}`)
      return route.fulfill({ status: 400, json: { message: "Unexpected model command" } })
    },
  )
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  // Install the inventory pages after the initial timeline fetch, so only the
  // /files reader asks for the older page in the cancellation/failure cases.
  await expect(page.locator('[data-timeline-part-id="prt_answer"]')).toContainText("Ready.")
  await page.route(
    (url) => url.pathname === `/session/${sessionID}/message`,
    async (route) => {
      const before = new URL(route.request().url()).searchParams.get("before")
      if (before) {
        state.olderRequests++
        await state.waitOlder
        if (state.failOlder) return route.fulfill({ status: 503, json: { message: "Older history unavailable" } })
        return route.fulfill({
          json: [
            assistantMessage([toolPart("prt_older", "read", "completed", { path: "older.ts" })], { id: "msg_older" }),
          ],
        })
      }
      return route.fulfill({
        headers: { "x-next-cursor": "older", "access-control-expose-headers": "x-next-cursor" },
        json: [
          userMessage(),
          assistantMessage([toolPart("prt_current", "edit", "completed", { file_path: "src/current.ts" })]),
        ],
      })
    },
  )
  const native: SessionMessage[] = [
    { type: "user", id: "msg_native_user", text: "Read native file", time: { created: 1700000005000 } },
    {
      type: "assistant",
      id: "msg_native_assistant",
      agent: "general",
      model: { providerID: "stodex", id: "claude-opus-4-6" },
      time: { created: 1700000005100, completed: 1700000005200 },
      finish: "stop",
      content: [
        {
          type: "tool",
          id: "call_native_read",
          name: "read",
          provider: { executed: false },
          time: { created: 1700000005100, completed: 1700000005200 },
          state: {
            status: "completed",
            input: { path: "native.ts" },
            content: [],
            outputPaths: [],
            structured: {
              type: "text-page",
              content: "native content",
              mime: "text/plain",
              offset: 1,
              truncated: false,
            },
          },
        },
      ],
    },
  ]
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/message`,
    (route) => route.fulfill({ json: { data: native.toReversed(), cursor: {} } }),
  )
  return state
}
