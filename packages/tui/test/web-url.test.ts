import { expect, test } from "bun:test"
import { webUrl } from "../src-ink/web-url"

test.each([
  ["http://127.0.0.1:58212", "http://127.0.0.1:58212/"],
  ["http://0.0.0.0:4100", "http://127.0.0.1:4100/"],
  ["http://[::]:4100", "http://[::1]:4100/"],
  ["https://example.test/stodex/", "https://example.test/stodex/"],
])("shows the actual browser address for %s", (url, expected) => {
  expect(webUrl({ url })).toBe(expected)
})

test("uses the current connection credentials without changing the transport URL", () => {
  const first = { url: "http://127.0.0.1:49152/", headers: { Authorization: `Basic ${btoa("stodex:first-secret")}` } }
  const second = {
    url: "http://127.0.0.1:49153/",
    headers: new Headers({ authorization: `Basic ${btoa("stodex:second:secret")}` }),
  }
  expect(new URL(webUrl(first)!).searchParams.get("auth_token")).toBe(btoa("stodex:first-secret"))
  expect(new URL(webUrl(second)!).searchParams.get("auth_token")).toBe(btoa("stodex:second:secret"))
  expect(new URL(webUrl(second)!).port).toBe("49153")
  expect(first.url).toBe("http://127.0.0.1:49152/")
})

test.each(["", "not a URL", "file:///tmp/socket", "javascript:alert(1)"])(
  "does not offer a browser link for %s",
  (url) => {
    expect(webUrl({ url })).toBeUndefined()
  },
)

test("does not convert unrelated authorization schemes into Basic credentials", () => {
  expect(webUrl({ url: "https://example.test/base/", headers: [["authorization", "Bearer abc"]] })).toBe(
    "https://example.test/base/",
  )
})
