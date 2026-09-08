import { afterEach, describe, expect, test } from "bun:test"
import { Message } from "@opencode-ai/llm"
import { MCPInstructionsDelta } from "@opencode-ai/core/session/runner/mcp-instructions-delta"

const original = {
  CLAUDE_CODE_MCP_INSTR_DELTA: process.env.CLAUDE_CODE_MCP_INSTR_DELTA,
  USER_TYPE: process.env.USER_TYPE,
}

afterEach(() => {
  Object.entries(original).forEach(([key, value]) => {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  })
})

describe("MCPInstructionsDelta", () => {
  test("uses the Claude environment gate and ant default", () => {
    delete process.env.CLAUDE_CODE_MCP_INSTR_DELTA
    delete process.env.USER_TYPE
    expect(MCPInstructionsDelta.enabled()).toBe(false)

    process.env.USER_TYPE = "ant"
    expect(MCPInstructionsDelta.enabled()).toBe(true)

    process.env.CLAUDE_CODE_MCP_INSTR_DELTA = "off"
    expect(MCPInstructionsDelta.enabled()).toBe(false)

    process.env.CLAUDE_CODE_MCP_INSTR_DELTA = ""
    expect(MCPInstructionsDelta.enabled()).toBe(true)

    process.env.USER_TYPE = "external"
    process.env.CLAUDE_CODE_MCP_INSTR_DELTA = " yes "
    expect(MCPInstructionsDelta.enabled()).toBe(true)

    process.env.CLAUDE_CODE_MCP_INSTR_DELTA = " OFF "
    expect(MCPInstructionsDelta.enabled()).toBe(false)
  })

  test("announces the initial instruction blocks in deterministic order", () => {
    process.env.CLAUDE_CODE_MCP_INSTR_DELTA = "true"
    const prepared = MCPInstructionsDelta.prepare({
      servers: [
        { name: "zeta", instructions: "Use zeta tools." },
        { name: "silent" },
        { name: "alpha", instructions: "Use alpha tools." },
      ],
      messages: [],
    })

    expect(prepared?.delta).toEqual({
      addedNames: ["alpha", "zeta"],
      addedBlocks: ["## alpha\nUse alpha tools.", "## zeta\nUse zeta tools."],
      removedNames: [],
    })
    expect(prepared?.message).toBe(
      "<system-reminder>\n# MCP Server Instructions\n\nThe following MCP servers have provided instructions for how to use their tools and resources:\n\n## alpha\nUse alpha tools.\n\n## zeta\nUse zeta tools.\n</system-reminder>",
    )
  })

  test("reconstructs prior deltas and reports sorted additions and removals", () => {
    process.env.CLAUDE_CODE_MCP_INSTR_DELTA = "true"
    const messages = [
      Message.make({
        role: "user",
        content: "initial delta",
        metadata: {
          mcpInstructionsDelta: {
            addedNames: ["old", "beta", "silent"],
            addedBlocks: [],
            removedNames: [],
          },
        },
      }),
      Message.make({
        role: "user",
        content: "later delta",
        metadata: {
          mcpInstructionsDelta: { addedNames: [], addedBlocks: [], removedNames: ["beta"] },
        },
      }),
    ]
    const prepared = MCPInstructionsDelta.prepare({
      servers: [
        { name: "silent" },
        { name: "beta", instructions: "Beta instructions" },
        { name: "alpha", instructions: "Alpha instructions" },
      ],
      messages,
    })

    expect(prepared?.delta).toEqual({
      addedNames: ["alpha", "beta"],
      addedBlocks: ["## alpha\nAlpha instructions", "## beta\nBeta instructions"],
      removedNames: ["old"],
    })
    expect(prepared?.message).toContain(
      "The following MCP servers have disconnected. Their instructions above no longer apply:\nold",
    )
    expect(
      MCPInstructionsDelta.prepare({
        servers: [
          { name: "silent" },
          { name: "beta", instructions: "Beta instructions" },
          { name: "alpha", instructions: "Alpha instructions" },
        ],
        messages: [
          ...messages,
          Message.make({
            role: "user",
            content: prepared?.message ?? "",
            metadata: { mcpInstructionsDelta: prepared?.delta },
          }),
        ],
      }),
    ).toBeUndefined()
  })

  test("does not remove a connected server that currently has no instructions", () => {
    process.env.CLAUDE_CODE_MCP_INSTR_DELTA = "true"
    expect(
      MCPInstructionsDelta.prepare({
        servers: [{ name: "silent" }],
        messages: [
          Message.make({
            role: "user",
            content: "prior",
            metadata: {
              mcpInstructionsDelta: {
                addedNames: ["silent"],
                addedBlocks: ["## silent\nPrior instructions"],
                removedNames: [],
              },
            },
          }),
        ],
      }),
    ).toBeUndefined()
  })

  test("keys duplicate connections by server name and keeps the last instruction block", () => {
    process.env.CLAUDE_CODE_MCP_INSTR_DELTA = "true"
    expect(
      MCPInstructionsDelta.prepare({
        servers: [
          { name: "duplicate", instructions: "First" },
          { name: "duplicate", instructions: "Second" },
        ],
        messages: [],
      })?.delta,
    ).toEqual({
      addedNames: ["duplicate"],
      addedBlocks: ["## duplicate\nSecond"],
      removedNames: [],
    })
  })
})
