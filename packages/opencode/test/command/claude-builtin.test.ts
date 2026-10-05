import { expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect } from "effect"
import { Command } from "../../src/command"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(Command.node))

it.instance("does not resolve inherited object names as registered commands", () =>
  Effect.gen(function* () {
    const commands = yield* Command.Service
    for (const name of ["__proto__", "constructor", "toString"]) {
      expect(yield* commands.get(name)).toBeUndefined()
      expect(yield* commands.workflowNameConflict(name)).toBeUndefined()
    }
  }),
)

it.instance(
  "registers custom commands whose names match object properties",
  () =>
    Effect.gen(function* () {
      const commands = yield* Command.Service
      for (const name of ["toString", "hasOwnProperty"]) {
        expect(yield* commands.get(name)).toMatchObject({ name, template: `Run ${name}` })
        expect((yield* commands.list()).some((command) => command.name === name)).toBe(true)
        expect(yield* commands.workflowNameConflict(name)).toContain(`Command /${name} already exists`)
      }
    }),
  {
    config: {
      command: Object.fromEntries(["toString", "hasOwnProperty"].map((name) => [name, { template: `Run ${name}` }])),
    },
  },
)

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
