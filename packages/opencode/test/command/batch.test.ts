import { expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { BatchPrompt } from "@opencode-ai/core/plugin/command/batch"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Effect } from "effect"
import { Command } from "../../src/command"
import { SessionPrompt } from "../../src/session/prompt"
import { MessageID } from "../../src/session/schema"
import { Session } from "../../src/session/session"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(Command.node))

it.instance("the actual TUI command registry exposes the shared ordinary worktree batch prompt", () =>
  Effect.gen(function* () {
    const commands = yield* Command.Service
    const batch = yield* commands.get("batch")
    expect(batch).toBeDefined()
    expect(batch?.source).toBe("command")
    expect(batch?.hints).toEqual(["<instruction>"])
    expect(batch?.template).toBe(BatchPrompt.template)
    expect((yield* commands.list()).filter((command) => command.name === "batch")).toHaveLength(1)
  }),
)

const execution = testEffect(AppNodeBuilder.build(LayerNode.group([SessionPrompt.node, Session.node])))

execution.instance(
  "the TUI batch command preserves the user instruction exactly once before admission",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const session = yield* sessions.create({})
      const model = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("batch-model") }
      const inputs: SessionPrompt.PromptInput[] = []
      const driver: SessionPrompt.CommandExecution = {
        model: () => Effect.succeed(model),
        prompt: (input) =>
          Effect.sync(() => {
            inputs.push(input)
            return {
              info: {
                id: input.messageID ?? MessageID.ascending(),
                sessionID: input.sessionID,
                role: "user" as const,
                time: { created: Date.now() },
                agent: input.agent ?? "build",
                model,
              },
              parts: [],
            }
          }),
        messages: () => Effect.die("Batch must use the ordinary prompt admission path"),
        result: () => Effect.die("Batch must not return an unexecuted local command result"),
        summary: () => Effect.die("Batch must not summarize history"),
      }
      for (const instruction of [
        "BATCH_UNIQUE migrate lodash",
        "BATCH_LITERAL preserve $1 and $ARGUMENTS",
        "BATCH_SHELL document !`echo BATCH_LITERAL_SHELL` syntax",
      ]) {
        yield* prompt.command({ sessionID: session.id, command: "batch", arguments: instruction }, driver)
        const text = inputs.at(-1)?.parts.find((part) => part.type === "text")?.text
        expect(text).toBe(BatchPrompt.command(instruction, true).trim())
        expect(text?.split(instruction)).toHaveLength(2)
      }
      expect(inputs).toHaveLength(3)
    }),
  { git: true },
  30_000,
)
