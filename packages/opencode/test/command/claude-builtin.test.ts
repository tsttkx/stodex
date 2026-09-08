import { expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect } from "effect"
import { Command } from "../../src/command"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(Command.node))

it.instance("registers Claude Code init, review, and statusline prompts", () =>
  Effect.gen(function* () {
    const init = yield* Command.Service.use((service) => service.get("init"))
    const review = yield* Command.Service.use((service) => service.get("review"))
    const statusLine = yield* Command.Service.use((service) => service.get("statusline"))

    expect(init).toMatchObject({
      name: "init",
      description: "Initialize a new CLAUDE.md file with codebase documentation",
    })
    expect(yield* Effect.promise(() => Promise.resolve(init?.template))).toContain("create a CLAUDE.md file")
    expect(review).toMatchObject({
      name: "review",
      description: "Review a pull request",
    })
    expect(yield* Effect.promise(() => Promise.resolve(review?.template))).toContain("PR number: $ARGUMENTS")
    expect(statusLine).toMatchObject({
      name: "statusline",
      description: "Set up Stodex's status line UI",
      template: "",
    })
  }),
)
