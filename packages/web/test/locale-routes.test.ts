import { afterAll, expect, mock, test } from "bun:test"
import { exactLocale, matchLocale } from "../src/i18n/locales"
import type { MiddlewareHandler } from "astro"

mock.module("astro:middleware", () => ({ defineMiddleware: (handler: MiddlewareHandler) => handler }))
mock.module("astro:content", () => ({ getCollection: async () => [] }))
const { onRequest } = await import("../src/middleware")
const { GET } = await import("../src/pages/[...slug].md")
afterAll(() => mock.restore())

const route = async (path: string, headers: HeadersInit = {}) => {
  const request = new Request(`https://docs.example.test${path}`, { headers })
  const response = await onRequest(
    { request, url: new URL(request.url) } as Parameters<typeof onRequest>[0],
    async () => new Response("next"),
  )
  if (!response) throw new Error("Middleware did not return a response")
  return response
}

test.each([
  "__proto__",
  "constructor",
  "toString",
  "toLocaleString",
  "frank",
  "english",
  "not-a-language",
  "zhfake",
  "ptfake",
  "",
])("locale matching rejects unsupported names and object properties: %s", (value) => {
  expect(exactLocale(value)).toBeNull()
  expect(matchLocale(value)).toBeNull()
})
test.each([
  ["en-US", "root"],
  ["FR-ca", "fr"],
  ["zh-Hant-HK", "zh-tw"],
  ["zh-Hans-CN", "zh-cn"],
  ["pt-PT", "pt-br"],
  ["no-NO", "nb"],
  ["nb-NO", "nb"],
  ["bs-BA", "bs"],
] as const)("matches primary language and Chinese script for %s", (input, expected) => {
  expect(matchLocale(input)).toBe(expected)
})
test.each(["0", "", "NaN", "Infinity", "2", "-1", "0.7junk"])(
  "ignores invalid or refused language quality %s",
  async (quality) => {
    const response = await route("/docs/", { "accept-language": `fr;q=${quality}, de;q=0.4` })
    expect(response.headers.get("location")).toBe("https://docs.example.test/docs/de/")
  },
)
test("valid locale cookie overrides Accept-Language and preserves query and fragment", async () => {
  const response = await route("/docs/?q=tool#section", { cookie: "oc_locale=zh%2Dtw", "accept-language": "fr" })
  expect(response.headers.get("location")).toBe("https://docs.example.test/docs/zh-tw/?q=tool#section")
})
test.each(["%", "constructor", "frank"])("invalid cookie falls back to Accept-Language: %s", async (value) => {
  const response = await route("/docs/", { cookie: `oc_locale=${value}`, "accept-language": "de" })
  expect(response.headers.get("location")).toBe("https://docs.example.test/docs/de/")
})
test("an explicit alias normalizes once and sets the matching cookie", async () => {
  const response = await route("/docs/zht/agents?q=1#tools")
  expect(response.headers.get("location")).toBe("https://docs.example.test/docs/zh-tw/agents?q=1#tools")
  expect(response.headers.get("set-cookie")).toContain("oc_locale=zh-tw;")
  expect(await (await route("/docs/zh-tw/agents?q=1#tools")).text()).toBe("next")
})
test("prototype-like docs segments are ordinary paths", async () => {
  expect(await (await route("/docs/constructor")).text()).toBe("next")
})

test("unavailable Ukrainian docs use the English fallback", async () => {
  expect(matchLocale("uk-UA")).toBe("root")
  expect(await (await route("/docs/", { cookie: "oc_locale=uk" })).text()).toBe("next")
  const response = await route("/docs/uk/cli?q=1#example")
  expect(response.headers.get("location")).toBe("https://docs.example.test/docs/cli?q=1#example")
})
test("localized missing markdown returns 404 without a non-ASCII HTTP reason phrase", async () => {
  const response = await GET({
    params: { slug: "missing" },
    locals: { t: () => "未找到页面" },
  } as unknown as Parameters<typeof GET>[0])
  expect(response.status).toBe(404)
  expect(await response.text()).toBe("未找到页面")
  expect(response.statusText).not.toBe("未找到页面")
})
