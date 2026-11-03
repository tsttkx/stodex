import { expect, test } from "bun:test"
import { SessionCompaction } from "@stodex-ai/core/session/compaction"
import { CompactionPrompt } from "@stodex-ai/core/session/compaction-prompt"
import { SkillV2 } from "@stodex-ai/core/skill"
import { ModelV2 } from "@stodex-ai/core/model"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { LLM, Message, Model, ToolDefinition } from "@stodex-ai/llm"
import * as AnthropicMessages from "@stodex-ai/llm/protocols/anthropic-messages"
import * as OpenAIChat from "@stodex-ai/llm/protocols/openai-chat"
import { DateTime, Effect } from "effect"

const blockingModel = Model.make({
  id: "blocking",
  provider: "test",
  route: OpenAIChat.route.with({ limits: { context: 10_000, output: 2_000 } }),
})

const blockingRequest = (querySource: Parameters<typeof LLM.request>[0]["querySource"], text: string) =>
  LLM.request({ model: blockingModel, querySource, messages: [Message.user(text)], tools: [] })

test("manual compact eligibility uses API rounds rather than user-turn or raw message counts", () => {
  const user = Message.user("Keep the exact user request")
  const assistant = Message.make({ id: "round-1", role: "assistant", content: [{ type: "text", text: "Finding" }] })
  const result = Message.make({ role: "tool", content: [{ type: "tool-result", id: "read-1", name: "Read", result: { type: "text", value: "File contents" } }] })
  const restored = Message.make({ ...user, metadata: { compactionAttachment: { type: "file" } } })
  expect(SessionCompaction.hasMessagesToCompact([])).toBe(false)
  expect(SessionCompaction.hasMessagesToCompact([user])).toBe(false)
  expect(SessionCompaction.hasMessagesToCompact([user, Message.user("Another input without a reply")])).toBe(false)
  expect(SessionCompaction.hasMessagesToCompact([restored, assistant])).toBe(false)
  expect(SessionCompaction.hasMessagesToCompact([
    Message.make({ ...user, metadata: { compactionAttachmentPart: "file" } }), restored, assistant,
  ])).toBe(false)
  expect(SessionCompaction.hasMessagesToCompact([assistant, result, assistant])).toBe(false)
  expect(SessionCompaction.hasMessagesToCompact([user, assistant])).toBe(true)
  expect(SessionCompaction.hasMessagesToCompact([assistant, result, Message.make({ ...assistant, id: "round-2" })])).toBe(true)
  expect(SessionCompaction.hasMessagesToCompact([user, Message.make({ ...assistant, id: undefined })])).toBe(true)
  // A compact summary plus restored files alone is not a new API exchange.
  expect(SessionCompaction.hasMessagesToCompact([Message.user("Summary of previous work"), restored])).toBe(false)
})

test("compaction budget does not reserve the catalog's maximum possible output", () => {
  const grok = Model.make({
    id: "grok-4.6", provider: "test",
    route: OpenAIChat.route.with({ limits: { context: 500_000, output: 500_000 } }),
  })
  expect(SessionCompaction.autoCompactThreshold(grok)).toBe(425_000)
  expect(SessionCompaction.autoCompactThreshold(grok, 100_000)).toBe(400_000)
  expect(SessionCompaction.autoCompactThreshold(grok, 500_000)).toBe(425_000)
})

test("compaction budget retains explicit reserves and respects small windows and input limits", () => {
  const small = Model.make({ id: "small", provider: "test", route: OpenAIChat.route.with({ limits: { context: 24_000 } }) })
  expect(SessionCompaction.autoCompactThreshold(small)).toBe(7_616)
  const tiny = Model.make({ ...small, route: OpenAIChat.route.with({ limits: { context: 16_000 } }) })
  expect(SessionCompaction.autoCompactThreshold(tiny)).toBe(13_600)
  expect(SessionCompaction.autoCompactThreshold(tiny, 12_000)).toBe(4_000)
  const limited = Model.make({ ...small, route: OpenAIChat.route.with({ limits: { context: 500_000, input: 372_000, output: 128_000 } }) })
  expect(SessionCompaction.autoCompactThreshold(limited)).toBe(372_000)
})

for (const literal of ["$&", "$$", "$`", "$'", "$1"]) {
  test(`compaction summary preserves the literal replacement token ${literal}`, () => {
    expect(CompactionPrompt.formatCompactSummary(`<analysis>discard</analysis>\nlead\n<summary>code ${literal}</summary>\ntrail`))
      .toBe(`lead\nSummary:\ncode ${literal}\ntrail`)
  })
}

test("compaction prompt preserves detailed work state and relevant files", () => {
  const prompt = SessionCompaction.getCompactPrompt()

  expect(prompt).toContain("1. Primary Request and Intent")
  expect(prompt).toContain("3. Files and Code Sections")
  expect(prompt).toContain("7. Pending Tasks")
  expect(prompt).toContain("<analysis> block followed by a <summary> block")
})

test("per-model compaction thresholds override the reserve and follow the selected model", () => {
  const first = Model.make({ id: "first", provider: "test", route: OpenAIChat.route.with({ limits: { context: 200_000, autoCompactTokens: 160_000 } }) })
  const second = Model.make({ id: "second", provider: "test", route: OpenAIChat.route.with({ limits: { context: 100_000, autoCompactTokens: 70_000 } }) })
  expect(SessionCompaction.autoCompactThreshold(first, 50_000)).toBe(160_000)
  expect(SessionCompaction.autoCompactThreshold(second)).toBe(70_000)
  const manual = Model.make({ ...blockingModel, defaults: { limits: { context: 10_000, autoCompactTokens: 1 } } })
  expect(SessionCompaction.isAtBlockingLimit({ auto: false, model: manual, request: LLM.request({ model: manual, prompt: "hello" }) })).toBe(false)
})

test("compact hook instructions follow Claude's user-first merge order", () => {
  expect(SessionCompaction.mergeHookInstructions("user instructions", "hook instructions")).toBe(
    "user instructions\n\nhook instructions",
  )
  expect(SessionCompaction.mergeHookInstructions("", "hook instructions")).toBe("hook instructions")
  expect(SessionCompaction.mergeHookInstructions("user instructions", "")).toBe("user instructions")
  expect(SessionCompaction.mergeHookInstructions("", "")).toBeUndefined()
})

test("compaction describes tool media without embedding base64", () => {
  const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"
  const serialized = SessionCompaction.serializeToolContent([
    { type: "text", text: "Image read successfully" },
    {
      type: "file",
      uri: `data:image/png;base64,${base64}`,
      mime: "image/png",
      name: "pixel.png",
    },
  ])

  expect(serialized).toBe("Image read successfully\n[Attached image/png: pixel.png]")
  expect(serialized).not.toContain(base64)
})

test("prompt-too-long retry drops enough oldest API rounds for a known token gap", () => {
  const groups = [["oldest ".repeat(100)], ["middle ".repeat(100)], ["recent"]]
  const truncated = SessionCompaction.truncateHeadForPTLRetry(groups, 150)

  expect(truncated).toEqual([
    ["[earlier conversation truncated for compaction retry]"],
    ["middle ".repeat(100)],
    ["recent"],
  ])
})

test("prompt-too-long retry fallback makes progress without dropping every API round", () => {
  const groups = Array.from({ length: 10 }, (_, index) => [`round ${index}`])
  const first = SessionCompaction.truncateHeadForPTLRetry(groups)
  const second = first && SessionCompaction.truncateHeadForPTLRetry(first)

  expect(first).toEqual([
    ["[earlier conversation truncated for compaction retry]"],
    ...groups.slice(2),
  ])
  expect(second).toEqual([
    ["[earlier conversation truncated for compaction retry]"],
    ...groups.slice(3),
  ])
  expect(SessionCompaction.truncateHeadForPTLRetry([["only round"]])).toBeUndefined()
})

test("blocking limit reserves Claude's manual-compaction headroom when auto compact is disabled", () => {
  const request = blockingRequest("repl_main_thread", "large input ".repeat(4_000))

  expect(SessionCompaction.isAtBlockingLimit({ auto: false, model: blockingModel, request })).toBe(true)
  expect(SessionCompaction.isAtBlockingLimit({ auto: true, model: blockingModel, request })).toBe(false)
})

test("blocking limit exempts Claude's compact and session-memory query sources", () => {
  for (const querySource of ["compact", "session_memory"] as const) {
    const request = blockingRequest(querySource, "large input ".repeat(4_000))
    expect(SessionCompaction.isAtBlockingLimit({ auto: false, model: blockingModel, request })).toBe(false)
  }
})

test("post-compact skill attachment preserves Claude's recency, truncation, and rendering", () => {
  const assistant = SessionMessage.Assistant.make({
    id: SessionMessage.ID.make("msg_skill"),
    type: "assistant",
    agent: "build",
    model: { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") },
    content: [
      SessionMessage.AssistantTool.make({
        type: "tool",
        id: "call-skill",
        name: "skill",
        state: {
          status: "completed",
          input: { name: "effect" },
          content: [{ type: "text", text: "x".repeat(25_000) }],
          structured: { name: "effect" },
        },
        time: { created: DateTime.makeUnsafe(10), completed: DateTime.makeUnsafe(20) },
      }),
    ],
    time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(20) },
  })
  const skill = SkillV2.Info.make({
    name: "effect",
    location: AbsolutePath.make("C:\\skills\\effect\\SKILL.md"),
    content: "source content",
  })
  const attachment = SessionCompaction.createSkillAttachmentIfNeeded([{ seq: 1, message: assistant }], [skill])

  expect(attachment?.attachment.type).toBe("invoked_skills")
  if (attachment?.attachment.type !== "invoked_skills") throw new Error("missing invoked skill attachment")
  expect(attachment.attachment.skills[0]).toMatchObject({
    name: "effect",
    path: skill.location,
    invokedAt: 20,
  })
  expect(attachment.attachment.skills[0]?.content).toEndWith(
    "[... skill content truncated for compaction; use Read on the skill path if you need the full text]",
  )
  expect(attachment.texts).toEqual([
    `<system-reminder>\nThe following skills were invoked in this session. Continue to follow these guidelines:\n\n### Skill: effect\nPath: ${skill.location}\n\n${attachment.attachment.skills[0]?.content}\n</system-reminder>`,
  ])
})

test("post-compact skill attachment restores invoked skill state from the durable prior attachment", () => {
  const prior = {
    type: "invoked_skills" as const,
    skills: [{ name: "effect", path: "effect:skill", content: "preserved", invokedAt: 7 }],
  }
  const message = SessionMessage.Synthetic.make({
    id: SessionMessage.ID.make("msg_prior_skill"),
    sessionID: "ses_compaction" as SessionMessage.Synthetic["sessionID"],
    type: "synthetic",
    text: "prior",
    metadata: { modelVisible: true, compactionAttachment: prior },
    time: { created: DateTime.makeUnsafe(7) },
  })
  const attachment = SessionCompaction.createSkillAttachmentIfNeeded([{ seq: 1, message }])

  expect(attachment?.attachment).toEqual(prior)
})

test("post-compact deferred attachment re-announces the full Claude tool-search pool", () => {
  const previousToolSearch = process.env.ENABLE_TOOL_SEARCH
  const previousUserType = process.env.USER_TYPE
  process.env.ENABLE_TOOL_SEARCH = "true"
  process.env.USER_TYPE = "ant"
  const model = Model.make({
    id: "claude-sonnet-4-5",
    provider: "anthropic",
    route: AnthropicMessages.route.with({ limits: { context: 100_000 } }),
  })
  const tools = [
    new ToolDefinition({ name: "ToolSearch", description: "search", inputSchema: { type: "object" } }),
    new ToolDefinition({
      name: "DeferredA",
      description: "deferred",
      inputSchema: { type: "object" },
      deferLoading: true,
    }),
  ]
  const attachment = SessionCompaction.createDeferredToolsAttachment({ model, tools })

  expect(attachment).toMatchObject({
    texts: [
      "<system-reminder>\nThe following deferred tools are now available via ToolSearch:\nDeferredA\n</system-reminder>",
    ],
    attachment: { type: "deferred_tools_delta", addedNames: ["DeferredA"], removedNames: [] },
    metadata: { deferredToolsDelta: { addedNames: ["DeferredA"], removedNames: [] } },
  })
  if (previousToolSearch === undefined) delete process.env.ENABLE_TOOL_SEARCH
  else process.env.ENABLE_TOOL_SEARCH = previousToolSearch
  if (previousUserType === undefined) delete process.env.USER_TYPE
  else process.env.USER_TYPE = previousUserType
})

test("post-compact MCP attachment preserves Claude's full instruction re-announcement", () => {
  const attachment = SessionCompaction.createMCPInstructionsAttachment({
    delta: {
      addedNames: ["alpha", "zeta"],
      addedBlocks: ["## alpha\nAlpha instructions", "## zeta\nZeta instructions"],
      removedNames: [],
    },
    message:
      "<system-reminder>\n# MCP Server Instructions\n\nThe following MCP servers have provided instructions for how to use their tools and resources:\n\n## alpha\nAlpha instructions\n\n## zeta\nZeta instructions\n</system-reminder>",
  })

  expect(attachment).toMatchObject({
    attachment: {
      type: "mcp_instructions_delta",
      addedNames: ["alpha", "zeta"],
      addedBlocks: ["## alpha\nAlpha instructions", "## zeta\nZeta instructions"],
      removedNames: [],
    },
    metadata: {
      modelVisible: true,
      compactionAttachment: { type: "mcp_instructions_delta" },
      mcpInstructionsDelta: {
        addedNames: ["alpha", "zeta"],
        removedNames: [],
      },
    },
  })
  expect(attachment.texts[0]).toContain("# MCP Server Instructions")
})

test("post-compact plan attachment preserves Claude's plan reminder and durable content", () => {
  const attachment = SessionCompaction.createPlanAttachmentIfNeeded({
    path: "/project/.stodex/plans/1-session.md",
    content: "# Plan\n\n1. Implement",
  })

  expect(attachment).toMatchObject({
    attachment: {
      type: "plan_file_reference",
      planFilePath: "/project/.stodex/plans/1-session.md",
      planContent: "# Plan\n\n1. Implement",
    },
    metadata: {
      modelVisible: true,
      compactionAttachment: { type: "plan_file_reference" },
    },
  })
  expect(attachment?.texts).toEqual([
    "<system-reminder>\nA plan file exists from plan mode at: /project/.stodex/plans/1-session.md\n\nPlan contents:\n\n# Plan\n\n1. Implement\n\nIf this plan is relevant to the current work and not already complete, continue working on it.\n</system-reminder>",
  ])
  expect(SessionCompaction.createPlanAttachmentIfNeeded({ path: "plan.md", content: "" })).toBeUndefined()
})

test("post-compact plan mode attachment reuses the active Stodex plan-mode implementation", () => {
  const attachment = SessionCompaction.createPlanModeAttachmentIfNeeded({
    path: "/project/.stodex/plans/1-session.md",
    exists: true,
  })

  expect(attachment.attachment).toEqual({
    type: "plan_mode",
    reminderType: "full",
    isSubAgent: false,
    planFilePath: "/project/.stodex/plans/1-session.md",
    planExists: true,
  })
  expect(attachment.texts[0]).toContain("Plan mode is active")
  expect(attachment.texts[0]).toContain(
    "A plan file already exists at /project/.stodex/plans/1-session.md. You can read it and make incremental edits using the edit tool.",
  )
  expect(attachment.texts[0]).toContain("### Phase 5: Call plan_exit")
})

test("post-compact async agent attachments preserve Claude's status and exclusion rules", () => {
  const agents: SessionCompaction.AsyncAgentState[] = [
    {
      agentID: "agent-running",
      description: "Inspect runtime",
      status: "running",
      retrieved: false,
      deltaSummary: "Reading the runner",
      outputFilePath: "/transcripts/agent-running.jsonl",
    },
    {
      agentID: "agent-completed",
      description: "Review compact",
      status: "completed",
      retrieved: false,
      deltaSummary: null,
      outputFilePath: "/transcripts/agent-completed.jsonl",
    },
    {
      agentID: "agent-failed",
      description: "Run verification",
      status: "failed",
      retrieved: false,
      deltaSummary: "Provider unavailable",
      outputFilePath: "/transcripts/agent-failed.jsonl",
    },
    {
      agentID: "agent-killed",
      description: "Search old code",
      status: "killed",
      retrieved: false,
      deltaSummary: null,
      outputFilePath: "/transcripts/agent-killed.jsonl",
    },
    {
      agentID: "agent-pending",
      description: "Pending task",
      status: "pending",
      retrieved: false,
      deltaSummary: null,
      outputFilePath: "/transcripts/agent-pending.jsonl",
    },
    {
      agentID: "agent-retrieved",
      description: "Retrieved task",
      status: "completed",
      retrieved: true,
      deltaSummary: null,
      outputFilePath: "/transcripts/agent-retrieved.jsonl",
    },
    {
      agentID: "agent-current",
      description: "Current task",
      status: "running",
      retrieved: false,
      deltaSummary: null,
      outputFilePath: "/transcripts/agent-current.jsonl",
    },
  ]

  const attachments = SessionCompaction.createAsyncAgentAttachmentsIfNeeded({
    agents,
    currentAgentID: "agent-current",
  })

  expect(attachments.map((item) => item.attachment)).toEqual([
    {
      type: "task_status",
      taskId: "agent-running",
      taskType: "local_agent",
      description: "Inspect runtime",
      status: "running",
      deltaSummary: "Reading the runner",
      outputFilePath: "/transcripts/agent-running.jsonl",
    },
    {
      type: "task_status",
      taskId: "agent-completed",
      taskType: "local_agent",
      description: "Review compact",
      status: "completed",
      deltaSummary: null,
      outputFilePath: "/transcripts/agent-completed.jsonl",
    },
    {
      type: "task_status",
      taskId: "agent-failed",
      taskType: "local_agent",
      description: "Run verification",
      status: "failed",
      deltaSummary: "Provider unavailable",
      outputFilePath: "/transcripts/agent-failed.jsonl",
    },
    {
      type: "task_status",
      taskId: "agent-killed",
      taskType: "local_agent",
      description: "Search old code",
      status: "killed",
      deltaSummary: null,
      outputFilePath: "/transcripts/agent-killed.jsonl",
    },
  ])
  expect(attachments[0]?.texts[0]).toBe(
    '<system-reminder>\nBackground agent "Inspect runtime" (agent-running) is still running. Progress: Reading the runner Do NOT spawn a duplicate. You will be notified when it completes. You can read partial output at /transcripts/agent-running.jsonl.\n</system-reminder>',
  )
  expect(attachments[1]?.texts[0]).toContain(
    "Task agent-completed (type: local_agent) (status: completed) (description: Review compact)",
  )
  expect(attachments[2]?.texts[0]).toContain("Delta: Provider unavailable")
  expect(attachments[3]?.texts[0]).toBe(
    '<system-reminder>\nTask "Search old code" (agent-killed) was stopped by the user.\n</system-reminder>',
  )
})

test.each(["read", "edit", "write", "apply_patch"])(
  "post-compact file restoration keeps recency and the five-file cap for %s",
  async (tool) => {
    const assistant = SessionMessage.Assistant.make({
      id: SessionMessage.ID.make("msg_reads"),
      type: "assistant",
      agent: "build",
      model: { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") },
      content: Array.from({ length: 7 }, (_, index) =>
        SessionMessage.AssistantTool.make({
          type: "tool",
          id: `call-read-${index}`,
          name: tool,
          state: {
            status: "completed",
            input: { path: `file-${index}.ts` },
            content: [],
            structured: tool === "apply_patch" ? { files: [{ file: `file-${index}.ts` }] } : {},
          },
          time: { created: DateTime.makeUnsafe(index), completed: DateTime.makeUnsafe(index) },
        }),
      ),
      time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(7) },
    })
    const restored: string[] = []
    const attachments = await Effect.runPromise(
      SessionCompaction.createPostCompactFileAttachments({
        entries: [{ seq: 1, message: assistant }],
        restore: (filename) =>
          Effect.sync(() => {
            restored.push(filename)
            return { type: "text" as const, value: `content:${filename}` }
          }),
      }),
    )

    const filenames = ["file-6.ts", "file-5.ts", "file-4.ts", "file-3.ts", "file-2.ts"]
    expect(restored).toEqual(tool === "read" ? filenames : [])
    expect(attachments.map((attachment) => attachment.attachment)).toEqual(
      filenames.map((filename) => tool === "read"
        ? { type: "file", filename, read: {}, result: { type: "text", value: `content:${filename}` } }
        : { type: "compact_file_reference", filename }),
    )
    if (tool === "read") expect(attachments[0]?.texts).toEqual([
      '<system-reminder>\nCalled the read tool with the following input: {"path":"file-6.ts"}\n</system-reminder>',
      "<system-reminder>\nResult of calling the read tool:\ncontent:file-6.ts\n</system-reminder>",
    ])
  },
)

test.each([{ offset: 100, limit: 40 }, { offset: 100 }, { limit: 40 }])(
  "post-compact partial reads preserve their exact range across edits and repeated compaction: %j", async (range) => {
    const message = SessionMessage.Assistant.make({
      id: SessionMessage.ID.make("msg_partial_read"), type: "assistant", agent: "build",
      model: { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") },
      content: ["read", "edit"].map((name, index) => SessionMessage.AssistantTool.make({
        type: "tool", id: `partial-${name}`, name,
        state: { status: "completed", input: { path: "settings.jsonc", ...(name === "read" ? range : {}) }, content: [], structured: {} },
        time: { created: DateTime.makeUnsafe(index), completed: DateTime.makeUnsafe(index) },
      })), time: { created: DateTime.makeUnsafe(0) },
    })
    const calls: unknown[] = []
    const restore = (path: string, read?: SessionCompaction.FileReadRange) => Effect.sync(() => {
      calls.push({ path, ...read })
      return { type: "text" as const, value: "ONLY_THE_PREVIOUSLY_READ_RANGE" }
    })
    const first = await Effect.runPromise(SessionCompaction.createPostCompactFileAttachments({ entries: [{ seq: 1, message }], restore }))
    expect(first[0]?.texts[0]).toContain(JSON.stringify({ path: "settings.jsonc", ...range }))
    expect(first[0]?.attachment).toMatchObject({ type: "file", read: range })
    const restored = SessionMessage.Synthetic.make({
      id: SessionMessage.ID.make("msg_restored_partial"), sessionID: "ses_partial" as SessionMessage.Synthetic["sessionID"],
      type: "synthetic", text: "restored", metadata: JSON.parse(JSON.stringify(first[0]!.metadata)),
      time: { created: DateTime.makeUnsafe(3) },
    })
    const second = await Effect.runPromise(SessionCompaction.createPostCompactFileAttachments({ entries: [{ seq: 2, message: restored }], restore }))
    expect(second[0]?.attachment).toMatchObject({ type: "file", read: range })
    expect(calls).toEqual([{ path: "settings.jsonc", ...range }, { path: "settings.jsonc", ...range }])
  },
)

test.each([undefined, null, [], { offset: 0 }, { limit: -1 }, { offset: 1.5 }, { limit: "40" }])(
  "file attachments with an unknown or invalid read range never trigger a fresh read: %j", async (read) => {
  const message = SessionMessage.Synthetic.make({
    id: SessionMessage.ID.make("msg_unknown_range"), sessionID: "ses_partial" as SessionMessage.Synthetic["sessionID"],
    type: "synthetic", text: "prior read", time: { created: DateTime.makeUnsafe(1) },
    metadata: { compactionAttachment: { type: "file", filename: "settings.jsonc", read, result: { type: "text", value: "old" } } },
  })
  const attachments = await Effect.runPromise(SessionCompaction.createPostCompactFileAttachments({
    entries: [{ seq: 1, message }], restore: () => Effect.die("Unexpected file read"),
  }))
  expect(attachments[0]?.attachment).toEqual({ type: "compact_file_reference", filename: "settings.jsonc" })
  expect(attachments[0]?.texts[0]).toContain("no contents were reloaded")
})

test("post-compact file restoration excludes the active plan and loaded memory paths", async () => {
  const assistant = SessionMessage.Assistant.make({
    id: SessionMessage.ID.make("msg_excluded_reads"),
    type: "assistant",
    agent: "build",
    model: { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") },
    content: ["src/main.ts", ".stodex/plans/1-session.md", ".stodex/memory/MEMORY.md"].map(
      (filename, index) =>
        SessionMessage.AssistantTool.make({
          type: "tool",
          id: `call-excluded-read-${index}`,
          name: "read",
          state: { status: "completed", input: { path: filename }, content: [], structured: {} },
          time: { created: DateTime.makeUnsafe(index), completed: DateTime.makeUnsafe(index) },
        }),
    ),
    time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(3) },
  })
  const restored: string[] = []
  const excluded = new Set([".stodex/plans/1-session.md", ".stodex/memory/MEMORY.md"])
  const attachments = await Effect.runPromise(
    SessionCompaction.createPostCompactFileAttachments({
      entries: [{ seq: 1, message: assistant }],
      exclude: (filename) => excluded.has(filename),
      restore: (filename) =>
        Effect.sync(() => {
          restored.push(filename)
          return { type: "text" as const, value: filename }
        }),
    }),
  )

  expect(restored).toEqual(["src/main.ts"])
  expect(attachments).toMatchObject([{ attachment: { type: "file", filename: "src/main.ts" } }])
})

test("post-compact file restoration uses a reference for files above Claude's per-file budget", async () => {
  const message = SessionMessage.Synthetic.make({
    id: SessionMessage.ID.make("msg_prior_file"),
    sessionID: "ses_compaction" as SessionMessage.Synthetic["sessionID"],
    type: "synthetic",
    text: "prior file",
    metadata: {
      modelVisible: true,
      compactionAttachment: { type: "file", filename: "large.ts", read: {}, result: { type: "text", value: "old" } },
    },
    time: { created: DateTime.makeUnsafe(1) },
  })
  const attachments = await Effect.runPromise(
    SessionCompaction.createPostCompactFileAttachments({
      entries: [{ seq: 1, message }],
      restore: () => Effect.succeed({ type: "text" as const, value: "x".repeat(25_000) }),
    }),
  )

  expect(attachments).toMatchObject([
    {
      attachment: { type: "compact_file_reference", filename: "large.ts" },
      texts: [
        "<system-reminder>\nNote: large.ts was referenced before compaction. Its contents are too large to include. Use the read tool only if needed and permitted by the user's instructions.\n</system-reminder>",
      ],
    },
  ])
})

test("post-compact file restoration preserves read media without serializing base64 into reminder text", async () => {
  const message = SessionMessage.Synthetic.make({
    id: SessionMessage.ID.make("msg_prior_image"),
    sessionID: "ses_compaction" as SessionMessage.Synthetic["sessionID"],
    type: "synthetic",
    text: "prior image",
    metadata: {
      modelVisible: true,
      compactionAttachment: { type: "file", filename: "image.png", read: {}, result: { type: "text", value: "old" } },
    },
    time: { created: DateTime.makeUnsafe(1) },
  })
  const attachments = await Effect.runPromise(
    SessionCompaction.createPostCompactFileAttachments({
      entries: [{ seq: 1, message }],
      restore: () =>
        Effect.succeed({
          type: "content" as const,
          value: [
            { type: "text" as const, text: "Image read successfully" },
            {
              type: "file" as const,
              uri: `data:image/png;base64,${"A".repeat(800_000)}`,
              mime: "image/png",
              name: "image.png",
            },
          ],
        }),
    }),
  )

  expect(attachments).toMatchObject([
    {
      attachment: { type: "file", filename: "image.png", result: { type: "content" } },
      texts: [expect.stringContaining('Called the read tool with the following input: {"path":"image.png"}'), ""],
    },
  ])
  expect(attachments.flatMap((attachment) => attachment.texts).join("\n")).not.toContain("aGVsbG8=")
})
