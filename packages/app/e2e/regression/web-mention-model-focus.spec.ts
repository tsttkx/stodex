import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

test.beforeEach(async ({ page }) => {
  const current = session()
  await mockStodexServer(page, {
    sessions: [current],
    directory: current.directory,
    project: fixture.project,
    provider: {
      ...fixture.provider,
      all: fixture.provider.all.map((provider) => ({
        ...provider,
        models: Object.fromEntries(
          Object.entries(provider.models).map(([id, model]) => [
            id,
            {
              ...model,
              cost: { input: 1, output: 1 },
            },
          ]),
        ),
      })),
    },
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: "idle" } },
  })
  await page.route(
    (url) => url.pathname === "/find/file",
    (route) => route.fulfill({ json: ["complete-note.txt"] }),
  )
  await page.addInitScript((server) => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(page.locator('[data-action="prompt-model"]')).toBeVisible()
})

for (const inputMethod of ["fill", "keyboard"] as const) {
  for (const closing of ["natural", "still-animating"] as const) {
    test(`file completion replaces the whole query after model Escape with ${inputMethod} while ${closing}`, async ({
      page,
    }, info) => {
      const input = page.locator('[data-component="prompt-input"]')
      // Establish the real empty-draft caret which the model menu saves on blur.
      await input.fill("")
      const style =
        closing === "still-animating"
          ? await page.addStyleTag({
              content: `
                @keyframes mention-picker-exit { from { opacity: .01 } to { opacity: 0 } }
                [data-component="menu-v2-content"][data-closed] {
                  animation: mention-picker-exit 30s linear both !important;
                  pointer-events: none !important;
                }
              `,
            })
          : undefined
      try {
        await page.locator('[data-action="prompt-model"]').click()
        await page.getByPlaceholder("Select model", { exact: true }).press("Escape")
        const exiting =
          closing === "still-animating"
            ? await page.locator('[data-component="menu-v2-content"][data-closed]').elementHandle()
            : null
        if (closing === "still-animating") expect(exiting).not.toBeNull()
        if (inputMethod === "fill") await input.fill("@complete-note")
        if (inputMethod === "keyboard") {
          await input.click()
          await input.pressSequentially("@complete-note")
        }
        const option = page.getByRole("button", { name: "/ complete-note.txt", exact: true })
        await expect(option).toBeVisible()
        if (exiting) {
          // Finish the actual CSS exit animation after editing has resumed. This
          // exposes delayed focus restoration without replacing RAF or the DOM.
          await exiting.evaluate((element) => element.getAnimations().forEach((animation) => animation.finish()))
          await page.waitForFunction((element) => !element.isConnected, exiting, { polling: "raf" })
          await page.evaluate(
            () =>
              new Promise<void>((resolve) => {
                const frame = (remaining: number) =>
                  requestAnimationFrame(() => (remaining ? frame(remaining - 1) : resolve()))
                frame(5)
              }),
          )
        }
        await info.attach("composer-before-file-selection", {
          body: JSON.stringify(
            await input.evaluate((element) => {
              const selection = window.getSelection()
              const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : undefined
              if (range && element.contains(range.startContainer)) {
                range.selectNodeContents(element)
                range.setEnd(selection!.getRangeAt(0).startContainer, selection!.getRangeAt(0).startOffset)
              }
              return {
                text: element.textContent,
                focused: document.activeElement === element,
                caret: range?.toString().length,
              }
            }),
          ),
          contentType: "application/json",
        })
        await option.click()
        await expect(input.locator('[data-type="file"]')).toHaveAttribute("data-path", "complete-note.txt")
        expect(await input.textContent()).toBe("@complete-note.txt ")
        await input.pressSequentially("请检查附件。")
        expect(await input.textContent()).toBe("@complete-note.txt 请检查附件。")
        await expect(input.locator('[data-type="file"]')).toHaveCount(1)
      } finally {
        await style?.evaluate((element) => element.parentNode?.removeChild(element))
      }
    })
  }
}
