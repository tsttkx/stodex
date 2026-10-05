import { expect, test } from "@playwright/test"
import { expectSessionTitle } from "../utils/waits"
import { fixture } from "./timeline/session-timeline-stress.fixture"
import {
  installStressSessionTabs,
  installTimelineSettings,
  mockStressTimeline,
  stressSessionHref,
} from "./timeline/timeline-test-helpers"

test.beforeEach(async ({ page }) => {
  await mockStressTimeline(page)
  await page.route(
    (url) => url.pathname === "/agent",
    (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify([
          { name: "build", mode: "primary" },
          { name: "alpha-review", mode: "subagent" },
        ]),
      }),
  )
  await page.route(
    (url) => url.pathname === "/find/file",
    (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify(["alpha.ts", "alpha/"]) }),
  )
  await page.route(
    (url) => url.pathname === "/experimental/resource",
    (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ remote: { name: "alpha-remote", uri: "resource://alpha", client: "remote" } }),
      }),
  )
  await installTimelineSettings(page)
  await installStressSessionTabs(page)
  await page.goto(stressSessionHref(fixture.sourceID))
  await expectSessionTitle(page, fixture.expected.sourceTitle)
})

test("at completion offers files and folders without agents", async ({ page }) => {
  const input = page.locator('[data-component="prompt-input"]')
  await input.fill("@alpha")
  await expect(page.getByRole("button", { name: "/ alpha.ts", exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "alpha/", exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "@alpha-review", exact: true })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "@alpha-remote", exact: true })).toHaveCount(0)
  await page.getByRole("button", { name: "/ alpha.ts", exact: true }).click()
  await expect(input.locator('[data-type="file"]')).toHaveAttribute("data-path", "alpha.ts")
  await expect(input.locator('[data-type="agent"]')).toHaveCount(0)
})

test("empty at completion lists current-directory files and folders", async ({ page }) => {
  const input = page.locator('[data-component="prompt-input"]')
  await input.fill("@")
  await expect(page.getByRole("button", { name: "/ alpha.ts", exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "alpha/", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "alpha/", exact: true }).click()
  await expect(input.locator('[data-type="file"]')).toHaveAttribute("data-path", "alpha/")
})

test("prompt leaves composing Shift+Enter to the IME", async ({ page }) => {
  const input = page.locator('[data-component="prompt-input"]')
  await input.fill("正在输入")
  const accepted = await input.evaluate((element) =>
    element.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        shiftKey: true,
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    ),
  )
  expect(accepted).toBe(true)
  await expect(input).toHaveText("正在输入")
  await expect(input.locator("br")).toHaveCount(0)
  await input.press("Shift+Enter")
  await expect(input.locator("br")).not.toHaveCount(0)
})

test("prompt keeps completion open while Escape cancels IME composition", async ({ page }) => {
  const input = page.locator('[data-component="prompt-input"]')
  await input.fill("@alpha")
  const file = page.getByRole("button", { name: "/ alpha.ts", exact: true })
  await expect(file).toBeVisible()
  const accepted = await input.evaluate((element) =>
    element.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    ),
  )
  expect(accepted).toBe(true)
  await expect(file).toBeVisible()
  await input.press("Escape")
  await expect(file).toHaveCount(0)
})

for (const key of ["ArrowDown", "ArrowUp", "Tab", "Enter"]) {
  test(`prompt completion leaves composing ${key} untouched`, async ({ page }) => {
    const input = page.locator('[data-component="prompt-input"]')
    await input.fill("@alpha")
    const file = page.getByRole("button", { name: "/ alpha.ts", exact: true })
    await expect(file).toBeVisible()
    const selectedClass = await file.getAttribute("class")
    expect(
      await input.evaluate(
        (element, key) =>
          element.dispatchEvent(
            new KeyboardEvent("keydown", {
              key,
              isComposing: true,
              bubbles: true,
              cancelable: true,
            }),
          ),
        key,
      ),
    ).toBe(true)
    await expect(input).toHaveText("@alpha")
    await expect(file).toHaveAttribute("class", selectedClass!)
    await input.press("Enter")
    await expect(input.locator('[data-type="file"]')).toHaveCount(1)
  })
}

for (const mode of ["composition-event", "key-code-229"]) {
  test(`prompt protects IME ${mode}`, async ({ page }) => {
    const input = page.locator('[data-component="prompt-input"]')
    await input.fill("正在输入")
    expect(
      await input.evaluate((element, mode) => {
        if (mode === "composition-event")
          element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
        return element.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            shiftKey: true,
            keyCode: mode === "key-code-229" ? 229 : 13,
            bubbles: true,
            cancelable: true,
          }),
        )
      }, mode),
    ).toBe(true)
    await expect(input).toHaveText("正在输入")
    await expect(input.locator("br")).toHaveCount(0)
    await input.dispatchEvent("compositionend")
    await input.press("Shift+Enter")
    await expect(input.locator("br")).not.toHaveCount(0)
  })
}

test("slash menu preserves composing Escape and ordinary Escape returns to the draft", async ({ page }) => {
  const input = page.locator('[data-component="prompt-input"]')
  await input.fill("Keep this draft")
  await page.locator('[data-action="prompt-attach"]').click()
  await page.getByRole("menuitem", { name: /^Commands/ }).click()
  const commands = page.getByRole("textbox", { name: "Commands", exact: true })
  await expect(commands).toBeFocused()
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
  await expect(commands).toBeFocused()
  expect(
    await commands.evaluate((element) =>
      element.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    ),
  ).toBe(true)
  await expect(commands).toBeFocused()
  await commands.press("Escape")
  await expect(commands).toHaveCount(0)
  await expect(input).toBeFocused()
  await expect(input).toHaveText("Keep this draft")
})
