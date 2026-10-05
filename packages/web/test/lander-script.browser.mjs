import assert from "node:assert/strict"
import { readFile, writeFile } from "node:fs/promises"
import { chromium, expect } from "@playwright/test"
import ts from "typescript"

const source = await readFile(new URL("../src/components/Lander.astro", import.meta.url), "utf8")
const scripts = [...source.matchAll(/<script>([\s\S]*?)<\/script>/g)]
assert.equal(scripts.length, 1)
const script = ts.transpileModule(scripts[0][1], { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText
const browser = await chromium.launch({ headless: true })
const results = []
async function check(name, run) {
  const page = await browser.newPage()
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  try {
    await page.clock.install()
    await page.setContent('<button class="command" data-command="npm install -g opencode-ai">Copy</button>')
    await page.evaluate(() => {
      let attempt = 0
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: () =>
            new Promise((resolve, reject) => {
              document.addEventListener(
                `copy-${++attempt}`,
                (event) => (event.detail ? resolve() : reject(new Error("Denied"))),
                { once: true },
              )
            }),
        },
      })
    })
    await page.addScriptTag({ content: script })
    await run(page, page.getByRole("button", { name: "Copy", exact: true }))
    assert.deepEqual(errors, [])
    results.push({ name, status: "pass" })
  } catch (error) {
    results.push({ name, status: "fail", error: String(error) })
  } finally {
    await page.close()
  }
  console.log(results.at(-1))
}
try {
  await check(
    "inactive Lander script handles pending, denied and successful clipboard writes",
    async (page, button) => {
      await button.click()
      assert.equal(await button.getAttribute("class"), "command")
      await page.evaluate(() => document.dispatchEvent(new CustomEvent("copy-1", { detail: false })))
      await expect(button).not.toHaveClass(/success/)
      await button.click()
      await page.evaluate(() => document.dispatchEvent(new CustomEvent("copy-2", { detail: true })))
      await expect(button).toHaveClass(/success/)
    },
  )
  await check("repeated copy renews success without old promises or timers taking over", async (page, button) => {
    await button.click()
    await button.click()
    await page.evaluate(() => document.dispatchEvent(new CustomEvent("copy-1", { detail: true })))
    await expect(button).not.toHaveClass(/success/)
    await page.evaluate(() => document.dispatchEvent(new CustomEvent("copy-2", { detail: true })))
    await expect(button).toHaveClass(/success/)
    await page.clock.runFor(1000)
    await button.click()
    await page.evaluate(() => document.dispatchEvent(new CustomEvent("copy-3", { detail: true })))
    await page.clock.runFor(600)
    await expect(button).toHaveClass(/success/)
    await page.clock.runFor(1000)
    await expect(button).not.toHaveClass(/success/)
  })
  await check("missing Clipboard API leaves the existing control usable", async (page, button) => {
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined }))
    await button.click()
    await expect(button).not.toHaveClass(/success/)
  })
} finally {
  await browser.close()
  await writeFile(new URL("../.tmp/lander-script-results.json", import.meta.url), JSON.stringify(results, null, 2))
}
if (results.some((result) => result.status === "fail")) process.exitCode = 1
