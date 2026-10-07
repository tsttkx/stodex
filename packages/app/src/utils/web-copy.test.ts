import { describe, expect, test } from "bun:test"
import type { AssistantMessage, TextPart } from "@stodex-ai/sdk/v2/client"
import { collectWebCopyTexts, selectWebCopyText, webCopyCodeBlocks, webCopyFilename } from "./web-copy"

const assistant = (id: string, created: number): AssistantMessage => ({
  id,
  sessionID: "ses_copy",
  role: "assistant",
  time: { created, completed: created + 1 },
  parentID: "msg_user",
  modelID: "test",
  providerID: "test",
  mode: "main",
  agent: "main",
  path: { cwd: "/repo", root: "/repo" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
})
const part = (messageID: string, text: string, suffix = "text"): TextPart => ({
  id: `${messageID}_${suffix}`,
  sessionID: "ses_copy",
  messageID,
  type: "text",
  text,
})

describe("Web /copy uses CLI selection semantics", () => {
  test("opaque message IDs, same timestamp order, tool-only turns and synthetic text do not change N", () => {
    const messages = [assistant("msg_z", 1), assistant("msg_b", 2), assistant("msg_a", 2), assistant("msg_empty", 3)]
    const texts = collectWebCopyTexts({
      messages,
      parts: {
        msg_z: [part("msg_z", "  first  ")],
        msg_b: [part("msg_b", "second"), part("msg_b", "paragraph", "more")],
        msg_a: [{ ...part("msg_a", "internal"), synthetic: true }, part("msg_a", "third", "real")],
        msg_empty: [],
      },
    })
    expect(texts).toEqual(["third", "second\n\nparagraph", "first"])
    expect(selectWebCopyText(texts)).toEqual({ text: "third", age: 0 })
    expect(selectWebCopyText(texts, " 2 ")).toEqual({ text: "second\n\nparagraph", age: 1 })
    expect(messages.map((message) => message.id)).toEqual(["msg_z", "msg_b", "msg_a", "msg_empty"])
  })

  test("staged messages and partial reverted text are excluded until clear", () => {
    const messages = [assistant("msg_kept", 1), assistant("msg_later", 2)]
    const parts = {
      msg_kept: [part("msg_kept", "visible"), part("msg_kept", "hidden", "tail")],
      msg_later: [part("msg_later", "hidden later")],
    }
    const revert = {
      messageID: "msg_kept",
      partID: "msg_kept_tail",
      messageIDs: ["msg_later"],
      partIDs: ["msg_kept_tail"],
    }
    expect(collectWebCopyTexts({ messages, parts, revert })).toEqual(["visible"])
    expect(collectWebCopyTexts({ messages, parts })).toEqual(["hidden later", "visible\n\nhidden"])
  })

  test("caps at twenty actual assistant texts and matches invalid/count errors", () => {
    const messages = Array.from({ length: 24 }, (_, index) => assistant(`msg_${index}`, index))
    const texts = collectWebCopyTexts({
      messages,
      parts: Object.fromEntries(messages.map((message) => [message.id, [part(message.id, message.id)]])),
    })
    expect(texts).toHaveLength(20)
    expect(selectWebCopyText(texts, "20")).toEqual({ text: "msg_4", age: 19 })
    expect(selectWebCopyText(texts, "21")).toEqual({ error: "Only 20 assistant messages available to copy" })
    for (const value of ["0", "-1", "1.2", "abc", "2 extra"])
      expect(selectWebCopyText(texts, value).error).toContain("Usage: /copy [N]")
    expect(selectWebCopyText([], "5")).toEqual({ error: "No assistant message to copy" })
  })

  test("uses parsed fenced/indented code contents and safe filenames", () => {
    expect(webCopyCodeBlocks("Before\n\n```ts\nconst n = 2\n```\n\n    indented\n\nAfter")).toEqual([
      { code: "const n = 2", lang: "ts" },
      { code: "indented", lang: undefined },
    ])
    expect(webCopyFilename("../../jsonc")).toBe("copy.jsonc")
    expect(webCopyFilename("plaintext")).toBe("copy.txt")
    expect(webCopyFilename()).toBe("copy.txt")
  })
})
