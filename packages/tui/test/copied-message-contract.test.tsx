import { expect, test } from "bun:test"
import { Box, renderSync, ThemeProvider } from "@anthropic/ink"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import React from "react"
import stripAnsi from "strip-ansi"
import { findToolByName, getEmptyToolPermissionContext } from "../src-ccb/Tool"
import { Message } from "../src-claude/components/Message"
import { dropTextInBriefTurns, filterForBriefTool } from "../src-ccb/components/Messages"
import { createCacheWarningMessage } from "../src-ccb/utils/cacheWarning"
import { createFileStateCacheWithSizeLimit } from "../src-ccb/utils/fileStateCache"
import {
  buildMessageLookups,
  createAssistantMessage,
  createUserMessage,
  isNotEmptyMessage,
  isSyntheticMessage,
  normalizeContentFromAPI,
  normalizeMessages,
} from "../src-ccb/utils/messages"
import { FileReadTool } from "../src-ccb/_packages/builtin-tools/src/tools/FileReadTool/FileReadTool"
import { formatCommandsWithinBudget } from "../src-ccb/_packages/builtin-tools/src/tools/SkillTool/prompt"
import { getAnthropicClient } from "../src-ccb/services/api/client"
import { initMagicDocs, detectMagicDocHeader } from "../src-ccb/services/MagicDocs/magicDocs"

test("metadata lookup preserves tool identity, alias priority and a readonly registry", async () => {
  const native = await import("../src-claude/Tool")
  const tool = Object.freeze({ name: "Read", aliases: ["FileRead"], marker: 1 })
  const duplicate = Object.freeze({ name: "FileRead", marker: 2 })
  const tools = Object.freeze([tool, duplicate])
  for (const lookup of [findToolByName, native.findToolByName]) {
    expect(lookup(tools, "FileRead")).toBe(tool)
    expect(lookup(tools, "Read")).toBe(tool)
    expect(lookup(tools, "Missing")).toBeUndefined()
  }
})

test("mixed transcript rows retain real content and visible warning messages", async () => {
  const warning = createCacheWarningMessage({ hitRate: 30, threshold: 70, trend: -10, shouldWarn: true })
  const user = createUserMessage({ content: "REAL_USER_INPUT" })
  const result = createUserMessage({ content: [{ type: "tool_result", tool_use_id: "brief", content: "done" }] })
  const assistant = createAssistantMessage({
    content: [{ type: "tool_use", id: "brief", name: "Brief", input: { message: "VISIBLE_RESULT" } }],
  })
  const messages = normalizeMessages([user, assistant, result, warning])
  expect(messages[0].type === "user" && messages[0].message.content).toEqual([
    { type: "text", text: "REAL_USER_INPUT" },
  ])
  expect(isSyntheticMessage(warning)).toBe(false)
  expect(isNotEmptyMessage(warning)).toBe(true)
  expect(filterForBriefTool(messages, ["Brief"])).toEqual(messages)
  expect(dropTextInBriefTurns(messages, ["Brief"])).toEqual(messages)
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 24 })
  const chunks: Buffer[] = []
  stdout.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <Box>
        <Message
          message={warning}
          tools={[]}
          commands={[]}
          verbose={false}
          shouldAnimate={false}
          isTranscriptMode={false}
          inProgressToolUseIDs={new Set()}
          progressMessagesForMessage={[]}
          addMargin={false}
          shouldShowDot={false}
          isStatic={false}
          lookups={buildMessageLookups(messages, messages)}
        />
      </Box>
    </ThemeProvider>,
    { stdout, stdin: new PassThrough(), stderr: new PassThrough(), exitOnCtrlC: false, patchConsole: false },
  )
  try {
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(stripAnsi(Buffer.concat(chunks).toString())).toContain("Cache hit rate 30%")
  } finally {
    instance.unmount()
    instance.cleanup()
    stdout.destroy()
  }
})

test("API content validates supported blocks and rejects unsupported beta payloads without dropping them", () => {
  const text = { type: "text" as const, text: "exact whitespace\n", citations: null }
  expect(normalizeContentFromAPI([text], [])).toEqual([text])
  const tool = { type: "tool_use" as const, id: "read", name: "Read", input: '{"file_path":"README.md"}' }
  expect(normalizeContentFromAPI([tool], [])[0]).toEqual({ ...tool, input: { file_path: "README.md" } })
  const compaction = { type: "compaction" as const, content: "private beta payload" }
  expect(() => normalizeContentFromAPI([text, compaction], [])).toThrow("Unsupported API content block: compaction")
  expect(compaction.content).toBe("private beta payload")
})

test("file reads use the supplied cache and triggers without requiring a foreign AppState", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stodex-read-contract-"))
  const file = join(dir, "content.txt")
  try {
    await Bun.write(file, "first line\nsecond line\n")
    const context = {
      readFileState: createFileStateCacheWithSizeLimit(10),
      abortController: new AbortController(),
      nestedMemoryAttachmentTriggers: new Set<string>(),
      dynamicSkillDirTriggers: new Set<string>(),
    }
    expect(
      await FileReadTool.validateInput(
        { file_path: file },
        { getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }) },
      ),
    ).toEqual({ result: true })
    const result = await FileReadTool.call({ file_path: file }, context)
    expect(result.data.type).toBe("text")
    if (result.data.type !== "text") throw new Error("Expected a real file read")
    expect(result.data.file.content).toContain("first line")
    expect(context.readFileState.get(file)?.content).toContain("second line")
    expect(context.nestedMemoryAttachmentTriggers.has(file)).toBe(true)
    expect((await FileReadTool.call({ file_path: file }, context)).data.type).toBe("file_unchanged")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("skill listings require metadata only and unavailable official services do not start work", async () => {
  const commands = [
    { type: "prompt", name: "audit", source: "plugin", description: "Audit the workflow", whenToUse: "Before release" },
  ]
  expect(formatCommandsWithinBudget(commands)).toContain("audit: Audit the workflow - Before release")
  expect(detectMagicDocHeader("# MAGIC DOC: Workflow\n*Keep phase names*\n")).toEqual({
    title: "Workflow",
    instructions: "Keep phase names",
  })
  await expect(
    getAnthropicClient({
      get apiKey(): never {
        throw new Error("Credentials were read")
      },
    }),
  ).rejects.toThrow("disabled in Stodex")
  await initMagicDocs()
})
