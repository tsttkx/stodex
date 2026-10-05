import { expect, test } from "bun:test"
import { convertToOpenAIResponsesInput } from "@opencode-ai/core/github-copilot/responses/convert-to-openai-responses-input"
import { convertToOpenAICompatibleChatMessages } from "@opencode-ai/core/github-copilot/chat/convert-to-openai-compatible-chat-messages"

for (const store of [false, true]) {
  test.each(["__proto__", "constructor", "toString"])(`replays reasoning ID %s with store=${store}`, async (id) => {
    const result = await convertToOpenAIResponsesInput({
      store,
      systemMessageMode: "system",
      prompt: [
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "first", providerOptions: { copilot: { itemId: id } } },
            {
              type: "reasoning",
              text: "second",
              providerOptions: { copilot: { itemId: id, reasoningEncryptedContent: "ciphertext" } },
            },
          ],
        },
      ],
    })
    expect(result.input).toEqual(
      store
        ? [{ type: "item_reference", id }]
        : [
            {
              type: "reasoning",
              id,
              encrypted_content: "ciphertext",
              summary: [
                { type: "summary_text", text: "first" },
                { type: "summary_text", text: "second" },
              ],
            },
          ],
    )
  })
}

test("keeps encrypted reasoning received on a later summary part", async () => {
  const result = await convertToOpenAIResponsesInput({
    store: false,
    systemMessageMode: "system",
    prompt: [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "first", providerOptions: { copilot: { itemId: "reasoning_1" } } },
          {
            type: "reasoning",
            text: "second",
            providerOptions: { copilot: { itemId: "reasoning_1", reasoningEncryptedContent: "ciphertext" } },
          },
        ],
      },
    ],
  })
  expect(result.input[0]).toMatchObject({ encrypted_content: "ciphertext" })
})

test("keeps tool results after a local shell result", async () => {
  const result = await convertToOpenAIResponsesInput({
    store: false,
    systemMessageMode: "system",
    hasLocalShellTool: true,
    prompt: [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "shell_1",
            toolName: "local_shell",
            output: { type: "json", value: { output: "shell output" } },
          },
          {
            type: "tool-result",
            toolCallId: "read_1",
            toolName: "read",
            output: { type: "text", value: "read output" },
          },
        ],
      },
    ],
  })
  expect(result.input).toEqual([
    { type: "local_shell_call_output", call_id: "shell_1", output: "shell output" },
    { type: "function_call_output", call_id: "read_1", output: "read output" },
  ])
})

test("chat replay preserves every reasoning part", () => {
  const result = convertToOpenAICompatibleChatMessages([
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "first ", providerOptions: { copilot: { reasoningOpaque: "opaque" } } },
        { type: "reasoning", text: "second" },
        { type: "text", text: "answer" },
      ],
    },
  ])
  expect(result[0]).toMatchObject({ reasoning_text: "first second", reasoning_opaque: "opaque", content: "answer" })
})
