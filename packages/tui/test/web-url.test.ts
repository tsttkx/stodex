import { expect, test } from "bun:test"
import { webUrl, webUrlLabel } from "../src-ink/web-url"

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

test.each(["D:\\ts4", "D:\\项目 空格\\a&b?#\\work", "/workspace/中文 project/a&b?#/source"])(
  "preserves the exact launch directory without creating a session for %s",
  (directory) => {
    const url = new URL(webUrl({ url: "http://127.0.0.1:53348/", directory })!)
    expect(url.searchParams.get("directory")).toBe(directory)
    expect(url.searchParams.has("session")).toBe(false)
    expect(url.hash).toBe("")
  },
)

test("keeps proxy routing and authenticated targets while following the current session", () => {
  const connection = {
    url: "https://example.test/stodex/proxy/?route=local",
    headers: { Authorization: `Basic ${btoa("stodex:test-only")}` },
    directory: "D:\\first project",
  }
  const first = new URL(webUrl(connection, "ses_first")!)
  const second = new URL(webUrl({ ...connection, directory: "D:\\第二个 & project" }, "ses_second")!)
  expect(first.pathname).toBe("/stodex/proxy/")
  expect(second.pathname).toBe(first.pathname)
  expect(second.searchParams.get("route")).toBe("local")
  expect(first.searchParams.get("session")).toBe("ses_first")
  expect(second.searchParams.get("session")).toBe("ses_second")
  expect(second.searchParams.get("directory")).toBe("D:\\第二个 & project")
  expect(second.searchParams.get("auth_token")).toBe(btoa("stodex:test-only"))
  expect(connection.directory).toBe("D:\\first project")
  expect(connection.url).toBe("https://example.test/stodex/proxy/?route=local")
  expect(webUrlLabel(second.toString())).toBe("https://example.test/stodex/proxy/")
})

test("clears stale launch selection when the live CLI returns to a directory-only draft", () => {
  const url = new URL(
    webUrl({
      url: "http://127.0.0.1:53348/?session=ses_old&directory=old",
      directory: "D:\\ts4",
    })!,
  )
  expect(url.searchParams.get("directory")).toBe("D:\\ts4")
  expect(url.searchParams.has("session")).toBe(false)
  expect(new URL(webUrl({ url: url.toString() })!).searchParams.has("directory")).toBe(false)
})

test("the short terminal label never includes credentials, query or fragment", () => {
  const url = webUrl(
    {
      url: "http://127.0.0.1:53348/",
      headers: { Authorization: `Basic ${btoa("stodex:test-only")}` },
      directory: "D:\\ts4",
    },
    "ses_live",
  )!
  expect(webUrlLabel(url)).toBe("http://127.0.0.1:53348")
  expect(webUrlLabel("https://username:password@example.test/base/?secret=test#details")).toBe(
    "https://example.test/base/",
  )
  expect(new URL(url).searchParams.get("session")).toBe("ses_live")
  expect(new URL(url).searchParams.has("auth_token")).toBe(true)
})
