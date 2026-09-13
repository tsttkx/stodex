import { expect, test } from "bun:test"
import { remoteToolUseBlocks } from "../src-claude/components/tasks/remoteToolUseBlocks"

test.each([
  null,
  undefined,
  1,
  "assistant",
  {},
  { type: "assistant" },
  { type: "assistant", message: null },
  { type: "assistant", message: "text" },
  { type: "assistant", message: {} },
  { type: "assistant", message: { content: null } },
  { type: "assistant", message: { content: "text" } },
  { type: "assistant", message: { content: { type: "tool_use", name: "Agent", input: {} } } },
  { type: "user", message: { content: [{ type: "tool_use", name: "Agent", input: {} }] } },
])("remote activity safely ignores unsupported SDK payloads: %j", (message) => {
  expect(remoteToolUseBlocks(message)).toEqual([])
})

test("remote activity retains valid tool blocks in order without cloning cached objects", () => {
  const agent = Object.freeze({ type: "tool_use", id: "agent", name: "Agent", input: { description: "Inspect" } })
  const shell = Object.freeze({ type: "tool_use", id: "shell", name: "Bash", input: { command: "bun test" } })
  const message = Object.freeze({
    type: "assistant",
    message: Object.freeze({
      content: Object.freeze([
        null,
        false,
        "text",
        {},
        { type: "text", text: "Thinking about the task" },
        { type: "thinking", thinking: "Next step" },
        { type: "tool_use", name: 12, input: {} },
        { type: "tool_use", input: {} },
        { type: "tool_use", name: "Agent" },
        agent,
        shell,
      ]),
    }),
  })
  const blocks = remoteToolUseBlocks(message)
  expect(blocks).toEqual([agent, shell])
  expect(blocks[0]).toBe(agent)
  expect(blocks[1]).toBe(shell)
  expect(remoteToolUseBlocks(message)[1]).toBe(shell)
})
