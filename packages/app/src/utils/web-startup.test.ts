import { expect, test } from "bun:test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { webStartupLocation } from "./web-startup"
import { webDraftHref } from "./session-route"
import { ServerConnection } from "@/context/server"

test("fresh browser draft preserves its server and directory instead of reusing a legacy draft", () => {
  const server = "http://127.0.0.1:4453"
  const href = webDraftHref(ServerConnection.Key.make(server), "D:\\项目 空间\\a&b?#")
  const result = webStartupLocation(`${server}${href}&auth_token=test-token`, server)
  const target = new URL(result.href, server)
  expect(result.explicit).toBe(true)
  expect(target.pathname).toBe("/new-session")
  expect(target.searchParams.get("serverKey")).toBe(base64Encode(server))
  expect(target.searchParams.get("directory")).toBe("D:\\项目 空间\\a&b?#")
  expect(target.searchParams.has("auth_token")).toBe(false)
})

test("CLI session launch uses its server and removes credentials and launch selectors", () => {
  const server = "http://127.0.0.1:53348"
  const url = new URL(server)
  url.searchParams.set("auth_token", "test-token")
  url.searchParams.set("directory", "D:\\ts4")
  url.searchParams.set("session", "ses_current")
  expect(webStartupLocation(url.href, server)).toEqual({
    href: `/server/${base64Encode(server)}/session/ses_current`,
    explicit: true,
  })
})

test("directory-only launch opens a draft route with the exact Unicode path", () => {
  const server = "http://127.0.0.1:53348"
  const directory = "D:\\项目 空间\\a&b?#"
  const url = new URL(server)
  url.searchParams.set("directory", directory)
  expect(webStartupLocation(url.href, server)).toEqual({
    href: `/${base64Encode(directory)}/session`,
    explicit: true,
  })
})

test("ordinary routes preserve navigation and auth-only links stay on their existing page", () => {
  const server = "https://example.test"
  expect(webStartupLocation(`${server}/new-session?draftId=draft_a#section`, server)).toEqual({
    href: "/new-session?draftId=draft_a#section",
    explicit: false,
  })
  expect(webStartupLocation(`${server}/?auth_token=test-token&other=value`, server)).toEqual({
    href: "/?other=value",
    explicit: true,
  })
})

test("malformed session IDs cannot inject route segments or override a valid directory", () => {
  const server = "http://localhost:4096"
  const directory = "/work/project"
  const url = new URL(server)
  url.searchParams.set("session", "ses_bad/../../other")
  url.searchParams.set("directory", directory)
  expect(webStartupLocation(url.href, server).href).toBe(`/${base64Encode(directory)}/session`)
})
