import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { AgentV2 } from "@opencode-ai/core/agent"
import { CommandV2 } from "@opencode-ai/core/command"
import { Config } from "@opencode-ai/core/config"
import { ConfigAgentPlugin } from "@opencode-ai/core/config/plugin/agent"
import { ConfigCommandPlugin } from "@opencode-ai/core/config/plugin/command"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SkillV2 } from "@opencode-ai/core/skill"
import { tempLocationLayer } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { agentHost, host } from "../plugin/host"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([AgentV2.node, CommandV2.node, SkillV2.node, FSUtil.node, Global.node, Location.node]),
    [[Location.node, tempLocationLayer]],
  ),
)

for (const prefix of ["", "\uFEFF\uFEFF"]) {
  it.live(
    `V2 Agent, Command and Skill discovery skip executable Markdown metadata with ${prefix.length} BOM markers`,
    () =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const active = yield* Location.Service
        const agents = yield* AgentV2.Service
        const commands = yield* CommandV2.Service
        const skills = yield* SkillV2.Service
        const directory = AbsolutePath.make(path.join(active.directory, ".stodex"))
        for (const kind of ["agents", "commands", "skills"] as const) {
          const file = path.join(directory, kind, kind === "skills" ? "computed/SKILL.md" : "computed.md")
          yield* fs.writeWithDirs(
            file,
            `${prefix}---javascript\n({ name: "computed-" + (6 * 7), description: ["evaluated", "${kind}"].join("-") })\n---\nExecutable metadata body.`,
          )
          yield* fs.writeWithDirs(
            path.join(directory, kind, kind === "skills" ? "valid/SKILL.md" : "valid.md"),
            `---\ndescription: Valid ${kind}: colon repair\n---\nValid ${kind} body.`,
          )
        }
        const config = Config.Service.of({
          entries: () => Effect.succeed([new Config.Directory({ type: "directory", path: directory })]),
        })
        yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
          Effect.provideService(Config.Service, config),
        )
        yield* ConfigCommandPlugin.Plugin.effect(host({ command: commands })).pipe(
          Effect.provideService(Config.Service, config),
        )
        yield* skills.transform((draft) =>
          draft.source({ type: "directory", path: AbsolutePath.make(path.join(directory, "skills")) }),
        )
        expect(yield* agents.get(AgentV2.ID.make("computed"))).toBeUndefined()
        expect(yield* agents.get(AgentV2.ID.make("computed-42"))).toBeUndefined()
        expect((yield* commands.list()).map((command) => command.name)).toEqual(["valid"])
        expect((yield* skills.list()).map((skill) => skill.name)).toEqual(["valid"])
        expect((yield* agents.get(AgentV2.ID.make("valid")))?.description).toBe("Valid agents: colon repair")
        expect((yield* commands.list())[0]?.description).toBe("Valid commands: colon repair")
        expect((yield* skills.list())[0]?.description).toBe("Valid skills: colon repair")
      }),
  )
}
