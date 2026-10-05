import { test, expect } from "@playwright/test"
import type { SnapshotFileDiff } from "@opencode-ai/sdk/v2"
import { mockOpenCodeServer } from "../../utils/mock-server"
import { fixture } from "./session-timeline-stress.fixture"
import { installStressSessionTabs, stressSessionHref } from "./timeline-test-helpers"

const cases = [
  {
    locale: "en",
    count: 2,
    read: " reads",
    search: " searches",
    list: " lists",
    question: "questions",
    changed: "2 Changed files",
    answered: "2 answered",
  },
  {
    locale: "en",
    count: 11,
    read: " reads",
    search: " searches",
    list: " lists",
    question: "questions",
    changed: "11 Changed files",
    answered: "11 answered",
  },
  {
    locale: "ru",
    count: 2,
    read: " чтения",
    search: " поиска",
    list: " списка",
    question: "вопроса",
    changed: "2 изменённых файла",
    answered: "2 отвечено",
  },
  {
    locale: "ru",
    count: 21,
    read: " чтение",
    search: " поиск",
    list: " список",
    question: "вопрос",
    changed: "21 изменённый файл",
    answered: "21 отвечено",
  },
  {
    locale: "uk",
    count: 22,
    read: " читання",
    search: " пошуки",
    list: " списки",
    question: "питання",
    changed: "22 змінені файли",
    answered: "22 відповіді",
  },
  {
    locale: "pl",
    count: 5,
    read: " odczytów",
    search: " wyszukiwań",
    list: " list",
    question: "pytań",
    changed: "5 zmienionych plików",
    answered: "5 odpowiedzi",
  },
  {
    locale: "bs",
    count: 5,
    read: " čitanja",
    search: " pretraga",
    list: " lista",
    question: "pitanja",
    changed: "5 izmijenjenih datoteka",
    answered: "5 odgovoreno",
  },
  {
    locale: "ar",
    count: 2,
    read: " قراءتان",
    search: " عمليتا بحث",
    list: " قائمتان",
    question: "سؤالان",
    changed: "2 ملفان معدلان",
    answered: "تمت الإجابة عن 2",
  },
  {
    locale: "ar",
    count: 11,
    read: " قراءة",
    search: " عملية بحث",
    list: " قائمة",
    question: "سؤالًا",
    changed: "11 ملفًا معدلًا",
    answered: "تمت الإجابة عن 11",
  },
]

for (const value of cases) {
  test(`session count labels use ${value.locale} plural forms for ${value.count}`, async ({ page }) => {
    await page.addInitScript((locale) => {
      localStorage.setItem("opencode.global.dat:language", JSON.stringify({ locale }))
    }, value.locale)
    const original = fixture.messages[fixture.sourceID]
    const user = original.find((message) => message.info.role === "user")!
    const assistant = original.find((message) => message.info.role === "assistant")!
    const parts = ["read", "grep", "list"].flatMap((tool, group) =>
      Array.from({ length: value.count }, (_, index) => ({
        id: `prt_plural_${group}_${String(index).padStart(3, "0")}`,
        sessionID: fixture.sourceID,
        messageID: assistant.info.id,
        type: "tool",
        callID: `call_plural_${group}_${index}`,
        tool,
        state: {
          status: "completed",
          input: { filePath: `src/file-${index}.ts`, path: ".", pattern: "*.ts" },
          output: "Matched file",
          title: "Matched file",
          metadata: {},
          time: { start: 1700000001000, end: 1700000002000 },
        },
      })),
    )
    const messages = [
      {
        ...user,
        info: {
          ...user.info,
          summary: {
            diffs: Array.from(
              { length: value.count },
              (_, index) =>
                ({
                  file: `src/file-${index}.ts`,
                  additions: 1,
                  deletions: 0,
                  patch: `diff --git a/src/file-${index}.ts b/src/file-${index}.ts\n--- /dev/null\n+++ b/src/file-${index}.ts\n@@ -0,0 +1 @@\n+new content\n`,
                  status: "added",
                }) satisfies SnapshotFileDiff,
            ),
          },
        },
        parts: [{ ...user.parts[0], text: "Inspect these files." }],
      },
      {
        ...assistant,
        info: { ...assistant.info, parentID: user.info.id },
        parts: [
          ...parts,
          ...[false, true].map((answered, index) => ({
            ...parts[0],
            id: `prt_plural_9_question_${index}`,
            callID: `call_plural_question_${index}`,
            tool: "question",
            state: {
              ...parts[0]!.state,
              metadata: answered ? { answers: Array.from({ length: value.count }, () => ["Yes"]) } : {},
              input: {
                questions: Array.from({ length: value.count }, (_, index) => ({
                  question: `Question ${index + 1}`,
                  header: "Choice",
                  options: [{ label: "Yes", description: "Proceed" }],
                })),
              },
            },
          })),
        ],
      },
    ]
    await mockOpenCodeServer(page, {
      sessions: fixture.sessions,
      provider: fixture.provider,
      directory: fixture.directory,
      project: fixture.project,
      pageMessages: () => ({ items: messages }),
    })
    await installStressSessionTabs(page, { sessionIDs: [fixture.sourceID] })
    await page.goto(stressSessionHref(fixture.sourceID))
    const labels = page.locator('[data-slot="context-tool-group-summary"] [data-component="tool-count-label"]')
    await expect(labels).toHaveCount(3)
    for (const [index, suffix] of [value.read, value.search, value.list].entries()) {
      await expect(labels.nth(index).locator('[data-slot="tool-count-label-word"]')).toHaveText(suffix)
      await expect(labels.nth(index).locator('[data-component="animated-number"]')).toHaveAttribute(
        "aria-label",
        String(value.count),
      )
    }
    await expect(page.getByText(`${value.count} ${value.question}`, { exact: true })).toBeVisible()
    await expect(page.getByText(value.answered, { exact: true })).toBeVisible()
    await labels.first().evaluate((node) => {
      const viewport = node.closest(".scroll-view__viewport")
      if (!(viewport instanceof HTMLElement)) throw new Error("Session scroll viewport not found")
      viewport.scrollTop = viewport.scrollHeight
    })
    await expect(page.locator('[data-slot="session-turn-diffs-label"]')).toHaveText(value.changed)
    if (value.locale === "en" && value.count === 11) {
      await expect(page.locator('[data-slot="session-turn-diffs-more"]')).toHaveText("+1 more file")
      await page.locator('[data-slot="session-turn-diffs-more"]').click()
      await expect(page.locator('[data-slot="session-turn-diff-filename"]')).toHaveCount(11)
    }
  })
}
