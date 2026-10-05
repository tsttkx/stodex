import { expect, test } from "@playwright/test"
import { mockOpenCodeServer } from "../../utils/mock-server"
import { expectSessionTitle } from "../../utils/waits"
import { fixture, pageMessages } from "./session-timeline-stress.fixture"
import { installStressSessionTabs, stressSessionHref } from "./timeline-test-helpers"

for (const value of [
  { locale: "en", count: 1, todo: "0 of 1 todo completed", question: "{{current}} of 1 question" },
  { locale: "br", count: 1, todo: "0 de 1 tarefa concluída", question: "{{current}} de 1 pergunta" },
  { locale: "fr", count: 2, todo: "0 sur 2 tâches terminées", question: "{{current}} sur 2 questions" },
  { locale: "ru", count: 21, todo: "Выполнено 0 из 21 задачи", question: "{{current}} из 21 вопроса" },
  { locale: "pl", count: 1, todo: "Ukończono 0 z 1 zadania", question: "{{current}} z 1 pytania" },
  { locale: "bs", count: 2, todo: "0 od 2 zadatka završeno", question: "{{current}} od 2 pitanja" },
  { locale: "ar", count: 2, todo: "تم إكمال 0 من 2 مهمتين", question: "{{current}} من 2 سؤالين" },
  { locale: "ja", count: 2, todo: "2 個中 0 個の Todo が完了", question: "2 問中 {{current}} 問" },
]) {
  for (const kind of ["todo", "question"] as const) {
    test(`progress count ${kind} ${value.locale}-${value.count}`, async ({ page }) => {
      await page.addInitScript((locale) => {
        localStorage.setItem("opencode.global.dat:language", JSON.stringify({ locale }))
        localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      }, value.locale)
      await mockOpenCodeServer(page, {
        directory: fixture.directory,
        project: fixture.project,
        provider: fixture.provider,
        sessions: fixture.sessions,
        pageMessages,
        sessionStatus: kind === "todo" ? { [fixture.sourceID]: { type: "busy" } } : {},
        todos: () =>
          kind === "todo"
            ? Array.from({ length: value.count }, (_, index) => ({
                content: `Task ${index + 1}`,
                status: "pending",
                priority: "medium",
              }))
            : [],
        questions:
          kind === "question"
            ? [
                {
                  id: "question-progress-count",
                  sessionID: fixture.sourceID,
                  questions: Array.from({ length: value.count }, (_, index) => ({
                    header: `Question ${index + 1}`,
                    question: `Question ${index + 1}?`,
                    options: [{ label: "First", description: "First option" }],
                  })),
                },
              ]
            : [],
      })
      await installStressSessionTabs(page, { sessionIDs: [fixture.sourceID] })
      await page.goto(stressSessionHref(fixture.sourceID))
      await expectSessionTitle(page, fixture.expected.sourceTitle)
      if (kind === "question") {
        const title = page.locator('[data-slot="question-header-title"]')
        await expect(title).toHaveText(value.question.replace("{{current}}", "1"))
        if (value.count === 1) return
        await page.locator('[data-slot="question-progress-segment"]').nth(1).click()
        await expect(title).toHaveText(value.question.replace("{{current}}", "2"))
        return
      }
      const label = page.locator('[data-action="session-todo-toggle"] > span[aria-label]')
      await expect(label).toHaveAttribute("aria-label", value.todo)
      const counters = label.locator('[data-component="animated-number"]')
      await expect(counters).toHaveCount(2)
      await expect(counters.nth(value.locale === "ja" ? 1 : 0)).toHaveAttribute("aria-label", "0")
      await expect(counters.nth(value.locale === "ja" ? 0 : 1)).toHaveAttribute("aria-label", String(value.count))
      if (value.locale !== "ru") return
      const original = await counters.first().elementHandle()
      await page.keyboard.press("Control+,")
      await page.locator('[data-action="settings-language"]').click()
      await page.getByRole("option", { name: "English", exact: true }).click()
      await page.keyboard.press("Escape")
      await expect(label).toHaveAttribute("aria-label", "0 of 21 todos completed")
      expect(
        await original!.evaluate(
          (node) =>
            node === document.querySelector('[data-action="session-todo-toggle"] [data-component="animated-number"]'),
        ),
      ).toBe(true)
    })
  }
}
