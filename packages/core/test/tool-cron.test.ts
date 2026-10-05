import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Global } from "../src/global"
import { Location } from "../src/location"
import { ScheduleStore } from "../src/schedule"
import { AbsolutePath } from "../src/schema"
import { SessionSchema } from "../src/session/schema"
import { CronCreateTool } from "../src/tool/cron-create"
import { ToolRegistry } from "../src/tool/registry"
import { ToolOutputStore } from "../src/tool-output-store"
import { tmpdir } from "./fixture/tmpdir"
import { location } from "./fixture/location"
import { settleTool, toolIdentity } from "./lib/tool"

test.each(["independent session", "concurrent admission"])(
  "cron quota respects %s",
  async (scenario) => {
    await using tmp = await tmpdir()
    const sessionID = SessionSchema.ID.make("ses_cron_quota")
    const count = scenario === "independent session" ? 50 : 49
    const saved = Array.from({ length: count }, (_, index) => ({
      id: index.toString(16).padStart(8, "0"),
      cron: "0 9 1 1 *",
      prompt: `Saved ${index}`,
      createdAt: Date.now(),
      recurring: true,
      durable: true,
      sessionID,
      directory: tmp.path,
    }))
    await Bun.write(path.join(tmp.path, "scheduled-tasks.json"), JSON.stringify(saved))
    await Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const schedules = yield* ScheduleStore.Service
      const target = scenario === "independent session" ? SessionSchema.ID.make("ses_other_cron") : sessionID
      const results = yield* Effect.forEach(
        Array.from({ length: scenario === "independent session" ? 1 : 4 }),
        (_, index) =>
          settleTool(registry, {
            sessionID: target,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: `cron-${index}`,
              name: "CronCreate",
              input: { cron: "0 9 1 1 *", prompt: `New ${index}`, durable: index % 2 === 0 },
            },
          }),
        { concurrency: "unbounded" },
      )
      expect(results.filter((result) => result.result.type !== "error")).toHaveLength(1)
      expect((yield* schedules.list({ sessionID: target })).length).toBe(scenario === "independent session" ? 1 : 50)
      if (scenario === "independent session") {
        expect((yield* schedules.list({ sessionID })).length).toBe(50)
        return
      }
      yield* schedules.remove({ id: saved[0]!.id })
      yield* schedules.create({
        sessionID,
        cron: "0 9 1 1 *",
        prompt: "Available again",
        recurring: true,
        durable: false,
        directory: tmp.path,
      })
      expect((yield* schedules.list({ sessionID })).length).toBe(50)
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(
          LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, CronCreateTool.node, ScheduleStore.node]),
          [
            [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path, config: path.join(tmp.path, "config") })],
            [
              Location.node,
              Layer.succeed(
                Location.Service,
                Location.Service.of(location({ directory: AbsolutePath.make(tmp.path) })),
              ),
            ],
            [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
          ],
        ),
      ),
      Effect.scoped,
      Effect.runPromise,
    )
  },
  20_000,
)
