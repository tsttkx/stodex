import { describe, expect, test } from "bun:test"
import { dict, translate } from "./i18n"
import { LOCALES, type Locale } from "./lib/language"

describe("lab model counts", () => {
  const cases: [Locale, number, string][] = [
    ["en", 1, "Explore 1 Acme model used in OpenCode"],
    ["en", 2, "Explore 2 Acme models used in OpenCode"],
    ["ru", 1, "Изучайте 1 модель Acme, используемую в OpenCode"],
    ["ru", 2, "Изучайте 2 модели Acme, используемые в OpenCode"],
    ["ru", 5, "Изучайте 5 моделей Acme, используемых в OpenCode"],
    ["ru", 21, "Изучайте 21 модель Acme, используемую в OpenCode"],
    ["uk", 22, "Досліджуйте 22 моделі Acme, що використовуються в OpenCode"],
    ["pl", 1, "Przeglądaj 1 model Acme używany w OpenCode"],
    ["pl", 2, "Przeglądaj 2 modele Acme używane w OpenCode"],
    ["pl", 12, "Przeglądaj 12 modeli Acme używanych w OpenCode"],
    ["pl", 22, "Przeglądaj 22 modele Acme używane w OpenCode"],
    ["ar", 2, "استكشف نموذجَي Acme المستخدمَين في OpenCode (2)"],
    ["ar", 3, "استكشف 3 نماذج من Acme مستخدمة في OpenCode"],
    ["ar", 11, "استكشف 11 نموذجًا من Acme مستخدمًا في OpenCode"],
    ["br", 1, "Explore 1 modelo da Acme usado no OpenCode"],
    ["de", 1, "Erkunde 1 Acme-Modell, das in OpenCode verwendet wird"],
    ["es", 1, "Explora 1 modelo de Acme usado en OpenCode"],
    ["fr", 1, "Explorez 1 modèle Acme utilisé dans OpenCode"],
    ["it", 1, "Esplora 1 modello Acme usato in OpenCode"],
    ["no", 1, "Utforsk 1 Acme-modell brukt i OpenCode"],
    ["da", 1, "Udforsk 1 Acme-model brugt i OpenCode"],
    ["zh", 1, "探索 OpenCode 中使用的 1 个 Acme 模型"],
    ["tr", 1, "OpenCode'da kullanılan 1 Acme modelini keşfedin"],
  ]
  test.each(cases)("%s with %i models", (locale, count, expected) => {
    expect(translate(locale, "lab.heroPrefix", { count, lab: "Acme" })).toBe(expected)
  })

  test.each([...LOCALES])("%s preserves count and lab through category boundaries", (locale) => {
    for (const count of [0, 1, 2, 3, 5, 11, 21, 22, 100, 101, 102]) {
      const text = translate(locale, "lab.heroPrefix", { count, lab: "Example Lab" })
      expect(text).toContain(String(count))
      expect(text).toContain("Example Lab")
      expect(text).not.toContain("{{")
    }
    expect(translate(locale, "lab.heroPrefix")).toBe(dict(locale)["lab.heroPrefix"])
    expect(translate(locale, "lab.title", { lab: "Example Lab" })).toContain("Example Lab")
    expect(translate(locale, "lab.title")).toContain("{{lab}}")
  })
})
