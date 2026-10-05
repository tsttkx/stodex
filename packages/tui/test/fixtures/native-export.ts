import { randomUUID } from "node:crypto"
import assert from "node:assert/strict"
import { instances } from "@anthropic/ink"
import { renderMessagesToPlainText } from "../../src-claude/utils/exportRenderer"
import { createAssistantMessage, createUserMessage } from "../../src-claude/utils/messages"

process.send?.("ready")
const existing = new Set(instances.keys())
console.log(
  await renderMessagesToPlainText(
    [
      {
        type: "system",
        uuid: randomUUID(),
        subtype: "informational",
        content: "Export status",
        level: "info",
        message: null,
      },
      createUserMessage({ content: "Export question" }),
      createAssistantMessage({ content: "Export answer" }),
    ],
    [],
    100,
  ),
)
assert.deepEqual(new Set(instances.keys()), existing)
process.send?.("rendered")
process.disconnect?.()
