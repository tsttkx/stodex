import { expect, test } from "bun:test"
import { pluralKey, type UiPluralKey } from "./plural"

const keys: UiPluralKey[] = [
  "ui.common.file",
  "ui.common.question",
  "ui.messagePart.context.read",
  "ui.messagePart.context.search",
  "ui.messagePart.context.list",
  "ui.sessionTurn.diffs.changed",
]

test.each([
  ["en", [0, 1, 2], ["other", "one", "other"]],
  ["fr", [0, 1, 2, 1_000_000], ["one", "one", "other", "many"]],
  ["pt-BR", [0, 1, 2], ["one", "one", "other"]],
  [
    "ru",
    [0, 1, 2, 5, 11, 12, 14, 21, 22, 25, 101, 111],
    ["many", "one", "few", "many", "many", "many", "many", "one", "few", "many", "one", "many"],
  ],
  ["uk", [1, 2, 5, 11, 21, 22], ["one", "few", "many", "many", "one", "few"]],
  [
    "pl",
    [0, 1, 2, 5, 11, 12, 21, 22, 25, 101],
    ["many", "one", "few", "many", "many", "many", "many", "few", "many", "many"],
  ],
  ["bs", [0, 1, 2, 5, 11, 21, 22], ["other", "one", "few", "other", "other", "one", "few"]],
  [
    "ar",
    [0, 1, 2, 3, 10, 11, 99, 100, 102, 103, 111],
    ["zero", "one", "two", "few", "few", "many", "many", "other", "other", "few", "many"],
  ],
  ["zh-Hans", [0, 1, 2], ["other", "other", "other"]],
] as const)("selects %s cardinal categories at count boundaries", (locale, counts, categories) => {
  for (const [index, count] of counts.entries()) {
    expect(pluralKey(locale, "ui.common.file", count)).toBe(`ui.common.file.${categories[index]}`)
  }
})

test.each([
  ["ru", 2, ["файла", "вопроса", "2 чтения", "2 поиска", "2 списка", "2 изменённых файла"]],
  ["ru", 21, ["файл", "вопрос", "21 чтение", "21 поиск", "21 список", "21 изменённый файл"]],
  ["uk", 22, ["файли", "питання", "22 читання", "22 пошуки", "22 списки", "22 змінені файли"]],
  ["pl", 5, ["plików", "pytań", "5 odczytów", "5 wyszukiwań", "5 list", "5 zmienionych plików"]],
  ["bs", 5, ["datoteka", "pitanja", "5 čitanja", "5 pretraga", "5 lista", "5 izmijenjenih datoteka"]],
  ["ar", 2, ["ملفان", "سؤالان", "2 قراءتان", "2 عمليتا بحث", "2 قائمتان", "2 ملفان معدلان"]],
  ["ar", 11, ["ملفًا", "سؤالًا", "11 قراءة", "11 عملية بحث", "11 قائمة", "11 ملفًا معدلًا"]],
] as const)("renders %s dictionary forms for %i", async (locale, count, expected) => {
  const { dict } = await import(`./${locale}.ts`)
  expect(keys.map((key) => dict[pluralKey(locale, key, count)].replace("{{count}}", String(count)))).toEqual([
    ...expected,
  ])
})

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
])("%s provides every category with the original count placeholder", async (locale) => {
  const { dict } = await import(`./${locale}.ts`)
  for (const key of [...keys, "ui.sessionTurn.diffs.more", "ui.question.subtitle.answered"]) {
    for (const category of ["zero", "one", "two", "few", "many", "other"]) {
      const value: string = dict[`${key}.${category}`]
      expect(value.trim().length).toBeGreaterThan(0)
      expect(value.includes("{{count}}")).toBe(!key.startsWith("ui.common."))
    }
  }
})

test.each([
  ["en", "ui.sessionTurn.diffs.more", 1, "+1 more file"],
  ["en", "ui.sessionTurn.diffs.more", 2, "+2 more files"],
  ["br", "ui.question.subtitle.answered", 1, "1 respondida"],
  ["es", "ui.question.subtitle.answered", 1, "1 respondida"],
  ["fr", "ui.question.subtitle.answered", 1, "1 répondue"],
  ["fr", "ui.question.subtitle.answered", 2, "2 répondues"],
  ["pl", "ui.question.subtitle.answered", 1, "1 odpowiedź"],
  ["pl", "ui.question.subtitle.answered", 5, "5 odpowiedzi"],
  ["uk", "ui.question.subtitle.answered", 1, "1 відповідь"],
  ["uk", "ui.question.subtitle.answered", 22, "22 відповіді"],
  ["uk", "ui.question.subtitle.answered", 25, "25 відповідей"],
] as const)("%s translates %s at %i", async (locale, key, count, expected) => {
  const { dict } = await import(`./${locale}.ts`)
  const intl = locale === "br" ? "pt-BR" : locale
  expect(dict[pluralKey(intl, key, count)].replace("{{count}}", String(count))).toBe(expected)
})
