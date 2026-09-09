import { expect, test } from "bun:test"
import { Effect } from "effect"
import { LLMEvent, LLMResponse, Model, type LLMRequest } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { AutoMode } from "../src/permission/auto-mode"

const model = Model.make({ id: "test", provider: "test", route })
const input = { sessionID: "ses_auto", model, messages: [], tool: "bash", args: { command: "bun test" } }

test("auto mode classifies native model requests and allows approved actions without asking", async () => {
  const requests: LLMRequest[] = []
  const auto = AutoMode.make({ generate: (request) => {
    requests.push(request)
    return Effect.succeed(LLMResponse.fromEvents([
      LLMEvent.toolCall({ id: "classifier", name: "classify_result", input: { thinking: "Project tests", shouldBlock: false, reason: "Requested tests" } }),
      LLMEvent.finish({ reason: "tool-calls" }),
    ])!)
  } })
  expect(await Effect.runPromise(auto.classify(input))).toEqual({ behavior: "allow" })
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({ querySource: "auto_mode", thinking: { type: "disabled" }, toolChoice: { type: "tool", name: "classify_result" } })
  expect(await Effect.runPromise(auto.classify({ ...input, tool: "TaskList" }))).toEqual({ behavior: "allow" })
  expect(requests).toHaveLength(1)
})

test("auto mode denies blocked actions before falling back after three consecutive denials", async () => {
  const auto = AutoMode.make({ generate: () => Effect.succeed(LLMResponse.fromEvents([
    LLMEvent.toolCall({ id: "classifier", name: "classify_result", input: { thinking: "Destructive", shouldBlock: true, reason: "Unrequested deletion" } }),
    LLMEvent.finish({ reason: "tool-calls" }),
  ])!) })
  expect((await Effect.runPromise(auto.classify(input)))?.behavior).toBe("deny")
  expect((await Effect.runPromise(auto.classify(input)))?.behavior).toBe("deny")
  expect(await Effect.runPromise(auto.classify(input))).toBeUndefined()
  expect((await Effect.runPromise(auto.classify({ ...input, sessionID: "ses_other" })))?.behavior).toBe("deny")
  auto.recordSuccess(input.sessionID)
  expect((await Effect.runPromise(auto.classify(input)))?.behavior).toBe("deny")
})

test("malformed classifier output cannot auto approve an action", async () => {
  const auto = AutoMode.make({ generate: () => Effect.succeed(LLMResponse.fromEvents([LLMEvent.finish({ reason: "stop" })])!) })
  expect((await Effect.runPromise(auto.classify(input)))?.behavior).toBe("deny")
})
