import { describe, expect, test } from "bun:test"
import { i18n, type Key } from "../src/i18n"
import { tag, type Locale } from "../src/lib/language"
import { blackResetTimeKeys, formatResetTime, liteResetTimeKeys } from "../src/lib/format-reset-time"

const context = (locale: Locale) => ({ locale: () => tag(locale), t: (key: Key) => i18n(locale)[key] })

for (const keys of [blackResetTimeKeys, liteResetTimeKeys]) {
  describe(keys.fewSeconds, () => {
    test.each([
      ["en", 0, "a few seconds"],
      ["en", 59, "a few seconds"],
      ["en", 60, "1 minute"],
      ["en", 3600, "1 hour 0 minutes"],
      ["en", 86400, "1 day 0 hours"],
      ["ru", 120, "2 минуты"],
      ["ru", 300, "5 минут"],
      ["ru", 21 * 86400, "21 день 0 часов"],
      ["ru", 2 * 86400, "2 дня 0 часов"],
      ["ru", 22 * 3600, "22 часа 0 минут"],
      ["uk", 120, "2 хвилини"],
      ["uk", 2 * 86400, "2 дні 0 годин"],
      ["pl", 120, "2 minuty"],
      ["pl", 300, "5 minut"],
      ["pl", 2 * 3600, "2 godziny 0 minut"],
      ["br", 120, "2 minutos"],
    ] as const)("%s renders %s seconds with the correct unit forms", (locale, seconds, expected) => {
      expect(formatResetTime(seconds, context(locale), keys)).toBe(expected)
    })
  })
}
