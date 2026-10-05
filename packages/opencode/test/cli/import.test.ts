import { test, expect } from "bun:test"
import {
  parseShareUrl,
  shouldAttachShareAuthHeaders,
  transformShareData,
  type ShareData,
} from "../../src/cli/cmd/import"

// parseShareUrl tests
test("parses valid share URLs", () => {
  expect(parseShareUrl("https://opncd.ai/share/Jsj3hNIW")).toBe("Jsj3hNIW")
  expect(parseShareUrl("https://custom.example.com/share/abc123")).toBe("abc123")
  expect(parseShareUrl("http://localhost:3000/share/test_id-123")).toBe("test_id-123")
})

test("rejects invalid URLs", () => {
  expect(parseShareUrl("https://opncd.ai/s/Jsj3hNIW")).toBeNull() // legacy format
  expect(parseShareUrl("https://opncd.ai/share/")).toBeNull()
  expect(parseShareUrl("https://opncd.ai/share/id/extra")).toBeNull()
  expect(parseShareUrl("not-a-url")).toBeNull()
})

test("only attaches share auth headers for same-origin URLs", () => {
  expect(shouldAttachShareAuthHeaders("https://control.example.com/share/abc", "https://control.example.com")).toBe(
    true,
  )
  expect(shouldAttachShareAuthHeaders("https://other.example.com/share/abc", "https://control.example.com")).toBe(false)
  expect(shouldAttachShareAuthHeaders("https://control.example.com:443/share/abc", "https://control.example.com")).toBe(
    true,
  )
  expect(shouldAttachShareAuthHeaders("not-a-url", "https://control.example.com")).toBe(false)
})

// transformShareData tests
test("transforms share data to storage format", () => {
  const data: ShareData[] = [
    {
      type: "session",
      data: {
        id: "ses_1",
        slug: "test",
        projectID: "global",
        directory: "/exported",
        title: "Test",
        version: "test",
        time: { created: 1, updated: 1 },
      },
    },
    {
      type: "message",
      data: {
        id: "msg_1",
        sessionID: "ses_1",
        role: "user",
        agent: "general",
        model: { providerID: "test", modelID: "test" },
        time: { created: 1 },
      },
    },
    { type: "part", data: { id: "prt_1", sessionID: "ses_1", messageID: "msg_1", type: "text", text: "first" } },
    { type: "part", data: { id: "prt_2", sessionID: "ses_1", messageID: "msg_1", type: "text", text: "second" } },
  ]

  const result = transformShareData(data)!

  expect(result.info.id).toBe("ses_1")
  expect(result.messages).toHaveLength(1)
  expect(result.messages[0].parts).toHaveLength(2)
})

test("returns null for invalid share data", () => {
  expect(transformShareData([])).toBeNull()
  expect(transformShareData([{ type: "message", data: {} }])).toBeNull()
  expect(transformShareData([{ type: "session", data: { id: "s" } }])).toBeNull() // no messages
})
