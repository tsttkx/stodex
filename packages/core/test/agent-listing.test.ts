import { afterEach, describe, expect, test } from "bun:test"
import { Message, ToolDefinition } from "@opencode-ai/llm"
import { AgentV2 } from "@opencode-ai/core/agent"
import { AgentListing } from "@opencode-ai/core/session/runner/agent-listing"

const original = process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES

afterEach(() => {
  if (original === undefined) delete process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES
  else process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES = original
})

const task = new ToolDefinition({
  name: AgentListing.AGENT_TOOL_NAME,
  description: "Launch an agent",
  inputSchema: { type: "object", properties: {} },
})

const agent = (
  id: string,
  options: {
    readonly description?: string
    readonly mode?: AgentV2.Info["mode"]
    readonly hidden?: boolean
    readonly permissions?: AgentV2.Info["permissions"]
  } = {},
) =>
  AgentV2.Info.make({
    ...AgentV2.Info.empty(AgentV2.ID.make(id)),
    description: options.description ?? `${id} description`,
    mode: options.mode ?? "subagent",
    hidden: options.hidden ?? false,
    permissions: options.permissions ?? [],
  })

describe("AgentListing", () => {
  test("uses the Claude environment gate and requires the Agent tool", () => {
    delete process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES
    expect(AgentListing.enabled()).toBe(false)

    process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES = "yes"
    expect(AgentListing.enabled()).toBe(true)
    expect(AgentListing.prepare({ agents: [agent("reviewer")], tools: [], permissions: [], messages: [] })).toBeUndefined()

    process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES = "off"
    expect(AgentListing.enabled()).toBe(false)
  })

  test("formats effective Stodex tool restrictions with the Claude wording", () => {
    expect(
      AgentListing.formatAgentLine(
        agent("reviewer", {
          permissions: [
            { action: "read", resource: "*", effect: "allow" },
            { action: "edit", resource: "*", effect: "allow" },
            { action: "edit", resource: "*", effect: "deny" },
          ],
        }),
      ),
    ).toBe("- reviewer: reviewer description (Tools: read)")
    expect(
      AgentListing.formatAgentLine(
        agent("restricted", { permissions: [{ action: "bash", resource: "*", effect: "deny" }] }),
      ),
    ).toBe("- restricted: restricted description (Tools: All tools except bash)")
    expect(AgentListing.formatAgentLine(agent("general"))).toBe(
      "- general: general description (Tools: All tools)",
    )
  })

  test("announces the initial filtered pool in deterministic order", () => {
    process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES = "true"
    const prepared = AgentListing.prepare({
      agents: [
        agent("zeta"),
        agent("hidden", { hidden: true }),
        agent("primary", { mode: "primary" }),
        agent("denied"),
        agent("alpha"),
      ],
      tools: [task],
      permissions: [{ action: AgentListing.AGENT_TOOL_NAME, resource: "denied", effect: "deny" }],
      messages: [],
    })

    expect(prepared?.delta).toEqual({
      addedTypes: ["alpha", "zeta"],
      addedLines: [
        "- alpha: alpha description (Tools: All tools)",
        "- zeta: zeta description (Tools: All tools)",
      ],
      removedTypes: [],
      isInitial: true,
      showConcurrencyNote: true,
    })
    expect(prepared?.message).toBe(
      "<system-reminder>\nAvailable agent types for the Agent tool:\n- alpha: alpha description (Tools: All tools)\n- zeta: zeta description (Tools: All tools)\n\nLaunch multiple agents concurrently whenever possible, to maximize performance; to do that, use a single message with multiple tool uses.\n</system-reminder>",
    )
  })

  test("reconstructs prior deltas and reports sorted additions and removals", () => {
    process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES = "true"
    const messages = [
      Message.make({
        role: "user",
        content: "initial delta",
        metadata: {
          agentListingDelta: { addedTypes: ["old", "beta"], removedTypes: [] },
        },
      }),
      Message.make({
        role: "user",
        content: "later delta",
        metadata: {
          agentListingDelta: { addedTypes: [], removedTypes: ["beta"] },
        },
      }),
    ]
    const prepared = AgentListing.prepare({
      agents: [agent("beta"), agent("alpha")],
      tools: [task],
      permissions: [],
      messages,
    })

    expect(prepared?.delta).toMatchObject({
      addedTypes: ["alpha", "beta"],
      removedTypes: ["old"],
      isInitial: false,
    })
    expect(prepared?.message).toContain("New agent types are now available for the Agent tool:")
    expect(prepared?.message).toContain("The following agent types are no longer available:\n- old")
    expect(
      AgentListing.prepare({
        agents: [agent("alpha"), agent("beta")],
        tools: [task],
        permissions: [],
        messages: [
          ...messages,
          Message.make({
            role: "user",
            content: prepared?.message ?? "",
            metadata: { agentListingDelta: prepared?.delta },
          }),
        ],
      }),
    ).toBeUndefined()
  })
})
