import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"
import { session, sessionID } from "../performance/timeline-stability/fixture"

const alternateID = "ses_model_other"
const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
const model = { id: "luna", name: "Local Luna", limit: { context: 200_000 }, variants: { low: {}, high: {} } }

async function setup(page: Page, hold?: Promise<void>, busy = true) {
  const choices: {
    sessionID: string
    model: { providerID: string; id: string; variant?: string }
    directory: string
  }[] = []
  const writes: string[] = []
  const prompts: { sessionID: string; body: unknown }[] = []
  const original = session()
  const other = session({ id: alternateID, title: "Other model conversation" })
  const sessions = [original, other]
  await mockStodexServer(page, {
    sessions,
    directory: original.directory,
    project: fixture.project,
    provider: {
      all: [
        ...fixture.provider.all,
        { id: "local", name: "Local", models: { luna: model, terra: { ...model, id: "terra", name: "Local Terra" } } },
      ],
      connected: ["stodex", "local"],
      default: { stodex: "claude-opus-4-6", local: "luna" },
    },
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: busy ? "busy" : "idle" }, [alternateID]: { type: "idle" } },
  })
  await page.route(/\/config(?:\?.*)?$/, (route) => route.fulfill({ json: { model: "stodex/claude-opus-4-6" } }))
  await page.route(/\/api\/session\/[^/]+\/agent(?:\?.*)?$/, (route) => route.fulfill({ status: 204 }))
  await page.route(/\/api\/session\/[^/]+\/prompt(?:\?.*)?$/, async (route) => {
    prompts.push({
      sessionID: new URL(route.request().url()).pathname.split("/")[3]!,
      body: route.request().postDataJSON(),
    })
    await route.fulfill({ status: 204 })
  })
  await page.route(/\/api\/session\/[^/]+\/model(?:\?.*)?$/, async (route) => {
    const path = new URL(route.request().url()).pathname
    const entry = {
      sessionID: path.split("/")[3]!,
      model: route.request().postDataJSON().model,
      directory: decodeURIComponent(route.request().headers()["x-stodex-directory"] ?? ""),
    }
    choices.push(entry)
    if (hold && choices.length === 1) await hold
    const created = sessions.find((item) => item.id === entry.sessionID)
    if (created) created.model = entry.model
    await route.fulfill({ status: 204 })
  })
  page.on("request", (request) => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) writes.push(new URL(request.url()).pathname)
  })
  await page.addInitScript((server) => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
  await page.goto(href(sessionID))
  await expect(page.getByRole("button", { name: "Claude Opus 4.6", exact: true })).toBeVisible()
  return { choices, writes, prompts, sessions }
}

async function submit(page: Page, value: string, action: "Send" | "Enter") {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill(value)
  await expect(editor).toHaveText(value)
  if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
  if (action === "Enter") await editor.press("Enter")
}

test("slash menu merges CLI aliases and duplicate server commands while aliases still open their handler", async ({
  page,
}) => {
  await setup(page, undefined, false)
  const requests: string[] = []
  await page.route(/\/command(?:\?.*)?$/, (route) => {
    requests.push(route.request().url())
    return route.fulfill({
      json: [
        { name: "skills", description: "Server skills", source: "command", template: "skills" },
        { name: "plugin", description: "Server plugin", source: "command", template: "plugin" },
        { name: "custom-check", description: "Project command", source: "command", template: "check" },
      ],
    })
  })
  await page.reload()
  await expect.poll(() => requests.length).toBeGreaterThan(0)
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("/")
  await expect(page.locator('[data-slash-id="web.plugin"]')).toHaveCount(1)
  await expect(page.locator('[data-slash-id="custom.plugin"]')).toHaveCount(0)
  await expect(
    page.locator(
      '[data-slash-id="web.plugins"], [data-slash-id="web.marketplace"], [data-slash-id="model.choose.alias"]',
    ),
  ).toHaveCount(0)
  await expect(page.locator('[data-slash-id="custom.custom-check"]')).toHaveCount(1)
  await editor.fill("/models")
  await expect(page.locator('[data-slash-id="model.choose"]')).toBeVisible()
  await editor.press("Enter")
  await expect(page.getByRole("dialog")).toBeVisible()
  await expect(page.getByRole("dialog")).toContainText("Local Luna")
})

for (const input of ["clipboard-paste", "keyboard-lines", "automation-fill"] as const) {
  test(`composer preserves exact multiline prompt bytes through ${input}`, async ({ page, context }, info) => {
    const state = await setup(page, undefined, false)
    const editor = page.locator('[data-component="prompt-input"]:visible')
    const text = [
      "请保留中文🙂🧪与空段。",
      "",
      "",
      "## 示例",
      "```ts",
      'const path = "C:\\\\demo folder\\\\file.ts"',
      "",
      "  const values = [1, 2]  ",
      'console.log("中文🙂🧪", values)',
      "```",
      "",
      "",
      "结束；只检查发送内容，不执行任务。",
    ].join("\n")
    await page.bringToFront()
    await editor.click()
    const inputEvents: string[] = []
    page.on("console", (message) => {
      const prefix = "composer-input-event-dom:"
      if (message.text().startsWith(prefix)) inputEvents.push(message.text().slice(prefix.length))
    })
    // Capture before the delegated input handler parses and re-renders the DOM.
    // This listener only reads the fixture editor and never cancels input.
    await editor.evaluate((element) =>
      element.addEventListener(
        "input",
        (event) =>
          console.debug(
            "composer-input-event-dom:" +
              JSON.stringify({
                html: element.innerHTML,
                inputType: event instanceof InputEvent ? event.inputType : null,
              }),
          ),
        { capture: true },
      ),
    )
    if (input === "clipboard-paste") {
      // This seeds an input fixture, never evidence for a reply Copy button.
      await context.grantPermissions(["clipboard-read", "clipboard-write"])
      await page.evaluate((value) => navigator.clipboard.writeText(value), text)
      const clipboard = await page.evaluate(() => navigator.clipboard.readText())
      await info.attach("paste-fixture-raw-clipboard", {
        body: JSON.stringify({ raw: clipboard, normalization: "Only clipboard precondition: CRLF to LF" }),
        contentType: "application/json",
      })
      expect(clipboard.replace(/\r\n/g, "\n")).toBe(text)
      await editor.press("ControlOrMeta+V")
    }
    if (input === "keyboard-lines") {
      const lines = text.split("\n")
      for (const [index, line] of lines.entries()) {
        if (index > 0) await editor.press("Shift+Enter")
        if (line) await editor.pressSequentially(line)
      }
    }
    if (input === "automation-fill") await editor.fill(text)
    await info.attach("composer-input-source-and-dom", {
      body: JSON.stringify({
        input,
        expectedText: text,
        inputEvents,
        clipboardPurpose:
          input === "clipboard-paste" ? "isolated paste input fixture, not reply-copy validation" : null,
        dom: await editor.evaluate((element) => ({ html: element.innerHTML, text: element.textContent })),
      }),
      contentType: "application/json",
    })
    expect(state.prompts).toEqual([])
    await page.locator('[data-action="prompt-submit"]:visible').click()
    await expect.poll(() => state.prompts.length).toBe(1)
    await info.attach("composer-captured-prompt-request", {
      body: JSON.stringify(state.prompts),
      contentType: "application/json",
    })
    // Exact comparison deliberately does not normalize whitespace or blank runs.
    expect(state.prompts).toEqual([
      {
        sessionID,
        body: expect.objectContaining({ prompt: expect.objectContaining({ text }) }),
      },
    ])
  })
}

test("the submit SVG changes between Send and Stop as the same Web composer becomes busy and idle", async ({
  page,
}) => {
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  const state = await setup(page, undefined, false)
  await transport.waitForConnection()
  const button = page.locator('[data-action="prompt-submit"]')
  const editor = page.locator('[data-component="prompt-input"]')
  await expect(button).toHaveAttribute("aria-label", "Send")
  await expect(button.locator("svg use")).toHaveAttribute("href", "#stodex-icon-arrow-up")
  await transport.send({
    directory: session().directory,
    payload: {
      id: "evt_submit_icon_busy",
      type: "session.status",
      properties: { sessionID, status: { type: "busy" } },
    },
  })
  await expect(button).toHaveAttribute("aria-label", "Stop")
  await expect(button).toHaveAttribute("data-icon", "stop")
  await expect(button.locator("svg use")).toHaveAttribute("href", "#stodex-icon-stop")
  await editor.fill("A pending follow-up")
  await expect(button).toHaveAttribute("aria-label", "Send")
  await expect(button.locator("svg use")).toHaveAttribute("href", "#stodex-icon-arrow-up")
  await editor.fill("")
  await expect(button).toHaveAttribute("aria-label", "Stop")
  await expect(button.locator("svg use")).toHaveAttribute("href", "#stodex-icon-stop")
  await transport.send({
    directory: session().directory,
    payload: {
      id: "evt_submit_icon_idle",
      type: "session.status",
      properties: { sessionID, status: { type: "idle" } },
    },
  })
  await expect(button).toHaveAttribute("aria-label", "Send")
  await expect(button.locator("svg use")).toHaveAttribute("href", "#stodex-icon-arrow-up")
  await expect(button).toBeDisabled()
  expect(state.writes.some((path) => /\/(prompt|prompt_async|interrupt|command)$/.test(path))).toBe(false)
})

test("the submit SVG follows idle and busy sessions when switching retained Web tabs", async ({ page }) => {
  await page.addInitScript(
    ({ server, ids }) =>
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify(ids.map((sessionId) => ({ type: "session", server, sessionId }))),
      ),
    { server: fixture.serverKey, ids: [sessionID, alternateID] },
  )
  const state = await setup(page)
  const button = page.locator('[data-action="prompt-submit"]')
  for (const id of [sessionID, alternateID, sessionID, alternateID, sessionID]) {
    await page.locator(`.web-session-sidebar a[data-action="history-session-select"][href="${href(id)}"]`).click()
    await expect(page).toHaveURL(href(id))
    await expect(button).toHaveAttribute("aria-label", id === sessionID ? "Stop" : "Send")
    await expect(button.locator("svg use")).toHaveAttribute(
      "href",
      id === sessionID ? "#stodex-icon-stop" : "#stodex-icon-arrow-up",
    )
    if (id === sessionID) {
      await button.hover()
      await expect(page.locator('[data-component="tooltip-v2"]')).toBeVisible()
    }
  }
  expect(state.writes.some((path) => /\/(prompt|prompt_async|interrupt|command)$/.test(path))).toBe(false)
})

test("the submit SVG stays consistent after model picker Escape, Send and retained session switches", async ({
  page,
}) => {
  await page.addInitScript(
    ({ server, ids }) =>
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify(ids.map((sessionId) => ({ type: "session", server, sessionId }))),
      ),
    { server: fixture.serverKey, ids: [sessionID, alternateID] },
  )
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  const state = await setup(page, undefined, false)
  await transport.waitForConnection()
  const status = { [sessionID]: { type: "idle" }, [alternateID]: { type: "idle" } }
  await page.route(/\/session\/status(?:\?.*)?$/, (route) => route.fulfill({ json: status }))
  const editor = page.locator('[data-component="prompt-input"]')
  const button = page.locator('[data-action="prompt-submit"]')
  const inspectModel = async () => {
    await page.locator('[data-action="prompt-model"]').click()
    await expect(page.locator('[data-option-key="stodex:claude-opus-4-6"]')).toHaveAttribute(
      "data-selected-model",
      "true",
    )
    await page.keyboard.press("Escape")
  }
  const inspectButton = async (busy: boolean) => {
    await expect(button).toHaveCount(1)
    await expect(button.locator("svg use")).toHaveCount(1)
    // Read one button atomically so an unrelated icon or a later state cannot
    // accidentally satisfy separate attribute assertions.
    await expect
      .poll(() =>
        button.evaluate((element) => ({
          label: element.getAttribute("aria-label"),
          icon: element.getAttribute("data-icon"),
          href: element.querySelector("svg use")?.getAttribute("href"),
        })),
      )
      .toEqual({
        label: busy ? "Stop" : "Send",
        icon: busy ? "stop" : "arrow-up",
        href: busy ? "#stodex-icon-stop" : "#stodex-icon-arrow-up",
      })
  }

  await inspectModel()
  await editor.fill("Review this retained session after inspecting its model")
  await inspectButton(false)
  expect(state.choices).toEqual([])
  await button.click()
  await expect.poll(() => state.prompts.length).toBe(1)
  expect(state.choices).toEqual([
    {
      sessionID,
      model: { providerID: "stodex", id: "claude-opus-4-6" },
      directory: session().directory,
    },
  ])
  const choicesAfterSend = structuredClone(state.choices)
  await expect(editor).toHaveText("")
  status[sessionID].type = "busy"
  await transport.send({
    directory: session().directory,
    payload: {
      id: "evt_picker_escape_submit_busy",
      type: "session.status",
      properties: { sessionID, status: status[sessionID] },
    },
  })
  await inspectButton(true)
  await inspectModel()
  for (const id of [alternateID, sessionID, alternateID, sessionID]) {
    await page.locator(`.web-session-sidebar a[data-action="history-session-select"][href="${href(id)}"]`).click()
    await expect(page).toHaveURL(href(id))
    await inspectModel()
    await inspectButton(id === sessionID)
  }
  expect(state.choices).toEqual(choicesAfterSend)
  expect(state.prompts).toHaveLength(1)
  expect(state.prompts[0].sessionID).toBe(sessionID)
  expect(state.writes.some((path) => /\/(interrupt|command)$/.test(path))).toBe(false)
})

for (const action of ["Send", "Enter"] as const) {
  test(`model arguments through ${action} use the real selection boundary, aliases and configured default`, async ({
    page,
  }) => {
    const state = await setup(page)
    for (const [index, value] of [
      "/model local/luna",
      "/models luna",
      "/model LOCAL LUNA",
      "/models default",
    ].entries()) {
      await submit(page, value, action)
      await expect.poll(() => state.choices.length).toBe(index + 1)
      await expect(
        page.getByRole("button", { name: index === 3 ? "Claude Opus 4.6" : "Local Luna", exact: true }),
      ).toBeVisible()
    }
    expect(
      state.choices.map((entry) => [entry.sessionID, entry.model.providerID, entry.model.id, entry.directory]),
    ).toEqual([
      ...Array.from({ length: 3 }, () => [sessionID, "local", "luna", session().directory]),
      [sessionID, "stodex", "claude-opus-4-6", session().directory],
    ])
    expect(state.writes.some((path) => /\/(prompt|prompt_async|interrupt|command|config)$/.test(path))).toBe(false)
  })

  test(`/models through ${action} opens the existing picker and unknown arguments never become prompts`, async ({
    page,
  }) => {
    const state = await setup(page)
    await submit(page, "/models", action)
    await expect(page.getByRole("dialog")).toBeVisible()
    await expect(page.getByRole("dialog")).toContainText("Local Luna")
    await page.keyboard.press("Escape")
    await submit(page, "/models not-a-real-model", action)
    await expect(page.getByText("Model 'not-a-real-model' is not available", { exact: true })).toBeVisible()
    await expect(page.locator('[data-component="prompt-input"]')).toHaveText("/models not-a-real-model")
    expect(state.choices).toEqual([])
    expect(state.writes.some((path) => /\/(prompt|prompt_async|interrupt|command|config)$/.test(path))).toBe(false)
  })
}

test("a following prompt waits for model confirmation and uses the confirmed model", async ({ page }) => {
  const hold = Promise.withResolvers<void>()
  const state = await setup(page, hold.promise, false)
  try {
    await submit(page, "/model local/luna", "Send")
    await expect.poll(() => state.choices.length).toBe(1)
    await submit(page, "Continue using the selected model", "Send")
    expect(state.writes.some((path) => path.endsWith("/prompt"))).toBe(false)
    hold.resolve()
    await expect.poll(() => state.writes.some((path) => path.endsWith("/prompt"))).toBe(true)
    expect(state.prompts).toEqual([
      {
        sessionID,
        body: expect.objectContaining({
          prompt: expect.objectContaining({ text: "Continue using the selected model" }),
        }),
      },
    ])
    expect(state.choices.every((entry) => entry.model.providerID === "local" && entry.model.id === "luna")).toBe(true)
  } finally {
    hold.resolve()
  }
})

test("an old model response cannot change the newly active session", async ({ page }) => {
  const hold = Promise.withResolvers<void>()
  const state = await setup(page, hold.promise, false)
  try {
    await submit(page, "/model local/luna", "Send")
    await expect.poll(() => state.choices.length).toBe(1)
    await submit(page, "/resume", "Enter")
    await page
      .getByRole("dialog")
      .getByRole("option", { name: /Other model conversation/ })
      .click()
    await expect(page).toHaveURL(new RegExp(`/session/${alternateID}$`))
    hold.resolve()
    await expect(page.getByRole("button", { name: "Claude Opus 4.6", exact: true })).toBeVisible()
    await submit(page, "/model stodex/claude-opus-4-6", "Send")
    await expect.poll(() => state.choices.length).toBe(2)
    expect(state.choices.map((entry) => entry.sessionID)).toEqual([sessionID, alternateID])
  } finally {
    hold.resolve()
  }
})

test("stop while a prompt waits for model confirmation prevents its admission", async ({ page }) => {
  const hold = Promise.withResolvers<void>()
  const state = await setup(page, hold.promise, false)
  await page.route(/\/api\/session\/[^/]+\/interrupt(?:\?.*)?$/, (route) => route.fulfill({ json: { cancelled: [] } }))
  try {
    await submit(page, "/model local/luna", "Send")
    await expect.poll(() => state.choices.length).toBe(1)
    await submit(page, "Do not admit after stop", "Send")
    await submit(page, "/stop", "Enter")
    await expect.poll(() => state.writes.some((path) => path.endsWith("/interrupt"))).toBe(true)
    hold.resolve()
    await expect(page.getByRole("button", { name: "Local Luna", exact: true })).toBeVisible()
    expect(state.writes.some((path) => path.endsWith("/prompt"))).toBe(false)
  } finally {
    hold.resolve()
  }
})

test("a rejected model write preserves the old selection and reports the backend error", async ({ page }) => {
  const state = await setup(page)
  await page.route(/\/api\/session\/[^/]+\/model(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 409, json: { message: "Requested model is unavailable" } }),
  )
  await submit(page, "/model local/luna", "Send")
  await expect(page.getByText("Requested model is unavailable", { exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "Claude Opus 4.6", exact: true })).toBeVisible()
  expect(state.writes.some((path) => /\/(prompt|prompt_async|interrupt|command|config)$/.test(path))).toBe(false)
})

test("model selection in a new draft does not create or mutate a saved conversation", async ({ page }) => {
  const state = await setup(page)
  await submit(page, "/new", "Enter")
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await submit(page, "/models local/luna", "Send")
  await expect(page.getByRole("button", { name: "Local Luna", exact: true })).toBeVisible()
  expect(state.choices).toEqual([])
  expect(state.writes.some((path) => path === "/session" || /\/(prompt|prompt_async|command|config)$/.test(path))).toBe(
    false,
  )
})

test("a real picker commits before closing and its immediate prompt waits for server model confirmation", async ({
  page,
}) => {
  const hold = Promise.withResolvers<void>()
  const state = await setup(page, hold.promise, false)
  await page.locator('[data-component="prompt-input"]').fill("Use the clicked Luna model")
  const style = await retainClosingPicker(page)
  try {
    await page.locator('[data-action="prompt-model"]').click()
    await page.locator('[data-option-key="local:luna"]').click()
    await expect(page.locator('[data-component="menu-v2-content"][data-closed]')).toHaveCount(1)
    await page.locator('[data-action="prompt-submit"]').click()
    await expect.poll(() => state.choices.length).toBe(1)
    expect(state.choices[0].model).toMatchObject({ providerID: "local", id: "luna" })
    expect(state.prompts).toEqual([])
    hold.resolve()
    await expect.poll(() => state.prompts.length).toBe(1)
    expect(state.prompts[0]).toEqual({
      sessionID,
      body: expect.objectContaining({ prompt: expect.objectContaining({ text: "Use the clicked Luna model" }) }),
    })
    expect(state.choices.every((item) => item.model.id === "luna")).toBe(true)
  } finally {
    hold.resolve()
    await style.evaluate((element) => element.parentNode?.removeChild(element))
  }
})

for (const phase of ["closing", "detached"] as const) {
  test(`a model picker reopened immediately with its previous menu ${phase} keeps its menu and search focus`, async ({
    page,
  }) => {
    const state = await setup(page, undefined, false)
    const style = await retainClosingPicker(page)
    const trigger = page.locator('[data-action="prompt-model"]')
    const menu = page.locator('[data-component="menu-v2-content"][data-expanded]')
    try {
      await trigger.click()
      await page.locator('[data-option-key="local:luna"]').click()
      await expect(trigger).toHaveAccessibleName("Local Luna")
      const closing = await page.locator('[data-component="menu-v2-content"][data-closed]').elementHandle()
      if (!closing) throw new Error("The selected model's closing menu must still be mounted")
      // Exercise both the still-closing layer and the delayed-focus window after
      // its actual CSS animation ends, without replacing RAF or DOM visibility.
      if (phase === "detached") {
        await closing.evaluate((element) => element.getAnimations().forEach((animation) => animation.finish()))
        await page.waitForFunction((element) => !element.isConnected, closing, { polling: "raf" })
      }
      if (phase === "closing") expect(await closing.evaluate((element) => element.isConnected)).toBe(true)
      // Model variants can resize the toolbar after selection. Target the real
      // trigger rather than coordinates captured before that layout update.
      await trigger.click()
      await page.locator(".web-effort-model").click()
      await expect(trigger).toHaveAttribute("aria-expanded", "true")
      await expect(menu).toBeVisible()
      const search = menu.getByRole("textbox")
      await expect(search).toBeFocused()
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            const sample = (remaining: number) =>
              requestAnimationFrame(() => (remaining ? sample(remaining - 1) : resolve()))
            sample(5)
          }),
      )
      await expect(trigger).toHaveAttribute("aria-expanded", "true")
      await expect(menu).toBeVisible()
      await expect(search).toBeFocused()
      await search.fill("Luna")
      await expect(menu.locator('[data-option-key="local:luna"]')).toHaveAttribute("data-selected-model", "true")
      expect(state.choices).toEqual([])
      expect(state.prompts).toEqual([])
      await search.press("Escape")
      await expect(trigger).toHaveAttribute("aria-expanded", "false")
    } finally {
      await style.evaluate((element) => element.parentNode?.removeChild(element))
    }
  })
}

test("draft picker Luna survives immediate creation with a different server default", async ({ page }) => {
  const hold = Promise.withResolvers<void>()
  const state = await setup(page, hold.promise, false)
  const created = session({
    id: "ses_picker_new",
    title: "Picker-created conversation",
    model: { providerID: "local", id: "terra" },
  })
  const creations: unknown[] = []
  await page.route(/\/session(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    creations.push(route.request().postDataJSON())
    state.sessions.push(created)
    await route.fulfill({ json: created })
  })
  await submit(page, "/new", "Enter")
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await page.locator('[data-component="prompt-input"]').fill("Create with the clicked Luna model")
  const style = await retainClosingPicker(page)
  try {
    await page.locator('[data-action="prompt-model"]').click()
    await page.locator('[data-option-key="local:luna"]').click()
    await expect(page.locator('[data-component="menu-v2-content"][data-closed]')).toHaveCount(1)
    await page.locator('[data-action="prompt-submit"]').click()
    await expect.poll(() => state.choices.length).toBe(1)
    expect(creations).toHaveLength(1)
    expect(created.model).toEqual({ providerID: "local", id: "terra" })
    expect(state.choices[0]).toMatchObject({ sessionID: created.id, model: { providerID: "local", id: "luna" } })
    expect(state.prompts).toEqual([])
    hold.resolve()
    await expect.poll(() => state.prompts.length).toBe(1)
    expect(state.prompts[0].sessionID).toBe(created.id)
    expect(created.model).toMatchObject({ providerID: "local", id: "luna" })
    expect(state.choices.every((item) => item.model.id === "luna")).toBe(true)
  } finally {
    hold.resolve()
    await style.evaluate((element) => element.parentNode?.removeChild(element)).catch(() => undefined)
  }
})

test("a selected picker model remains committed while its real browser tab is hidden and restored", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Real tab visibility is verified in Chromium")
  const state = await setup(page, undefined, false)
  await submit(page, "/new", "Enter")
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  const style = await retainClosingPicker(page)
  const covering = await context.newPage()
  const sessions = await Promise.all([context.newCDPSession(page), context.newCDPSession(covering)])
  try {
    // Playwright enables focus emulation on its own main-frame CDP session.
    // Disabling it on these separately attached sessions does not establish
    // that the original session's emulation was cleared; require real hidden.
    await Promise.all(sessions.map((session) => session.send("Emulation.setFocusEmulationEnabled", { enabled: false })))
    await page.bringToFront()
    await page.locator('[data-action="prompt-model"]').click()
    await page.locator('[data-option-key="local:luna"]').click()
    await expect(page.locator('[data-component="menu-v2-content"][data-closed]')).toHaveCount(1)
    await covering.bringToFront()
    const targets = await Promise.all(sessions.map((session) => session.send("Target.getTargetInfo")))
    await sessions[1]!.send("Target.activateTarget", { targetId: targets[1]!.targetInfo.targetId })
    const hidden = await page
      .waitForFunction(() => document.visibilityState === "hidden", undefined, { polling: 100, timeout: 3_000 })
      .then(
        () => true,
        (error: unknown) => {
          if (error instanceof Error && error.name === "TimeoutError") return false
          throw error
        },
      )
    if (!hidden) {
      await test.info().attach("native-tab-visibility", {
        contentType: "application/json",
        body: JSON.stringify(
          await Promise.all(
            sessions.map(async (session, index) => ({
              target: targets[index]!.targetInfo.targetId,
              window: await session.send("Browser.getWindowForTarget", {
                targetId: targets[index]!.targetInfo.targetId,
              }),
              visibility: await (index === 0 ? page : covering).evaluate(() => document.visibilityState),
            })),
          ),
        ),
      })
    }
    test.skip(
      !hidden,
      "This automation-launched browser did not expose real background-tab visibility; native verification remains required",
    )
    expect(await page.evaluate(() => document.visibilityState)).toBe("hidden")
    await expect(page.locator('[data-action="prompt-model"]')).toContainText("Local Luna")
    expect(state.choices).toEqual([])
    expect(state.prompts).toEqual([])
    await page.bringToFront()
    await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe("visible")
    await style.evaluate((element) => element.parentNode?.removeChild(element))
    await expect(page.locator('[data-component="menu-v2-content"][data-closed]')).toHaveCount(0)
    await page.locator('[data-action="prompt-model"]').click()
    await expect(page.locator('[data-option-key="local:luna"]')).toHaveAttribute("data-selected-model", "true")
    await page.keyboard.press("Escape")
    expect(state.writes.some((item) => item === "/session" || /\/(model|prompt|prompt_async)$/.test(item))).toBe(false)
  } finally {
    await Promise.all(
      sessions.map(async (session) => {
        await session.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined)
        await session.detach().catch(() => undefined)
      }),
    )
    await covering.close()
    await page.bringToFront()
    await style.evaluate((element) => element.parentNode?.removeChild(element)).catch(() => undefined)
  }
})

test("a selected picker model remains committed while its native browser window is minimized and restored", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Native window visibility is verified in Chromium")
  const state = await setup(page, undefined, false)
  await submit(page, "/new", "Enter")
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  const style = await retainClosingPicker(page)
  const session = await context.newCDPSession(page)
  try {
    // This target belongs to the test's launched browser. Never enumerate or
    // connect to another Chrome instance to obtain a window to minimize.
    const window = await session
      .send("Browser.getWindowForTarget")
      .catch((error: unknown) => ({ error: String(error) }))
    if ("error" in window) {
      await test.info().attach("native-window-unavailable", { body: window.error, contentType: "text/plain" })
      test.skip(true, "This automation-launched browser did not expose the test page's native window")
      return
    }
    const restore = async () => {
      await session.send("Browser.setWindowBounds", { windowId: window.windowId, bounds: { windowState: "normal" } })
      await session.send("Browser.setWindowBounds", {
        windowId: window.windowId,
        bounds: {
          left: window.bounds.left,
          top: window.bounds.top,
          width: window.bounds.width,
          height: window.bounds.height,
        },
      })
      if (window.bounds.windowState && window.bounds.windowState !== "normal")
        await session.send("Browser.setWindowBounds", {
          windowId: window.windowId,
          bounds: { windowState: window.bounds.windowState },
        })
    }
    const changed = { window: false }
    try {
      // This attached session is separate from Playwright's main-frame CDP
      // session; setting false here does not prove its focus emulation cleared.
      await session.send("Emulation.setFocusEmulationEnabled", { enabled: false })
      await page.bringToFront()
      await page.locator('[data-action="prompt-model"]').click()
      await page.locator('[data-option-key="local:luna"]').click()
      await expect(page.locator('[data-component="menu-v2-content"][data-closed]')).toHaveCount(1)
      const minimized = await session
        .send("Browser.setWindowBounds", { windowId: window.windowId, bounds: { windowState: "minimized" } })
        .then(
          () => {
            changed.window = true
            return { error: "" }
          },
          (error: unknown) => ({ error: String(error) }),
        )
      const hidden =
        !minimized.error &&
        (await page
          .waitForFunction(() => document.visibilityState === "hidden", undefined, { polling: 100, timeout: 3_000 })
          .then(
            () => true,
            (error: unknown) => {
              if (error instanceof Error && error.name === "TimeoutError") return false
              throw error
            },
          ))
      const observed = await session.send("Browser.getWindowBounds", { windowId: window.windowId })
      await test.info().attach("native-window-visibility", {
        contentType: "application/json",
        body: JSON.stringify({
          windowId: window.windowId,
          original: window.bounds,
          minimized: observed.bounds,
          error: minimized.error,
          visibility: await page.evaluate(() => document.visibilityState),
        }),
      })
      test.skip(
        !hidden || observed.bounds.windowState !== "minimized",
        "This automation-launched browser did not expose both a minimized native window and real hidden visibility",
      )
      expect(await page.evaluate(() => document.visibilityState)).toBe("hidden")
      await expect(page.locator('[data-action="prompt-model"]')).toContainText("Local Luna")
      expect(state.choices).toEqual([])
      expect(state.prompts).toEqual([])
      if (changed.window) await restore()
      await page.bringToFront()
      await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe("visible")
      await style.evaluate((element) => element.parentNode?.removeChild(element))
      await expect(page.locator('[data-component="menu-v2-content"][data-closed]')).toHaveCount(0)
      await page.locator('[data-action="prompt-model"]').click()
      await expect(page.locator('[data-option-key="local:luna"]')).toHaveAttribute("data-selected-model", "true")
      await page.keyboard.press("Escape")
      expect(state.writes.some((item) => item === "/session" || /\/(model|prompt|prompt_async)$/.test(item))).toBe(
        false,
      )
    } finally {
      if (changed.window) await restore()
    }
  } finally {
    await session.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined)
    await session.detach().catch(() => undefined)
    await page.bringToFront().catch(() => undefined)
    await style.evaluate((element) => element.parentNode?.removeChild(element)).catch(() => undefined)
  }
})

function retainClosingPicker(page: Page) {
  // A real CSS exit animation keeps the menu mounted. No RAF or visibility
  // globals are replaced; the actual picker and submit handlers still run.
  return page.addStyleTag({
    content: `
    @keyframes picker-audit-exit { from { opacity: .01 } to { opacity: 0 } }
    [data-component="menu-v2-content"][data-closed] {
      animation: picker-audit-exit 30s linear both !important;
      pointer-events: none !important;
    }
  `,
  })
}
