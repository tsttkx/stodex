import { describe, expect, test } from "bun:test"
import type { Part, Session, SessionMessage } from "@stodex-ai/sdk/v2/client"
import { adaptSessionMessages, adaptSessionToolResult } from "./session-v2-messages"
import { createSessionV2Events } from "./session-v2-events"
import { asyncTaskTool, pagedReadTool } from "./session-v2-tool.fixture"
import { patchFiles } from "@stodex-ai/session-ui/apply-patch-file"
import { text } from "@stodex-ai/session-ui/session-diff"

const session: Session = {
  id: "ses_structured",
  slug: "structured",
  title: "Structured tools",
  projectID: "project",
  directory: "/repo",
  version: "1",
  time: { created: 1, updated: 3 },
}
// Shape observed from the real AirCoding Luna read (offset 510, limit 60).
const page = pagedReadTool.state.structured
const message: SessionMessage = {
  id: "msg_structured",
  type: "assistant",
  agent: "general",
  model: { providerID: "codemao", id: "gpt-5.6-luna" },
  time: { created: pagedReadTool.time.created, completed: pagedReadTool.time.completed },
  content: [pagedReadTool],
}

describe("V2 durable tool output", () => {
  test("live workflow activity belongs to the latest preceding prompt even with ID-sorted task notifications", () => {
    const messages = adaptSessionMessages([
      { type: "user", id: "msg_a", text: "运行画布", time: { created: 30 } },
      { type: "user", id: "msg_b", text: "下一轮", time: { created: 50 } },
      { type: "user", id: "msg_task_notification_z", text: "资料员已完成", time: { created: 10 } },
    ], session).map(item => item.info)
    const applied: unknown[] = []
    const apply = createSessionV2Events({ session: () => session, messages: () => messages,
      parts: () => [], refresh: () => {}, apply: event => applied.push(event.properties) })
    apply({ type: "session.next.step.started", properties: {
      sessionID: session.id, assistantMessageID: "launch", timestamp: new Date(40).toISOString(),
      agent: "general", model: { providerID: "local", id: "model" },
    } })
    expect(applied.at(-1)).toMatchObject({ info: { id: "launch", parentID: "msg_a", time: { created: 40 } } })
  })
  test("a checklist placement between messages contributes no timeline row", () => {
    const placement: SessionMessage = { type: "synthetic", sessionID: session.id, id: "placement", text: "",
      time: { created: 2 }, metadata: { modelVisible: false, checklistPlacement: { digest: "test", index: 1, after: "message:first" } } }
    expect(adaptSessionMessages([placement, message], session)).toEqual(adaptSessionMessages([message], session))
  })
  test("workflow blueprint display uses a phase table without rewriting its durable text", () => {
    const text =
      "蓝图已发布：example，修订 1，1 个任务。\n阶段：1. Research\n任务：t-001: Candidate（阶段 1）\n执行状态：paused。"
    const notification: SessionMessage = {
      id: "msg_workflow_blueprint",
      sessionID: session.id,
      type: "synthetic",
      text,
      time: { created: 1 },
      metadata: { workflowInteraction: { kind: "blueprint", event: "published" } },
    }
    expect(adaptSessionMessages([notification], session)[0].parts[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("| 1. Research | 1 |"),
    })
    expect(notification.text).toBe(text)
    expect(adaptSessionMessages([{ ...notification, metadata: {} }], session)[0].parts[0]).toMatchObject({ text })
  })
  test("MCP image content survives snapshot and live success without base64 in text output", () => {
    const content = [{ type: "file" as const, mime: "image/png", uri: "data:image/png;base64,eA==", name: "page.png" }]
    const structured = { content: [{ type: "image", data: "eA==", mimeType: "image/png" }] }
    const native: SessionMessage = {
      ...message,
      content: [{ ...pagedReadTool, name: "pdf_render", state: { ...pagedReadTool.state, structured, content } }],
    }
    const before = structuredClone(native)
    const bundle = adaptSessionMessages([native], session)[0]
    const tool = bundle.parts[0]
    if (tool.type !== "tool" || tool.state.status !== "completed") throw new Error("Expected tool")
    expect(tool.state.output).toBe("")
    expect(tool.state.metadata.contentFiles).toEqual([{ mime: "image/png", url: content[0].uri, filename: "page.png" }])
    const parts: Part[] = [
      {
        ...tool,
        state: { status: "running", input: tool.state.input, metadata: {}, time: { start: tool.state.time.start } },
      },
    ]
    const apply = createSessionV2Events({
      session: () => session,
      messages: () => [bundle.info],
      parts: () => parts,
      apply: (event) => {
        parts[0] = (event.properties as { part: Part }).part
      },
      refresh: () => {},
    })
    apply({
      type: "session.next.tool.success",
      properties: {
        sessionID: session.id,
        assistantMessageID: native.id,
        callID: tool.id,
        timestamp: tool.state.time.end,
        structured,
        content,
        provider: { executed: false },
      },
    })
    expect(parts[0]).toEqual(tool)
    expect(native).toEqual(before)
    expect(tool.state.metadata.content).toBe(structured.content)
  })
  test("MCP text and image results retain readable text and all image attachments", () => {
    const image = { type: "image", data: "eA==", mimeType: "image/png" }
    const structured = { content: [{ type: "text", text: "Rendered page 1" }, image] }
    const result = adaptSessionToolResult("pdf_render", {
      structured,
      content: [
        { type: "text", text: "Rendered page 1" },
        { type: "file", mime: image.mimeType, uri: `data:${image.mimeType};base64,${image.data}`, name: "page.png" },
      ],
    })
    expect(result.output).toBe("Rendered page 1")
    expect(result.metadata.content).toBe(structured.content)
    expect(result.metadata.contentFiles).toEqual([
      { mime: "image/png", url: "data:image/png;base64,eA==", filename: "page.png" },
    ])
  })
  test("MCP image display preserves other structured fields and unmatched JSON content", () => {
    const image = { type: "image", data: "eA==", mimeType: "image/png" }
    const content = [{ type: "file", mime: image.mimeType, uri: `data:${image.mimeType};base64,${image.data}` }]
    const structured = {
      content: [image, { type: "resource_link", uri: "https://example.com/page", name: "Page source" }],
      structuredContent: { pages: 1, title: "Document" },
      isError: false,
    }
    const before = structuredClone(structured)
    expect(JSON.parse(adaptSessionToolResult("pdf_render", { structured, content }).output)).toEqual({
      ...structured,
      content: [structured.content[1]],
    })
    expect(structured).toEqual(before)
    expect(JSON.parse(adaptSessionToolResult("json_tool", { structured, content: [] }).output)).toEqual(structured)
    expect(
      JSON.parse(
        adaptSessionToolResult("json_tool", {
          structured: { content: [{ ...image, data: "unrelated-json-value" }] },
          content,
        }).output,
      ),
    ).toEqual({ content: [{ ...image, data: "unrelated-json-value" }] })
  })
  test("MCP image resources omit only displayed blob bytes and retain resource metadata", () => {
    const resource = { uri: "resource://render/page.png", mimeType: "image/png", blob: "eA==", text: "Page 1" }
    const content = [{ type: "file", mime: "image/png", uri: "data:image/png;base64,eA==", name: resource.uri }]
    expect(
      JSON.parse(
        adaptSessionToolResult("pdf_render", {
          structured: { content: [{ type: "resource", resource: { ...resource, text: undefined } }] },
          content,
        }).output,
      ),
    ).toEqual({ content: [{ type: "resource", resource: { uri: resource.uri, mimeType: resource.mimeType } }] })
    const structured = {
      content: [
        { type: "resource", resource, annotations: { audience: ["user"] } },
        { type: "resource", resource: { uri: "resource://document.pdf", mimeType: "application/pdf", blob: "cGRm" } },
      ],
      structuredContent: { pages: 1 },
    }
    const before = structuredClone(structured)
    const result = adaptSessionToolResult("pdf_render", {
      structured,
      content,
    })
    expect(JSON.parse(result.output)).toEqual({
      ...structured,
      content: [
        { ...structured.content[0], resource: { uri: resource.uri, mimeType: resource.mimeType, text: resource.text } },
        structured.content[1],
      ],
    })
    expect(result.metadata.content).toBe(structured.content)
    expect(result.metadata.contentFiles).toEqual([
      { mime: "image/png", url: "data:image/png;base64,eA==", filename: resource.uri },
    ])
    expect(structured).toEqual(before)
    expect(JSON.parse(adaptSessionToolResult("json_tool", { structured, content: [] }).output)).toEqual(structured)
  })
  test("resumed Static Task envelope preserves its existing child for snapshot and live success", () => {
    const output = '<task id="ses_existing_coordinator" state="running">Resumed in background</task>'
    const structured = {
      title: "Revise static audit contract",
      metadata: {
        sessionId: "ses_existing_coordinator",
        parentSessionId: session.id,
        background: true,
        coordinator_execution: "exe_existing",
        model: { providerID: "codemao", modelID: "gpt-5.6-luna" },
      },
      output,
    }
    const native: SessionMessage = {
      ...message,
      content: [
        {
          ...asyncTaskTool,
          state: {
            ...asyncTaskTool.state,
            input: { task_id: "ses_existing_coordinator", description: structured.title, subagent_type: "coordinator" },
            structured,
            content: [{ type: "text", text: output }],
          },
        },
      ],
    }
    const before = structuredClone(native)
    const bundle = adaptSessionMessages([native], session)[0]
    const tool = bundle.parts[0]
    if (tool.type !== "tool") throw new Error("Expected Task tool")
    expect(tool.state).toMatchObject({ status: "completed", output, metadata: structured.metadata })
    const parts: Part[] = [
      {
        ...tool,
        state: {
          status: "running",
          input: tool.state.input,
          metadata: {},
          time: { start: asyncTaskTool.time.created },
        },
      },
    ]
    const apply = createSessionV2Events({
      session: () => session,
      messages: () => [bundle.info],
      parts: () => parts,
      apply: (event) => {
        if (event.type !== "message.part.updated") throw new Error(`Unexpected ${event.type}`)
        parts[0] = (event.properties as { part: Part }).part
      },
      refresh: () => {},
    })
    expect(
      apply({
        type: "session.next.tool.success",
        properties: {
          sessionID: session.id,
          assistantMessageID: native.id,
          callID: tool.id,
          timestamp: asyncTaskTool.time.completed,
          structured,
          content: [{ type: "text", text: output }],
          provider: asyncTaskTool.provider,
        },
      }),
    ).toBe(true)
    expect(parts[0]).toEqual(tool)
    expect(native).toEqual(before)
    expect(
      adaptSessionToolResult("Task", {
        structured: { ...structured, sessionId: "ses_explicit", background: false },
        content: [],
      }).metadata,
    ).toMatchObject({ sessionId: "ses_explicit", background: false })
    expect(adaptSessionToolResult("read", { structured, content: [] }).metadata).toBe(structured)
    expect(
      adaptSessionToolResult("task", {
        structured: { metadata: structured.metadata, output },
        content: [],
      }).metadata,
    ).not.toHaveProperty("sessionId")
    expect(
      adaptSessionToolResult("task", {
        structured: { title: structured.title, metadata: null, output },
        content: [],
      }).metadata,
    ).not.toHaveProperty("sessionId")
  })

  test("native Task success and refreshed snapshot expose the same child session and original result", () => {
    const native: SessionMessage = {
      ...message,
      time: { created: asyncTaskTool.time.created, completed: asyncTaskTool.time.completed },
      content: [asyncTaskTool],
    }
    const before = structuredClone(native)
    const bundle = adaptSessionMessages([native], session)[0]
    const tool = bundle.parts[0]
    if (tool.type !== "tool") throw new Error("Fixture must contain a tool")
    expect(tool).toMatchObject({
      tool: "task",
      state: {
        status: "completed",
        output: asyncTaskTool.state.content[0].text,
        metadata: {
          ...asyncTaskTool.state.structured,
          sessionId: asyncTaskTool.state.structured.agentId,
          background: true,
        },
      },
    })
    const parts: Part[] = [
      {
        ...tool,
        state: {
          status: "running",
          input: tool.state.input,
          metadata: {},
          time: { start: asyncTaskTool.time.created },
        },
      },
    ]
    const refresh: string[] = []
    const apply = createSessionV2Events({
      session: () => session,
      messages: () => [bundle.info],
      parts: () => parts,
      apply: (event) => {
        if (event.type !== "message.part.updated") throw new Error(`Unexpected ${event.type}`)
        parts[0] = (event.properties as { part: Part }).part
      },
      refresh: (id) => refresh.push(id),
    })
    expect(
      apply({
        type: "session.next.tool.success",
        properties: {
          sessionID: session.id,
          assistantMessageID: native.id,
          callID: tool.id,
          timestamp: asyncTaskTool.time.completed,
          structured: asyncTaskTool.state.structured,
          content: asyncTaskTool.state.content,
          provider: asyncTaskTool.provider,
        },
      }),
    ).toBe(true)
    expect(parts[0]).toEqual(tool)
    expect(refresh).toEqual([session.id])
    expect(native).toEqual(before)
  })

  test("Task mapping preserves explicit legacy metadata and does not invent background or cross-tool sessions", () => {
    const structured = asyncTaskTool.state.structured
    expect(
      adaptSessionToolResult("task", { structured: { ...structured, status: "completed" }, content: [] }).metadata,
    ).toMatchObject({ sessionId: structured.agentId, status: "completed" })
    expect(
      adaptSessionToolResult("task", { structured: { ...structured, status: "completed" }, content: [] }).metadata,
    ).not.toHaveProperty("background")
    expect(
      adaptSessionToolResult("task", {
        structured: { ...structured, sessionId: "ses_legacy", background: false },
        content: [],
      }).metadata,
    ).toMatchObject({ sessionId: "ses_legacy", background: false })
    expect(
      adaptSessionToolResult("task", { structured: { status: "completed", agentId: "" }, content: [] }).metadata,
    ).not.toHaveProperty("sessionId")
    expect(adaptSessionToolResult("mcp", { structured, content: [] }).metadata).toBe(structured)
  })

  test("structured-only text pages expose exact code and retain pagination metadata", () => {
    const before = structuredClone(message)
    const tool = adaptSessionMessages([message], session)[0].parts[0]
    expect(tool).toMatchObject({ type: "tool", tool: "read", state: { output: page.content, metadata: page } })
    expect(message).toEqual(before)
  })

  test("SSE progress and success match the refreshed snapshot without losing page fields", () => {
    const bundle = adaptSessionMessages([message], session)[0]
    const tool = bundle.parts[0]
    if (tool.type !== "tool") throw new Error("Fixture must contain a tool")
    const parts: Part[] = [
      {
        ...tool,
        state: {
          status: "running",
          input: tool.state.input,
          metadata: {},
          time: { start: pagedReadTool.time.created },
        },
      },
    ]
    const changes: Part[] = []
    const refresh: string[] = []
    const apply = createSessionV2Events({
      session: () => session,
      messages: () => [bundle.info],
      parts: () => parts,
      apply: (event) => {
        if (event.type !== "message.part.updated") throw new Error(`Unexpected ${event.type}`)
        const part = (event.properties as { part: Part }).part
        parts[0] = part
        changes.push(part)
      },
      refresh: (id) => refresh.push(id),
    })
    for (const type of ["session.next.tool.progress", "session.next.tool.success"] as const)
      expect(
        apply({
          type,
          properties: {
            sessionID: session.id,
            assistantMessageID: message.id,
            callID: tool.id,
            timestamp: pagedReadTool.time.completed,
            structured: page,
            content: [],
            provider: { executed: false },
          },
        }),
      ).toBe(true)
    expect(changes[0]).toMatchObject({ state: { status: "running", metadata: { ...page, output: page.content } } })
    const running: SessionMessage = {
      ...message,
      time: { created: pagedReadTool.time.created },
      content: [
        {
          ...pagedReadTool,
          time: { created: pagedReadTool.time.created },
          state: { ...pagedReadTool.state, status: "running" },
        },
      ],
    }
    expect(adaptSessionMessages([running], session)[0].parts[0]).toEqual(changes[0])
    expect(changes[1]).toEqual(tool)
    expect(refresh).toEqual([session.id])
  })

  test("legacy result and nonempty content keep precedence over structured values", () => {
    expect(
      adaptSessionToolResult("read", {
        structured: page,
        content: [{ type: "text", text: "existing content" }],
        result: "old result",
      }).output,
    ).toBe("old result")
    expect(
      adaptSessionToolResult("read", { structured: page, content: [{ type: "text", text: "existing content" }] })
        .output,
    ).toBe("existing content")
    expect(adaptSessionToolResult("read", { structured: page, content: [], result: "" }).output).toBe("")
    expect(
      JSON.parse(adaptSessionToolResult("read", { structured: page, content: [], result: { legacy: true } }).output),
    ).toEqual({ legacy: true })
    expect(
      adaptSessionToolResult("read", { structured: { encoding: "utf8", mime: "text/plain", content: "" }, content: [] })
        .output,
    ).toBe("")
  })

  test("apply_patch readable content does not replace its persisted file diffs", () => {
    const structured = {
      files: [
        {
          file: "src/parser.ts",
          patch: "@@ -1 +1 @@\n-before\n+after",
          additions: 1,
          deletions: 1,
          status: "modified",
        },
      ],
    }
    const result = adaptSessionToolResult("apply_patch", {
      structured,
      content: [{ type: "text", text: "Updated src/parser.ts" }],
    })
    expect(result.output).toBe("Updated src/parser.ts")
    expect(result.metadata.files).toEqual([
      { ...structured.files[0], filePath: "src/parser.ts", relativePath: "src/parser.ts", type: "update" },
    ])
    expect(structured.files[0]).not.toHaveProperty("filePath")
  })

  test("native multi-file patches reach the existing add, update and delete diff renderer", () => {
    const files = [
      {
        file: "src/index.ts",
        status: "modified",
        additions: 1,
        deletions: 1,
        patch: "--- src/index.ts\n+++ src/index.ts\n@@ -1 +1 @@\n-before\n+after\n",
      },
      {
        file: "RESULT.md",
        status: "added",
        additions: 1,
        deletions: 0,
        patch: "--- RESULT.md\n+++ RESULT.md\n@@ -0,0 +1 @@\n+verified\n",
      },
      {
        file: "old.txt",
        status: "deleted",
        additions: 0,
        deletions: 1,
        patch: "--- old.txt\n+++ old.txt\n@@ -1 +0,0 @@\n-obsolete\n",
      },
    ]
    const structured = {
      // Deliberately reorder operations: targets belong to resources, not indices.
      applied: [files[2], files[0], files[1]].map((file) => ({
        resource: file.file,
        target: `D:\\project\\${file.file}`,
      })),
      files,
    }
    const before = structuredClone(structured)
    const result = adaptSessionToolResult("apply_patch", { structured, content: [] })
    const rendered = patchFiles(result.metadata.files)
    expect(
      rendered.map((file) => [file.relativePath, file.filePath, file.type, file.additions, file.deletions]),
    ).toEqual([
      ["src/index.ts", "D:\\project\\src/index.ts", "update", 1, 1],
      ["RESULT.md", "D:\\project\\RESULT.md", "add", 1, 0],
      ["old.txt", "D:\\project\\old.txt", "delete", 0, 1],
    ])
    expect(text(rendered[0].view, "deletions")).toBe("before\n")
    expect(text(rendered[0].view, "additions")).toBe("after\n")
    expect(text(rendered[1].view, "additions")).toBe("verified\n")
    expect(text(rendered[2].view, "deletions")).toBe("obsolete\n")
    expect(JSON.parse(result.output)).toEqual(structured)
    expect(structured).toEqual(before)
  })

  test("legacy patch moves and mixed metadata keep their original paths and diff fields", () => {
    const move = {
      filePath: "/repo/old.ts",
      relativePath: "new.ts",
      type: "move",
      movePath: "/repo/new.ts",
      before: "before\n",
      after: "after\n",
      additions: 1,
      deletions: 1,
    }
    const structured = { files: [move] }
    expect(adaptSessionToolResult("apply_patch", { structured, content: [] }).metadata).toBe(structured)
    const native = { file: "added.txt", status: "added", before: "", after: "new\n", additions: 1, deletions: 0 }
    const result = adaptSessionToolResult("apply_patch", { structured: { files: [move, native] }, content: [] })
    expect((result.metadata.files as unknown[])[0]).toBe(move)
    expect(patchFiles(result.metadata.files).map((file) => [file.type, file.relativePath, file.movePath])).toEqual([
      ["move", "new.ts", "/repo/new.ts"],
      ["add", "added.txt", undefined],
    ])
  })

  test("invalid or unrelated patch-shaped metadata is not assigned fabricated file actions", () => {
    const structured = { files: [null, { file: "", status: "added" }, { file: "unknown.ts", status: "unknown" }] }
    expect(adaptSessionToolResult("apply_patch", { structured, content: [] }).metadata).toBe(structured)
    const unrelated = { files: [{ file: "src/index.ts", status: "modified" }] }
    expect(adaptSessionToolResult("mcp", { structured: unrelated, content: [] }).metadata).toBe(unrelated)
  })

  test("native patch progress and success expose the same file diffs as their durable snapshots", () => {
    const structured = {
      applied: [{ type: "update", resource: "src/index.ts", target: "D:/project/src/index.ts" }],
      files: [
        {
          file: "src/index.ts",
          status: "modified",
          patch: "--- src/index.ts\n+++ src/index.ts\n@@ -1 +1 @@\n-before\n+after\n",
          additions: 1,
          deletions: 1,
        },
      ],
    }
    const native: Extract<SessionMessage, { type: "assistant" }> = {
      ...message,
      content: [
        {
          type: "tool",
          id: "call_native_patch",
          name: "apply_patch",
          time: { created: 1, completed: 3 },
          state: {
            status: "completed",
            input: { patchText: "*** Begin Patch\n*** End Patch" },
            structured,
            content: [{ type: "text", text: "Applied patch sequentially:\nM src/index.ts" }],
          },
        },
      ],
    }
    const bundle = adaptSessionMessages([native], session)[0]
    const tool = bundle.parts[0]
    if (tool.type !== "tool") throw new Error("Expected patch tool")
    const parts: Part[] = [
      { ...tool, state: { status: "running", input: tool.state.input, metadata: {}, time: { start: 1 } } },
    ]
    const apply = createSessionV2Events({
      session: () => session,
      messages: () => [bundle.info],
      parts: () => parts,
      apply: (event) => {
        parts[0] = (event.properties as { part: Part }).part
      },
      refresh: () => {},
    })
    for (const type of ["session.next.tool.progress", "session.next.tool.success"] as const) {
      apply({
        type,
        properties: {
          sessionID: session.id,
          assistantMessageID: native.id,
          callID: tool.id,
          timestamp: 3,
          structured,
          content: [{ type: "text", text: "Applied patch sequentially:\nM src/index.ts" }],
          provider: { executed: false },
        },
      })
      const current = parts[0]
      if (current.type !== "tool" || !("metadata" in current.state)) throw new Error("Expected tool metadata")
      expect(patchFiles(current.state.metadata?.files)[0].relativePath).toBe("src/index.ts")
      if (type === "session.next.tool.progress") {
        const original = native.content[0]
        if (original.type !== "tool" || original.state.status !== "completed")
          throw new Error("Expected completed fixture")
        const running: SessionMessage = {
          ...native,
          time: { created: native.time.created },
          content: [{ ...original, time: { created: 1 }, state: { ...original.state, status: "running" } }],
        }
        expect(parts[0]).toEqual(adaptSessionMessages([running], session)[0].parts[0])
      }
    }
    expect(parts[0]).toEqual(tool)
  })

  test("directory pages and other structured-only results retain their real fields", () => {
    const directory = { entries: [{ path: "src", type: "directory" }], truncated: true, next: 101 }
    expect(JSON.parse(adaptSessionToolResult("read", { structured: directory, content: [] }).output)).toEqual(directory)
    for (const structured of [
      { stdout: "checked", stderr: "warning", exit: 0, truncated: false, interrupted: false },
      {
        files: [],
        replacements: 1,
        filePath: "src/main.ts",
        oldString: "before",
        newString: "after",
        originalFile: "before",
        structuredPatch: [],
        userModified: false,
        replaceAll: false,
      },
    ])
      expect(JSON.parse(adaptSessionToolResult("tool", { structured, content: [] }).output)).toEqual(structured)
    for (const tool of ["grep", "glob", "bash", "edit", "apply_patch"])
      expect(
        adaptSessionToolResult(tool, {
          structured: { metadata: "kept" },
          content: [{ type: "text", text: `${tool} real model output` }],
        }),
      ).toEqual({ metadata: { metadata: "kept" }, output: `${tool} real model output` })
  })

  test("images and error states retain their existing projection", () => {
    expect(
      adaptSessionToolResult("read", {
        structured: { content: "eA==", encoding: "base64", mime: "image/png" },
        content: [],
      }),
    ).toMatchObject({
      metadata: { type: "image", file: { base64: "eA==", type: "image/png" } },
      output: "Image read successfully",
    })
    const error: SessionMessage = {
      ...message,
      content: [
        {
          type: "tool",
          id: "call_error",
          name: "read",
          time: { created: 2, completed: 3 },
          state: {
            status: "error",
            input: { path: "missing" },
            content: [],
            structured: {},
            error: { type: "unknown", message: "Missing file" },
          },
        },
      ],
    }
    expect(adaptSessionMessages([error], session)[0].parts[0]).toMatchObject({
      state: { status: "error", error: "Missing file" },
    })
  })
})
