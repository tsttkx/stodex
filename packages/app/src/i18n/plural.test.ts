import { expect, test } from "bun:test"
import { resolveTemplate } from "@solid-primitives/i18n"
import { pluralKey, type AppPluralKey } from "./plural"

const keys: AppPluralKey[] = [
  "session.review.filesChanged",
  "session.review.change",
  "session.followupDock.summary",
  "session.revertDock.summary",
  "workspace.reset.archived",
]

test.each([
  "en",
  "ar",
  "br",
  "bs",
  "da",
  "de",
  "es",
  "fr",
  "ja",
  "ko",
  "no",
  "pl",
  "ru",
  "uk",
  "th",
  "tr",
  "zh",
  "zht",
])("%s provides every App plural category and preserves the supplied count", async (locale) => {
  const { dict } = await import(`./${locale}.ts`)
  for (const key of keys) {
    for (const category of ["zero", "one", "two", "few", "many", "other"]) {
      const text: string = dict[`${key}.${category}`]
      expect(text.trim().length).toBeGreaterThan(0)
      expect(text.includes("{{count}}")).toBe(key !== "session.review.change")
    }
  }
  for (const key of ["session.todo.progress", "session.question.progress"]) {
    for (const category of ["zero", "one", "two", "few", "many", "other"]) {
      const text: string = dict[`${key}.${category}`]
      expect(text.trim().length).toBeGreaterThan(0)
      expect(text.includes("{{total}}")).toBe(true)
      expect(text.includes(key === "session.todo.progress" ? "{{done}}" : "{{current}}")).toBe(true)
    }
  }
})

test.each([
  ["en", 1, "0 of 1 todo completed", "1 of 1 question"],
  ["en", 2, "0 of 2 todos completed", "1 of 2 questions"],
  ["fr", 1, "0 sur 1 tâche terminée", "1 sur 1 question"],
  ["fr", 2, "0 sur 2 tâches terminées", "1 sur 2 questions"],
  ["br", 1, "0 de 1 tarefa concluída", "1 de 1 pergunta"],
  ["ru", 21, "Выполнено 0 из 21 задачи", "1 из 21 вопроса"],
  ["ru", 22, "Выполнено 0 из 22 задач", "1 из 22 вопросов"],
  ["pl", 1, "Ukończono 0 z 1 zadania", "1 z 1 pytania"],
  ["pl", 2, "Ukończono 0 z 2 zadań", "1 z 2 pytań"],
  ["bs", 2, "0 od 2 zadatka završeno", "1 od 2 pitanja"],
  ["ar", 2, "تم إكمال 0 من 2 مهمتين", "1 من 2 سؤالين"],
  ["ja", 2, "2 個中 0 個の Todo が完了", "2 問中 1 問"],
] as const)("%s progress grammar follows total %i", async (locale, total, todo, question) => {
  const { dict } = await import(`./${locale}.ts`)
  const intl = locale === "br" ? "pt-BR" : locale
  expect(resolveTemplate(dict[pluralKey(intl, "session.todo.progress", total)], { done: 0, total })).toBe(todo)
  expect(resolveTemplate(dict[pluralKey(intl, "session.question.progress", total)], { current: 1, total })).toBe(
    question,
  )
})

test.each([
  ["en", "session.review.filesChanged", 1, "1 File Changed"],
  ["en", "session.review.filesChanged", 2, "2 Files Changed"],
  ["ru", "session.review.change", 21, "Изменение"],
  ["ru", "session.followupDock.summary", 2, "2 сообщения в очереди"],
  ["ru", "session.followupDock.summary", 21, "21 сообщение в очереди"],
  ["ru", "session.revertDock.summary", 2, "2 сообщения возвращены"],
  ["ru", "workspace.reset.archived", 21, "21 сессия будет архивирована."],
  ["ru", "workspace.reset.archived", 22, "22 сессии будут архивированы."],
  ["ru", "workspace.reset.archived", 25, "25 сессий будет архивировано."],
  ["uk", "session.followupDock.summary", 22, "22 повідомлення в черзі"],
  ["uk", "workspace.reset.archived", 22, "22 сесії буде заархівовано."],
  ["pl", "session.review.change", 5, "Zmian"],
  ["pl", "session.revertDock.summary", 5, "5 cofniętych wiadomości"],
  ["pl", "workspace.reset.archived", 2, "Zostaną zarchiwizowane 2 sesje."],
  ["bs", "session.followupDock.summary", 2, "2 poruke na čekanju"],
  ["bs", "workspace.reset.archived", 2, "2 sesije će biti arhivirane."],
  ["ar", "session.review.change", 2, "تغييران"],
  ["ar", "session.review.filesChanged", 11, "تم تغيير 11 ملفًا"],
  ["ar", "session.followupDock.summary", 11, "11 رسالة في الانتظار"],
  ["ar", "workspace.reset.archived", 2, "ستتم أرشفة 2 جلستين."],
  ["br", "session.review.filesChanged", 1, "1 Arquivo Alterado"],
  ["fr", "session.review.filesChanged", 0, "0 fichier modifié"],
  ["zh", "workspace.reset.archived", 21, "将归档 21 个会话。"],
] as const)("%s renders %s at %i", async (locale, key, count, expected) => {
  const { dict } = await import(`./${locale}.ts`)
  expect(dict[pluralKey(locale === "br" ? "pt-BR" : locale, key, count)].replace("{{count}}", String(count))).toBe(
    expected,
  )
})
