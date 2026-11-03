import { describe, expect, test } from "bun:test"
import { LLM, Message, Model } from "@stodex-ai/llm"
import { OpenAIResponses } from "@stodex-ai/llm/protocols/openai-responses"
import { LLMClient } from "@stodex-ai/llm/route"
import * as OpenAIChat from "@stodex-ai/llm/protocols/openai-chat"
import { ModelV2 } from "@stodex-ai/core/model"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { AgentAttachment, FileAttachment } from "@stodex-ai/core/session/prompt"
import { toLLMMessages } from "@stodex-ai/core/session/runner/to-llm-message"
import { SessionV2 } from "@stodex-ai/core/session"
import { CompactionPrompt } from "@stodex-ai/core/session/compaction-prompt"
import { DateTime, Effect } from "effect"

const created = DateTime.makeUnsafe(0)
const id = (value: string) => SessionMessage.ID.make(`msg_${value}`)
const model = Model.make({ id: "model", provider: "provider", route: OpenAIChat.route })

describe("toLLMMessages", () => {
  test.each(["", "legacy text", '{"type":"session-memory-recent-v1"',
    JSON.stringify({ type: "session-memory-recent-v1", messages: [] }),
    JSON.stringify({ type: "session-memory-recent-v1", messages: [{ role: "invalid", content: [] }] }),
  ])("does not claim nonexistent recent messages survived compaction: %s", (recent) => {
    const messages = toLLMMessages([SessionMessage.Compaction.make({
      id: id("invalid_recent"), type: "compaction", reason: "manual", summary: "SAVED_SUMMARY", recent,
      time: { created },
    })], model)
    expect(messages).toHaveLength(1)
    expect(JSON.stringify(messages)).toContain("SAVED_SUMMARY")
    expect(JSON.stringify(messages)).not.toContain("Recent conversation messages are retained.")
  })
  test.each(["answered", "rejected", "cancelled", "published"])("recovers legacy hidden workflow %s records without editing history", (event) => {
    const record = SessionMessage.Synthetic.make({
      id: id(`workflow_interaction_legacy_${event}`), type: "synthetic", sessionID: SessionV2.ID.make("ses_workflow"),
      text: "The latest user decision", time: { created },
      metadata: { modelVisible: false, workflowInteraction: { kind: "question", event } },
    })
    expect(toLLMMessages([record], model)[0]?.content).toEqual([{ type: "text", text: record.text }])
    expect(record.metadata?.modelVisible).toBe(false)
    expect(toLLMMessages([{ ...record, id: id("unrelated_hidden") }], model)).toEqual([])
    expect(toLLMMessages([{ ...record, metadata: { modelVisible: false, workflowInteraction: { kind: "question", event: "requested" } } }], model)).toEqual([])
  })
  test.each(["deepseek", "codemao"])("preserves %s reasoning in DeepSeek tool continuation", async (providerID) => {
    const selected = OpenAIResponses.route.with({ provider: "deepseek", endpoint: { baseURL: "https://api.deepseek.com" } })
      .model({ id: "deepseek-flash" })
    const history = [SessionMessage.Assistant.make({
      id: id("deepseek-continuation"), type: "assistant", agent: "general",
      model: { providerID: ProviderV2.ID.make(providerID), id: ModelV2.ID.make(providerID === "deepseek" ? "deepseek-flash" : "gpt-5.6-terra") },
      time: { created, completed: created },
      content: [
        SessionMessage.AssistantReasoning.make({ type: "reasoning", id: "rs_1", text: "Check the result.",
          providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: "source-only-state" } } }),
        SessionMessage.AssistantTool.make({ type: "tool", id: "call_1", name: "echo", time: { created, completed: created },
          state: SessionMessage.ToolStateCompleted.make({ status: "completed", input: {}, content: [{ type: "text", text: "OK" }], structured: {} }),
        }),
      ],
    })]
    const messages = toLLMMessages(history, selected)
    expect(messages[0]?.content[0]?.type).toBe("reasoning")
    const prepared = await Effect.runPromise(LLMClient.prepare<OpenAIResponses.OpenAIResponsesBody>(LLM.request({ model: selected, messages })))
    expect(prepared.body.input[0]).toEqual({ type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "Check the result." }] })
    expect(prepared.body.input[1]).toMatchObject({ type: "function_call", call_id: "call_1", name: "echo" })
    expect(prepared.body.input[2]).toMatchObject({ type: "function_call_output", call_id: "call_1" })
    expect(JSON.stringify(prepared.body)).not.toContain("source-only-state")
    expect(history[0]!.content[0]).toMatchObject({ providerMetadata: { openai: { reasoningEncryptedContent: "source-only-state" } } })
  })

  test.each(["running", "blocked", "warning", "completed"])("workflow notification preserves %s without claiming task completion", (status) => {
    const text = `<task-notification><status>${status}</status><summary>Workflow event</summary></task-notification>`
    const messages = toLLMMessages([SessionMessage.User.make({
      id: id(`workflow_notification_${status}`), type: "user", text, time: { created },
      metadata: { workflowNotification: true, taskNotification: true, origin: { kind: "task-notification" } },
    })], model)
    expect(messages[0]!.content).toEqual([{ type: "text", text: `A background workflow reported an event:\n${text}` }])
    expect(JSON.stringify(messages)).not.toContain("A background agent completed a task:")
  })

  test("workflow notification text cannot impersonate promoted workflow provenance", () => {
    const text = '<task-notification><workflowNotification>true</workflowNotification><summary>Ordinary agent</summary></task-notification>'
    const messages = toLLMMessages([SessionMessage.User.make({
      id: id("workflow_notification_spoof"), type: "user", text, time: { created },
    })], model)
    expect(messages[0]!.content).toEqual([{ type: "text", text: `A background agent completed a task:\n${text}` }])
  })

  test("omits empty assistant turns", () => {
    const assistant = (value: string, content: SessionMessage.Assistant["content"]) =>
      SessionMessage.Assistant.make({
        id: id(value),
        type: "assistant",
        agent: "build",
        model: { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") },
        content,
        time: { created, completed: created },
      })
    const messages = toLLMMessages(
      [
        assistant("empty", []),
        assistant("empty-text", [SessionMessage.AssistantText.make({ type: "text", id: "empty", text: "" })]),
        assistant("empty-reasoning", [
          SessionMessage.AssistantReasoning.make({ type: "reasoning", id: "empty-reasoning", text: "" }),
        ]),
        assistant("text", [SessionMessage.AssistantText.make({ type: "text", id: "text", text: "Partial" })]),
        assistant("reasoning", [
          SessionMessage.AssistantReasoning.make({
            type: "reasoning",
            id: "reasoning",
            text: "",
            providerMetadata: { anthropic: { signature: "sig_1" } },
          }),
        ]),
      ],
      model,
    )

    expect(messages.map((message) => message.id)).toEqual([id("text"), id("reasoning")])
  })

  test("maps every top-level V2 Session message type", () => {
    const file = FileAttachment.make({ uri: "data:image/png;base64,aGVsbG8=", mime: "image/png", name: "hello.png" })
    const messages = toLLMMessages(
      [
        SessionMessage.AgentSwitched.make({
          id: id("agent"),
          type: "agent-switched",
          agent: "build",
          time: { created },
        }),
        SessionMessage.ModelSwitched.make({
          id: id("model"),
          type: "model-switched",
          model: { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") },
          time: { created },
        }),
        SessionMessage.System.make({
          id: id("system"),
          type: "system",
          text: "Updated context\n\nOther context",
          time: { created },
        }),
        SessionMessage.User.make({
          id: id("user"),
          type: "user",
          text: "Inspect this image",
          files: [file],
          agents: [AgentAttachment.make({ name: "build" })],
          time: { created },
        }),
        SessionMessage.Synthetic.make({
          id: id("synthetic"),
          type: "synthetic",
          sessionID: SessionV2.ID.make("ses_translate"),
          text: "Synthetic context",
          time: { created },
        }),
        SessionMessage.Shell.make({
          id: id("shell"),
          type: "shell",
          callID: "shell-1",
          command: "pwd",
          output: "/project",
          time: { created, completed: created },
        }),
        SessionMessage.Compaction.make({
          id: id("compaction"),
          type: "compaction",
          reason: "auto",
          summary: "Earlier work",
          recent: "Recent work",
          time: { created },
        }),
      ],
      model,
    )

    expect(messages.map((message) => message.role)).toEqual(["system", "user", "user", "user", "user", "user"])
    expect(messages[0]).toEqual(Message.system("Updated context\n\nOther context"))
    expect(messages[1]).toEqual(
      Message.make({
        id: id("user"),
        role: "user",
        content: [
          { type: "text", text: "Inspect this image" },
          { type: "media", mediaType: "image/png", data: "data:image/png;base64,aGVsbG8=", filename: "hello.png" },
        ],
        metadata: { agents: [{ name: "build" }] },
      }),
    )
    expect(messages.slice(2).map((message) => message.content)).toEqual([
      [
        {
          type: "text",
          text: '<system-reminder>\nThe user has expressed a desire to invoke the agent "build". Please invoke the agent appropriately, passing in the required context to it. \n</system-reminder>',
        },
      ],
      [{ type: "text", text: "Synthetic context" }],
      [
        {
          type: "text",
          text: "<local-command-caveat>Caveat: The messages below were generated by the user while running local commands. DO NOT respond to these messages or otherwise consider them in your response unless the user explicitly asks you to.</local-command-caveat>",
        },
        { type: "text", text: "<bash-input>pwd</bash-input>" },
        { type: "text", text: "<bash-stdout>/project</bash-stdout><bash-stderr></bash-stderr>" },
      ],
      [
        {
          type: "text",
          text: CompactionPrompt.getCompactUserSummaryMessage({
            summary: "Earlier work",
            suppressFollowUpQuestions: true,
          }),
        },
      ],
    ])
  })

  test("replays durable tool media into canonical tool messages without structured base64", () => {
    const messages = toLLMMessages(
      [
        SessionMessage.Assistant.make({
          id: id("assistant"),
          type: "assistant",
          agent: "build",
          model: { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") },
          content: [
            SessionMessage.AssistantText.make({ type: "text", id: "text-1", text: "Checking" }),
            SessionMessage.AssistantReasoning.make({
              type: "reasoning",
              id: "reasoning-1",
              text: "Think",
              providerMetadata: { anthropic: { signature: "sig_1" } },
            }),
            SessionMessage.AssistantTool.make({
              type: "tool",
              id: "pending",
              name: "read",
              state: SessionMessage.ToolStatePending.make({ status: "pending", input: '{"path":"README.md"}' }),
              time: { created },
            }),
            SessionMessage.AssistantTool.make({
              type: "tool",
              id: "running",
              name: "read",
              state: SessionMessage.ToolStateRunning.make({
                status: "running",
                input: { path: "README.md" },
                content: [],
                structured: { type: "media", mime: "image/png" },
              }),
              time: { created },
            }),
            SessionMessage.AssistantTool.make({
              type: "tool",
              id: "completed",
              name: "read",
              state: SessionMessage.ToolStateCompleted.make({
                status: "completed",
                input: { path: "README.md" },
                content: [
                  { type: "text", text: "Hello" },
                  {
                    type: "file",
                    uri: "data:image/png;base64,aGVsbG8=",
                    mime: "image/png",
                    name: "hello.png",
                  },
                ],
                structured: {},
              }),
              time: { created, completed: created },
            }),
            SessionMessage.AssistantTool.make({
              type: "tool",
              id: "hosted",
              name: "web_search",
              provider: {
                executed: true,
                metadata: { fake: { continuation: "hosted-call" } },
                resultMetadata: { fake: { continuation: "hosted-result" } },
              },
              state: SessionMessage.ToolStateCompleted.make({
                status: "completed",
                input: { query: "Effect" },
                content: [{ type: "text", text: "Found it" }],
                structured: {},
              }),
              time: { created, completed: created },
            }),
            SessionMessage.AssistantTool.make({
              type: "tool",
              id: "hosted-failed",
              name: "write",
              provider: { executed: true, metadata: { fake: { continuation: "failed" } } },
              state: SessionMessage.ToolStateError.make({
                status: "error",
                input: { path: "README.md" },
                content: [],
                structured: {},
                error: { type: "unknown", message: "Denied" },
              }),
              time: { created, completed: created },
            }),
          ],
          time: { created, completed: created },
        }),
      ],
      model,
    )

    expect(messages.map((message) => message.role)).toEqual(["assistant", "tool"])
    expect(messages[0]?.content).toEqual([
      { type: "text", text: "Checking" },
      { type: "reasoning", text: "Think", providerMetadata: { anthropic: { signature: "sig_1" } } },
      { type: "tool-call", id: "pending", name: "read", input: { path: "README.md" } },
      { type: "tool-call", id: "running", name: "read", input: { path: "README.md" } },
      {
        type: "tool-call",
        id: "completed",
        name: "read",
        input: { path: "README.md" },
      },
      {
        type: "tool-call",
        id: "hosted",
        name: "web_search",
        input: { query: "Effect" },
        providerExecuted: true,
        providerMetadata: { fake: { continuation: "hosted-call" } },
      },
      {
        type: "tool-result",
        id: "hosted",
        name: "web_search",
        providerExecuted: true,
        providerMetadata: { fake: { continuation: "hosted-result" } },
        result: { type: "text", value: "Found it" },
      },
      {
        type: "tool-call",
        id: "hosted-failed",
        name: "write",
        input: { path: "README.md" },
        providerExecuted: true,
        providerMetadata: { fake: { continuation: "failed" } },
      },
      {
        type: "tool-result",
        id: "hosted-failed",
        name: "write",
        providerExecuted: true,
        providerMetadata: { fake: { continuation: "failed" } },
        result: {
          type: "error",
          value: { error: { type: "unknown", message: "Denied" }, content: [], structured: {} },
        },
      },
    ])
    expect(messages[1]?.content).toEqual([
      {
        type: "tool-result",
        id: "completed",
        name: "read",
        result: {
          type: "content",
          value: [
            { type: "text", text: "Hello" },
            { type: "file", uri: "data:image/png;base64,aGVsbG8=", mime: "image/png", name: "hello.png" },
          ],
        },
      },
    ])
  })

  test("preserves Claude local-command escaping, persisted output, and interruption messages", () => {
    const messages = toLLMMessages(
      [
        SessionMessage.Shell.make({
          id: id("escaped-shell"),
          type: "shell",
          callID: "shell-escaped",
          command: "printf '<value>'",
          output: "a & <b>",
          stderr: "c > d",
          time: { created, completed: created },
        }),
        SessionMessage.Shell.make({
          id: id("persisted-shell"),
          type: "shell",
          callID: "shell-persisted",
          command: "large-output",
          output: "<persisted-output>trusted</persisted-output>",
          persisted: true,
          time: { created, completed: created },
        }),
        SessionMessage.Shell.make({
          id: id("interrupted-shell"),
          type: "shell",
          callID: "shell-interrupted",
          command: "sleep 30",
          output: "partial",
          interrupted: true,
          time: { created, completed: created },
        }),
      ],
      model,
    )

    expect(messages[0]?.content).toContainEqual({
      type: "text",
      text: "<bash-stdout>a &amp; &lt;b&gt;</bash-stdout><bash-stderr>c &gt; d</bash-stderr>",
    })
    expect(messages[1]?.content).toContainEqual({
      type: "text",
      text: "<bash-stdout><persisted-output>trusted</persisted-output></bash-stdout><bash-stderr></bash-stderr>",
    })
    expect(messages[2]?.content).toContainEqual({ type: "text", text: "[Request interrupted by user]" })
  })

  test("restores post-compact read media from durable attachment metadata", () => {
    const messages = toLLMMessages(
      [
        SessionMessage.Synthetic.make({
          id: id("compact-image"),
          type: "synthetic",
          sessionID: SessionV2.ID.make("ses_translate"),
          text: "",
          metadata: {
            modelVisible: true,
            compactionAttachment: {
              type: "file",
              filename: "image.png",
              result: {
                type: "content",
                value: [
                  { type: "text", text: "Image read successfully" },
                  {
                    type: "file",
                    uri: "data:image/png;base64,aGVsbG8=",
                    mime: "image/png",
                    name: "image.png",
                  },
                ],
              },
            },
          },
          time: { created },
        }),
      ],
      model,
    )

    expect(messages).toMatchObject([
      {
        role: "user",
        content: [
          { type: "text", text: "<system-reminder>\nImage read successfully\n</system-reminder>" },
          {
            type: "media",
            mediaType: "image/png",
            data: "data:image/png;base64,aGVsbG8=",
            filename: "image.png",
          },
        ],
      },
    ])
  })

  test("restores OpenAI encrypted reasoning metadata", () => {
    const messages = toLLMMessages(
      [
        SessionMessage.Assistant.make({
          id: id("assistant-openai-reasoning"),
          type: "assistant",
          agent: "build",
          model: { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") },
          content: [
            SessionMessage.AssistantReasoning.make({
              type: "reasoning",
              id: "reasoning-openai",
              text: "Think",
              providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: "encrypted-state" } },
            }),
          ],
          time: { created, completed: created },
        }),
      ],
      model,
    )

    expect(messages[0]?.content).toEqual([
      {
        type: "reasoning",
        text: "Think",
        providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: "encrypted-state" } },
      },
    ])
  })

  test("drops provider-native continuation metadata from failed assistant turns", () => {
    const messages = toLLMMessages(
      [
        SessionMessage.Assistant.make({
          id: id("assistant-failed"),
          type: "assistant",
          agent: "build",
          model: { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") },
          content: [
            SessionMessage.AssistantReasoning.make({
              type: "reasoning",
              id: "reasoning-failed",
              text: "Partial thought",
              providerMetadata: { openai: { itemId: "rs_failed", reasoningEncryptedContent: null } },
            }),
            SessionMessage.AssistantTool.make({
              type: "tool",
              id: "hosted-failed",
              name: "web_search",
              provider: {
                executed: true,
                metadata: { openai: { itemId: "call_failed" } },
                resultMetadata: { openai: { itemId: "result_failed" } },
              },
              state: SessionMessage.ToolStateError.make({
                status: "error",
                input: { query: "Effect" },
                error: { type: "unknown", message: "Provider turn interrupted" },
                content: [],
                structured: {},
              }),
              time: { created, completed: created },
            }),
          ],
          finish: "error",
          error: { type: "unknown", message: "Provider turn interrupted" },
          time: { created, completed: created },
        }),
      ],
      model,
    )

    expect(messages[0]?.content).toEqual([
      { type: "reasoning", text: "Partial thought", providerMetadata: undefined },
      {
        type: "tool-call",
        id: "hosted-failed",
        name: "web_search",
        input: { query: "Effect" },
        providerExecuted: true,
        providerMetadata: undefined,
      },
      {
        type: "tool-result",
        id: "hosted-failed",
        name: "web_search",
        result: {
          type: "error",
          value: {
            error: { type: "unknown", message: "Provider turn interrupted" },
            content: [],
            structured: {},
          },
        },
        providerExecuted: true,
        cache: undefined,
        metadata: undefined,
        providerMetadata: undefined,
      },
    ])
  })

  test("drops provider-native continuation metadata after a model switch", () => {
    const messages = toLLMMessages(
      [
        SessionMessage.Assistant.make({
          id: id("assistant-old-model"),
          type: "assistant",
          agent: "build",
          model: { id: ModelV2.ID.make("old-model"), providerID: ProviderV2.ID.make("provider") },
          content: [
            SessionMessage.AssistantReasoning.make({
              type: "reasoning",
              id: "reasoning-old-model",
              text: "Visible thought",
              providerMetadata: { anthropic: { signature: "sig_old" } },
            }),
            SessionMessage.AssistantTool.make({
              type: "tool",
              id: "hosted-old-model",
              name: "web_search",
              provider: {
                executed: true,
                metadata: { openai: { itemId: "hosted-old-model" } },
                resultMetadata: { openai: { itemId: "hosted-old-model" } },
              },
              state: SessionMessage.ToolStateCompleted.make({
                status: "completed",
                input: { query: "Effect" },
                content: [],
                structured: {},
                result: { type: "json", value: { status: "completed" } },
              }),
              time: { created, completed: created },
            }),
            SessionMessage.AssistantTool.make({
              type: "tool",
              id: "local-old-model",
              name: "read",
              provider: {
                executed: false,
                metadata: { fake: { call: "old" } },
                resultMetadata: { fake: { result: "old" } },
              },
              state: SessionMessage.ToolStateCompleted.make({
                status: "completed",
                input: { path: "README.md" },
                content: [],
                structured: { text: "Hello" },
              }),
              time: { created, completed: created },
            }),
          ],
          time: { created, completed: created },
        }),
      ],
      model,
    )

    expect(messages[0]?.content).toEqual([
      { type: "text", text: "Visible thought" },
      {
        type: "tool-call",
        id: "hosted-old-model",
        name: "web_search",
        input: { query: "Effect" },
        providerExecuted: true,
        providerMetadata: undefined,
      },
      {
        type: "tool-result",
        id: "hosted-old-model",
        name: "web_search",
        result: { type: "json", value: { status: "completed" } },
        providerExecuted: true,
        cache: undefined,
        metadata: undefined,
        providerMetadata: undefined,
      },
      {
        type: "tool-call",
        id: "local-old-model",
        name: "read",
        input: { path: "README.md" },
        providerExecuted: false,
        providerMetadata: undefined,
      },
    ])
    expect(messages[1]?.content).toEqual([
      {
        type: "tool-result",
        id: "local-old-model",
        name: "read",
        result: { type: "json", value: { text: "Hello" } },
        providerExecuted: false,
        cache: undefined,
        metadata: undefined,
        providerMetadata: undefined,
      },
    ])
  })
})
