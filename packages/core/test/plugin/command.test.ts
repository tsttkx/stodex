import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { CommandV2 } from "@opencode-ai/core/command"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { CommandPlugin } from "@opencode-ai/core/plugin/command"
import { testEffect } from "../lib/effect"
import { host } from "./host"

const it = testEffect(AppNodeBuilder.build(CommandV2.node))

describe("CommandPlugin.Plugin", () => {
  it.effect("registers built-in init, review, and statusline commands", () =>
    Effect.gen(function* () {
      const command = yield* CommandV2.Service
      yield* CommandPlugin.Plugin.effect(
        host({
          command: { transform: command.transform, reload: command.reload },
        }),
      )

      expect(yield* command.get("init")).toMatchObject({
        name: "init",
        description: "Initialize a new CLAUDE.md file with codebase documentation",
      })
      expect((yield* command.get("init"))?.template).toContain("create a CLAUDE.md file")
      expect(yield* command.get("review")).toMatchObject({
        name: "review",
        description: "Review a pull request",
      })
      expect((yield* command.get("review"))?.template).toContain("PR number: $ARGUMENTS")
      expect(yield* command.get("statusline")).toMatchObject({
        name: "statusline",
        description: "Set up Stodex's status line UI",
        template: "",
      })
    }),
  )
})
