import { describe, expect, test } from "bun:test"
import type { Part } from "@opencode-ai/sdk/v2"
import { extractPromptFromParts } from "./prompt"
import { buildRequestParts } from "@/components/prompt-input/build-request-parts"

describe("extractPromptFromParts", () => {
  test.each([
    {
      mime: "application/x-directory",
      filename: "docs",
      url: "file:///repo/docs",
      source: { type: "file" as const, path: "/repo/docs", text: { value: "@docs", start: 0, end: 5 } },
    },
    {
      mime: "application/json",
      filename: "docs",
      url: "resource://server/docs",
      source: {
        type: "resource" as const,
        clientName: "local-docs",
        uri: "resource://server/docs",
        text: { value: "@docs", start: 0, end: 5 },
      },
    },
  ])("restores attachment metadata before resubmission: $mime", (attachment) => {
    const parts = [
      { id: "text_1", type: "text" as const, text: "@docs", sessionID: "ses_1", messageID: "msg_1" },
      { ...attachment, id: "file_1", type: "file" as const, sessionID: "ses_1", messageID: "msg_1" },
    ]
    const prompt = extractPromptFromParts(parts, { directory: "/repo" })
    const result = buildRequestParts({
      prompt,
      context: [],
      images: [],
      text: "@docs",
      messageID: "msg_2",
      sessionID: "ses_1",
      sessionDirectory: "/repo",
    })
    expect(result.requestParts.find((part) => part.type === "file")).toMatchObject(attachment)
  })
  test.each([
    ["/repo", "/repo-other/file.ts", "/repo-other/file.ts"],
    ["/repo", "/repo/file.ts", "file.ts"],
    ["/repo/", "/repo/file.ts", "file.ts"],
    ["C:\\Repo", "c:\\repo\\file.ts", "file.ts"],
    ["C:\\Repo", "C:/Repo/file.ts", "file.ts"],
  ])("restores file paths within directory boundaries: %s, %s", (directory, path, expected) => {
    const text = `@${path}`
    const result = extractPromptFromParts(
      [
        { id: "text_1", type: "text", text, sessionID: "ses_1", messageID: "msg_1" },
        {
          id: "file_1",
          type: "file",
          mime: "text/plain",
          url: "file:///example.ts",
          sessionID: "ses_1",
          messageID: "msg_1",
          source: { type: "file", path, text: { value: text, start: 0, end: text.length } },
        },
      ],
      { directory },
    )
    expect(result).toMatchObject([{ type: "file", path: expected }])
  })

  test.each(["?other=value", "?start=2", "?start=&end=", "?start=0&end=2", "?start=1.5&end=2", "?start=2&end=3"])(
    "restores a line range only from complete positive integer bounds: %s",
    (query) => {
      const result = extractPromptFromParts([
        { id: "text_1", type: "text", text: "@file.ts", sessionID: "ses_1", messageID: "msg_1" },
        {
          id: "file_1",
          type: "file",
          mime: "text/plain",
          url: `file:///file.ts${query}`,
          sessionID: "ses_1",
          messageID: "msg_1",
          source: { type: "file", path: "file.ts", text: { value: "@file.ts", start: 0, end: 8 } },
        },
      ])
      expect(result[0]).toMatchObject({
        type: "file",
        selection: query === "?start=2&end=3" ? { startLine: 2, endLine: 3, startChar: 0, endChar: 0 } : undefined,
      })
    },
  )

  test("restores multiple uploaded attachments", () => {
    const parts = [
      {
        id: "text_1",
        type: "text",
        text: "check these",
        sessionID: "ses_1",
        messageID: "msg_1",
      },
      {
        id: "file_1",
        type: "file",
        mime: "image/png",
        url: "data:image/png;base64,AAA",
        filename: "a.png",
        sessionID: "ses_1",
        messageID: "msg_1",
      },
      {
        id: "file_2",
        type: "file",
        mime: "application/pdf",
        url: "data:application/pdf;base64,BBB",
        filename: "b.pdf",
        sessionID: "ses_1",
        messageID: "msg_1",
      },
    ] satisfies Part[]

    const result = extractPromptFromParts(parts)

    expect(result).toHaveLength(3)
    expect(result[0]).toMatchObject({ type: "text", content: "check these" })
    expect(result.slice(1)).toMatchObject([
      { type: "image", filename: "a.png", mime: "image/png", dataUrl: "data:image/png;base64,AAA" },
      { type: "image", filename: "b.pdf", mime: "application/pdf", dataUrl: "data:application/pdf;base64,BBB" },
    ])
  })
})
