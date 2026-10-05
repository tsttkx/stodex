import { expect, test } from "bun:test"
import {
  cookie,
  detectFromAcceptLanguage,
  fromDocsPathname,
  localeFromCookieHeader,
  localeFromRequest,
  detectFromLanguages,
  route,
  docs,
} from "../src/lib/language"
import { localizeError } from "../src/lib/form-error"

test.each(["%", "%E0%A4%A", "%FF"])("invalid locale cookie encoding %s falls back to request language", (value) => {
  expect(localeFromCookieHeader(`oc_locale=${value}`)).toBeNull()
  expect(
    localeFromRequest(
      new Request("https://console.example.test/", {
        headers: { cookie: `oc_locale=${value}`, "accept-language": "zh-CN" },
      }),
    ),
  ).toBe("zh")
})
test.each(["zh", "de", "zht"] as const)("valid %s cookie retains precedence", (locale) => {
  expect(localeFromCookieHeader(cookie(locale))).toBe(locale)
  expect(
    localeFromRequest(
      new Request("https://console.example.test/", { headers: { cookie: cookie(locale), "accept-language": "en" } }),
    ),
  ).toBe(locale)
})
test.each(["constructor", "__proto__", "toString"])(
  "inherited name %s is not a documentation locale or translated error",
  (value) => {
    expect(fromDocsPathname(`/docs/${value}/intro`)).toBeNull()
    expect(localizeError(() => "unexpected translation", value)).toBe(value)
  },
)
test.each(["fr;q=0", "fr;q=bogus,de;q=0.7", "fr;q=2,de;q=0.7", "fr;q=-1,de;q=0.7"])(
  "ignores unusable language quality values in %s",
  (header) => {
    expect(detectFromAcceptLanguage(header)).toBe(header === "fr;q=0" ? "en" : "de")
  },
)
test("keeps valid language quality ordering and translated form errors", () => {
  expect(detectFromAcceptLanguage("zh-CN;q=0.8,de;q=0.9,en;q=0.5")).toBe("de")
  expect(localizeError((key) => key, "Invalid plan")).toBe("error.invalidPlan")
})

test.each(["derp", "frankenstein", "italian", "zhongwen", "unknown"])(
  "language prefix %s is not a valid locale tag",
  (value) => {
    expect(detectFromLanguages([value, "ja-JP"])).toBe("ja")
    expect(detectFromAcceptLanguage(`${value},ja-JP;q=0.8`)).toBe("ja")
  },
)

test.each([
  ["zh-Hant-TW", "zht"],
  ["zh-CN", "zh"],
  ["pt-BR", "br"],
  ["nb-NO", "no"],
  ["de-DE", "de"],
] as const)("regional tag %s still selects %s", (tag, locale) => {
  expect(detectFromLanguages([tag])).toBe(locale)
})

test("language selection changes an existing documentation locale including English", () => {
  expect(route("en", "/docs/zh-cn/intro?tab=1#start")).toBe("/docs/intro?tab=1#start")
  expect(route("fr", "/docs/zh-cn/intro?tab=1#start")).toBe("/docs/fr/intro?tab=1#start")
  expect(route("de", "/docs/en/intro")).toBe("/docs/de/intro")
  expect(route("en", "/docs/zh-cn/")).toBe("/docs/")
  expect(route("en", "/docs/zh-cn")).toBe("/docs")
})

test("proxy documentation resolution still respects an explicit path locale", () => {
  expect(docs("en", "/docs/zh-cn/intro")).toBe("/docs/zh-cn/intro")
  expect(docs("fr", "/docs/zh-cn/intro")).toBe("/docs/zh-cn/intro")
})

test("Ukrainian console keeps its language while docs fall back to English", () => {
  expect(route("uk", "/zen")).toBe("/uk/zen")
  expect(route("uk", "/docs/cli?x=1#usage")).toBe("/docs/cli?x=1#usage")
  expect(route("uk", "/docs/uk/cli")).toBe("/docs/cli")
  expect(docs("uk", "/docs/cli")).toBe("/docs/cli")
})
