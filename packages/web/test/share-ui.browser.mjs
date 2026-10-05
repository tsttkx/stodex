import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { writeFile } from "node:fs/promises"
import assert from "node:assert/strict"
const require = createRequire(import.meta.url)
const consoleRequire = createRequire(new URL("../../console/app/package.json", import.meta.url))
const { build, preview } = await import(pathToFileURL(consoleRequire.resolve("vite")).href)
const startRequire = createRequire(consoleRequire.resolve("@solidjs/start/config"))
const { default: solid } = await import(pathToFileURL(startRequire.resolve("vite-plugin-solid")).href)
const { chromium, expect } = require("@playwright/test")
const config = {
  configFile: false,
  root: fileURLToPath(new URL("./fixture/share-ui", import.meta.url)),
  plugins: [solid()],
  build: { outDir: fileURLToPath(new URL("../.tmp/share-ui", import.meta.url)), emptyOutDir: true },
  preview: { host: "127.0.0.1", port: 23101, strictPort: true },
}
await build(config)
const server = await preview(config)
const browser = await chromium.launch({ headless: true })
const results = []
async function check(name, run) {
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", (route) =>
    new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort(),
  )
  try {
    await run(page)
    assert.deepEqual(errors, [])
    await expect(page.getByText("Fixture render error", { exact: true })).toHaveCount(0)
    results.push({ name, status: "pass" })
  } catch (error) {
    results.push({ name, status: "fail", error: String(error) })
  } finally {
    await page.close()
  }
  console.log(results.at(-1))
}
const base = "http://127.0.0.1:23101/"
try {
  await check("provider icon follows changed model and size", async (page) => {
    await page.goto(base)
    const icon = page.locator('[data-test="provider"] svg')
    await expect(icon).toHaveAttribute("width", "16")
    const before = await icon.innerHTML()
    await page.getByRole("button", { name: "Change provider", exact: true }).click()
    await expect(icon).toHaveAttribute("width", "24")
    assert.notEqual(await icon.innerHTML(), before)
  })
  for (const target of ["copy", "anchor", "part"]) {
    await check(`${target} clipboard pending/rejection/success are truthful`, async (page) => {
      await page.addInitScript(() =>
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: () =>
              new Promise((resolve, reject) =>
                document.addEventListener(
                  "fixture-clipboard",
                  (event) => (event.detail ? resolve() : reject(new Error("Fixture denied"))),
                  { once: true },
                ),
              ),
          },
        }),
      )
      await page.goto(base)
      const box = page.locator(`[data-test="${target}"]`)
      const control = box
        .locator(target === "copy" ? "button" : target === "part" ? '[data-slot="anchor"] a' : "a")
        .first()
      const copied = () => box.locator('[data-copied], [data-status="copied"]')
      await box.hover()
      await control.click()
      assert.equal(await copied().count(), 0)
      await page.evaluate(() => document.dispatchEvent(new CustomEvent("fixture-clipboard", { detail: false })))
      await expect(copied()).toHaveCount(0)
      await control.click()
      await page.evaluate(() => document.dispatchEvent(new CustomEvent("fixture-clipboard", { detail: true })))
      await expect(copied()).toHaveCount(1)
      await page.getByRole("button", { name: "Unmount", exact: true }).click()
    })
  }
  await check("missing Clipboard API leaves all controls usable", async (page) => {
    await page.addInitScript(() =>
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }),
    )
    await page.goto(base)
    await page.locator('[data-test="copy"]').hover()
    await page.locator('[data-test="copy"] button').click()
    await page.locator('[data-test="anchor"] a').click()
    await page.locator('[data-test="part"] [data-slot="anchor"] a').click()
    await expect(page.locator('[data-copied], [data-status="copied"]')).toHaveCount(0)
  })
  for (const target of ["bash", "markdown"])
    await check(`${target} remains collapsible after expansion`, async (page) => {
      await page.goto(base)
      const box = page.locator(`[data-test="${target}"]`)
      await box.getByRole("button", { name: "Show more", exact: true }).click()
      await expect(box.getByRole("button", { name: "Show less", exact: true })).toBeVisible()
      await page.waitForTimeout(100)
      await box.getByRole("button", { name: "Show less", exact: true }).click()
      await expect(box.getByRole("button", { name: "Show more", exact: true })).toBeVisible()
    })
  await check("mobile diff retains added and removed empty lines", async (page) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(base)
    const rows = page.locator('[data-test="diff"] [data-component="mobile"] [data-diff-type]')
    await expect(rows).toHaveCount(4)
  })
  for (const value of ["not-an-array", [null, { status: "pending", content: "Valid item", id: "todo_fixture" }]])
    await check(`malformed todo input remains renderable: ${JSON.stringify(value)}`, async (page) => {
      await page.goto(`${base}?todos=${encodeURIComponent(JSON.stringify(value))}`)
      await expect(page.getByText("Fixture copy", { exact: true })).toHaveCount(0)
      if (Array.isArray(value)) await expect(page.getByText("Valid item", { exact: true })).toBeVisible()
    })
  for (const language of ["fixture-unknown-language", "constructor", "__proto__"])
    await check(`code panel renders unsupported language ${language} as text`, async (page) => {
      await page.goto(`${base}?lang=${encodeURIComponent(language)}`)
      await expect(page.locator('[data-test="code"] pre code')).toHaveText("<safe> & fixture")
      await expect(page.locator('[data-test="code"] safe')).toHaveCount(0)
    })
  await check("clipboard retries ignore stale completions and renew feedback expiry", async (page) => {
    await page.addInitScript(() => {
      let sequence = 0
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: () =>
            new Promise((resolve, reject) => {
              document.addEventListener(
                `fixture-copy-${++sequence}`,
                (event) => (event.detail ? resolve() : reject(new Error("Fixture denied"))),
                { once: true },
              )
            }),
        },
      })
    })
    await page.goto(base)
    const box = page.locator('[data-test="copy"]')
    await box.hover()
    await page.clock.install()
    const button = box.locator("button")
    await button.click()
    await button.click()
    await page.evaluate(() => document.dispatchEvent(new CustomEvent("fixture-copy-2", { detail: true })))
    await expect(button).toHaveAttribute("data-copied", "true")
    await page.evaluate(() => document.dispatchEvent(new CustomEvent("fixture-copy-1", { detail: false })))
    await expect(button).toHaveAttribute("data-copied", "true")
    await page.clock.runFor(1500)
    await button.click()
    await page.evaluate(() => document.dispatchEvent(new CustomEvent("fixture-copy-3", { detail: true })))
    await expect(button).toHaveAttribute("data-copied", "true")
    await page.clock.runFor(600)
    await expect(button).toHaveAttribute("data-copied", "true")
    await page.clock.runFor(1500)
    await expect(button).not.toHaveAttribute("data-copied", "true")
  })
  await check("HTTP API uses ws and reconnects only while the share is mounted", async (page) => {
    const sockets = []
    await page.routeWebSocket("**/share_poll?**", (socket) => sockets.push(socket))
    await page.clock.install()
    await page.goto(`${base}?mode=share`)
    await expect.poll(() => sockets.length).toBe(1)
    assert.equal(new URL(sockets[0].url()).protocol, "ws:")
    await sockets[0].close()
    await page.waitForTimeout(50)
    await page.clock.runFor(2100)
    await expect.poll(() => sockets.length).toBe(2)
    await page.getByRole("button", { name: "Unmount", exact: true }).click()
    await page.waitForTimeout(50)
    await page.clock.runFor(5000)
    assert.equal(sockets.length, 2)
  })
  await check("unmount cannot start a new secure WebSocket connection", async (page) => {
    const sockets = []
    await page.routeWebSocket("**/share_poll?**", (socket) => sockets.push(socket))
    await page.clock.install()
    await page.goto(`${base}?mode=share&api=${encodeURIComponent("https://127.0.0.1:23101")}`)
    await expect.poll(() => sockets.length).toBe(1)
    assert.equal(new URL(sockets[0].url()).protocol, "wss:")
    await page.getByRole("button", { name: "Unmount", exact: true }).click()
    await page.waitForTimeout(50)
    await page.clock.runFor(5000)
    assert.equal(sockets.length, 1)
  })
  await check("parts received before message metadata survive and update without duplicates", async (page) => {
    const sockets = []
    await page.routeWebSocket("**/share_poll?**", (socket) => sockets.push(socket))
    await page.goto(`${base}?mode=share`)
    await expect.poll(() => sockets.length).toBe(1)
    const part = { type: "text", id: "prt_early", messageID: "msg_early", sessionID: "ses_fixture", text: "Early text" }
    const send = (key, content) => sockets[0].send(JSON.stringify({ key, content }))
    send("session/part/ses_fixture/msg_early/prt_early", part)
    send("session/message/ses_fixture/msg_early", {
      id: "msg_early",
      role: "user",
      sessionID: "ses_fixture",
      agent: "general",
      model: { providerID: "fixture", modelID: "fixture" },
      time: { created: 1 },
    })
    await expect(page.getByText("Early text", { exact: true })).toBeVisible()
    send("session/part/ses_fixture/msg_early/prt_early", { ...part, text: "Updated text" })
    await expect(page.getByText("Updated text", { exact: true })).toHaveCount(1)
    await expect(page.getByText("Early text", { exact: true })).toHaveCount(0)
  })
  for (const corrupt of [
    { role: "assistant", tokens: undefined },
    { role: "assistant", path: undefined },
    { role: "assistant", time: undefined },
    { role: "assistant", cost: "unknown" },
    { role: "user", sessionID: "ses_other" },
  ])
    await check(`invalid message cannot poison the live share: ${JSON.stringify(corrupt)}`, async (page) => {
      const sockets = []
      await page.routeWebSocket("**/share_poll?**", (socket) => sockets.push(socket))
      await page.goto(`${base}?mode=share`)
      await expect.poll(() => sockets.length).toBe(1)
      const send = (key, content) => sockets[0].send(JSON.stringify({ key, content }))
      const valid = {
        id: "msg_valid",
        sessionID: "ses_fixture",
        role: "assistant",
        agent: "general",
        mode: "general",
        parentID: "",
        modelID: "fixture",
        providerID: "fixture",
        path: { cwd: "/project", root: "/project" },
        time: { created: 1 },
        cost: 0,
        tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        parts: [
          { id: "prt_valid", messageID: "msg_valid", sessionID: "ses_fixture", type: "text", text: "Original answer" },
        ],
      }
      send("session/message/ses_fixture/msg_valid", valid)
      await expect(page.getByText("Original answer", { exact: true })).toBeVisible()
      send("session/message/ses_fixture/msg_valid", {
        ...valid,
        ...corrupt,
        parts: [{ ...valid.parts[0], text: "Corrupt answer" }],
      })
      await page.waitForTimeout(100)
      await expect(page.getByText("Original answer", { exact: true })).toBeVisible()
      await expect(page.getByText("Corrupt answer", { exact: true })).toHaveCount(0)
      send("session/part/ses_fixture/msg_valid/prt_valid", { ...valid.parts[0], text: "Recovered answer" })
      await expect(page.getByText("Recovered answer", { exact: true })).toBeVisible()
    })
  await check("malformed parts and info preserve valid state and allow later updates", async (page) => {
    const sockets = []
    await page.routeWebSocket("**/share_poll?**", (socket) => sockets.push(socket))
    await page.goto(`${base}?mode=share`)
    await expect.poll(() => sockets.length).toBe(1)
    const send = (key, content) => sockets[0].send(JSON.stringify({ key, content }))
    const part = {
      id: "prt_valid",
      messageID: "msg_valid",
      sessionID: "ses_fixture",
      type: "text",
      text: "Valid user text",
    }
    send("session/message/ses_fixture/msg_valid", {
      id: "msg_valid",
      role: "user",
      sessionID: "ses_fixture",
      time: { created: 1 },
      parts: [null, part, { ...part, id: "prt_bad", type: "tool" }],
    })
    await expect(page.getByText("Valid user text", { exact: true })).toBeVisible()
    send("session/part/ses_fixture/msg_valid/prt_valid", { ...part, type: "tool" })
    send("session/info/ses_fixture", { id: "ses_fixture", title: "Broken", time: {} })
    await page.waitForTimeout(100)
    await expect(page.getByRole("heading", { name: "Fixture share" })).toBeVisible()
    await expect(page.getByText("Valid user text", { exact: true })).toBeVisible()
    send("session/part/ses_fixture/msg_wrong/prt_valid", { ...part, text: "Wrong path" })
    await page.waitForTimeout(100)
    await expect(page.getByText("Wrong path", { exact: true })).toHaveCount(0)
    send("session/part/ses_fixture/msg_valid/prt_valid", { ...part, text: "Recovered user text" })
    await expect(page.getByText("Recovered user text", { exact: true })).toBeVisible()
  })
} finally {
  await browser.close()
  await new Promise((resolve, reject) => server.httpServer.close((error) => (error ? reject(error) : resolve())))
  await writeFile(
    fileURLToPath(new URL("../.tmp/share-ui-results.json", import.meta.url)),
    JSON.stringify(results, null, 2),
  )
}
if (results.some((result) => result.status === "fail")) process.exitCode = 1
