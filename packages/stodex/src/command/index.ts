import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import path from "path"
import { listNamedWorkflows } from "@stodex-ai/workflow-engine/named"
import { InstanceState } from "@/effect/instance-state"
import { EffectBridge } from "@/effect/bridge"
import type { InstanceContext } from "@/project/instance-context"
import { Effect, Layer, Context, Schema } from "effect"
import { Config } from "@/config/config"
import { onPersonalPluginEdit } from "@stodex-ai/core/plugin/marketplace"
import { Global } from "@stodex-ai/core/global"
import { MCP } from "../mcp"
import { Skill } from "../skill"
import { SkillSettings } from "@stodex-ai/core/skill/settings"
import PROMPT_INITIALIZE from "./template/initialize.txt"
import PROMPT_REVIEW from "./template/review.txt"
import { LegacyEvent } from "@stodex-ai/schema/legacy-event"
import { MemoryPaths } from "@/memory/paths"
import { StatusLine } from "@stodex-ai/core/status-line"
import { BatchPrompt } from "@stodex-ai/core/plugin/command/batch"

type State = {
  commands: Record<string, Info>
}

export const Event = {
  Executed: LegacyEvent.CommandExecuted,
}

export const Info = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  source: Schema.optional(Schema.Literals(["command", "mcp", "skill", "workflow"])),
  // Some command templates are lazy promises from MCP prompt resolution.
  template: Schema.Unknown,
  subtask: Schema.optional(Schema.Boolean),
  hints: Schema.Array(Schema.String),
}).annotate({ identifier: "Command" })

export type Info = Omit<Schema.Schema.Type<typeof Info>, "template"> & { template: Promise<string> | string }

export function hints(template: string) {
  const result: string[] = []
  const numbered = template.match(/\$\d+/g)
  if (numbered) {
    for (const match of [...new Set(numbered)].sort()) result.push(match)
  }
  if (template.includes("$ARGUMENTS")) result.push("$ARGUMENTS")
  return result
}

export const Default = {
  INIT: "init",
  REVIEW: "review",
  SUMMARY: "summary",
  DREAM: "dream",
  REMEMBER: "remember",
  LOCAL_MEMORY: "local-memory",
  LOCAL_MEMORY_ALIAS: "lm",
  STATUSLINE: "statusline",
} as const

export interface Interface {
  readonly get: (name: string) => Effect.Effect<Info | undefined>
  readonly list: () => Effect.Effect<Info[]>
  readonly refresh: (scope: "project" | "personal") => Effect.Effect<void>
  readonly workflowNameConflict: (name: string) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/Command") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const mcp = yield* MCP.Service
    const skill = yield* Skill.Service

    const init = Effect.fn("Command.state")(function* (ctx: InstanceContext) {
      const cfg = yield* config.get()
      const globalConfig = yield* config.getGlobal()
      const bridge = yield* EffectBridge.make()
      const commands: Record<string, Info> = Object.create(null)
      commands.batch = {
        name: "batch",
        description: BatchPrompt.description,
        source: "command",
        template: BatchPrompt.template,
        hints: ["<instruction>"],
      }

      commands[Default.INIT] = {
        name: Default.INIT,
        description: "Initialize a new CLAUDE.md file with codebase documentation",
        source: "command",
        template: PROMPT_INITIALIZE,
        hints: hints(PROMPT_INITIALIZE),
      }
      commands[Default.REVIEW] = {
        name: Default.REVIEW,
        description: "Review a pull request",
        source: "command",
        template: PROMPT_REVIEW,
        hints: hints(PROMPT_REVIEW),
      }
      commands[Default.STATUSLINE] = {
        name: Default.STATUSLINE,
        description: "Set up Stodex's status line UI",
        source: "command",
        template: "",
        hints: [],
      }
      commands[Default.SUMMARY] = {
        name: Default.SUMMARY,
        description: "Generate and display a session summary",
        source: "command",
        template: "",
        hints: [],
      }
      if (MemoryPaths.enabled(globalConfig)) {
        commands[Default.DREAM] = {
          name: Default.DREAM,
          description: "Manually trigger memory consolidation — review, organize, and prune your auto-memory files.",
          source: "command",
          template: "",
          hints: [],
        }
        commands[Default.REMEMBER] = {
          name: Default.REMEMBER,
          description: "Review auto-memory entries and propose promotions or cleanup",
          source: "command",
          template: "",
          hints: [],
        }
      }
      const localMemory = {
        description: "Manage local memory stores for notes and context",
        source: "command" as const,
        template: "",
        hints: ["[list | create STORE | store STORE KEY VALUE | fetch STORE KEY | entries STORE | archive STORE]"],
      }
      commands[Default.LOCAL_MEMORY] = { name: Default.LOCAL_MEMORY, ...localMemory }
      commands[Default.LOCAL_MEMORY_ALIAS] = { name: Default.LOCAL_MEMORY_ALIAS, ...localMemory }

      for (const [name, command] of Object.entries(cfg.command ?? {})) {
        commands[name] = {
          name,
          agent: command.agent,
          model: command.model,
          description: command.description,
          source: "command",
          get template() {
            return command.template
          },
          subtask: command.subtask,
          hints: hints(command.template),
        }
      }

      for (const [name, prompt] of Object.entries(yield* mcp.prompts())) {
        commands[name] = {
          name,
          source: "mcp",
          description: prompt.description,
          get template() {
            return bridge.promise(
              mcp
                .getPrompt(
                  prompt.client,
                  prompt.name,
                  prompt.arguments
                    ? Object.fromEntries(prompt.arguments.map((argument, i) => [argument.name, `$${i + 1}`]))
                    : {},
                )
                .pipe(
                  Effect.map(
                    (template) =>
                      template?.messages
                        .map((message) => (message.content.type === "text" ? message.content.text : ""))
                        .join("\n") || "",
                  ),
                ),
            )
          },
          hints: prompt.arguments?.map((_, i) => `$${i + 1}`) ?? [],
        }
      }

      for (const item of yield* skill.all()) {
        if (commands[item.name]) continue
        const dir = item.location === "<built-in>" ? undefined : path.dirname(item.location)
        commands[item.name] = {
          name: item.name,
          description: item.description,
          source: "skill",
          get template() {
            if (!dir) return item.content
            return [
              item.content,
              "",
              `Base directory for this skill: ${dir}`,
              "Relative paths in this skill (e.g., scripts/, references/) are relative to this base directory.",
            ].join("\n")
          },
          hints: [],
        }
      }

      const { workflowSaveDirectory } = yield* Effect.promise(() => import("@/dynamic-workflow/save"))
      // Project scope takes precedence across both workflow kinds, then User scope fills the remaining names.
      for (const scope of ["project", "personal"] as const) {
        const workflowNames = yield* Effect.promise(() =>
          listNamedWorkflows(workflowSaveDirectory(ctx.directory, scope, "dynamic")),
        )
        for (const name of workflowNames) {
          if (commands[name]) continue
          const template = [
            `Run the named Dynamic Workflow "${name}" now by calling the workflow tool with name="${name}".`,
            "If the arguments contain resumeFromRunId=<run-id>, pass that value as resumeFromRunId. Pass any remaining user input through args.",
            "$ARGUMENTS",
          ].join("\n\n")
          commands[name] = {
            name,
            description: `Run Dynamic Workflow: ${name}`,
            source: "workflow",
            template,
            hints: hints(template),
          }
        }

        const directory = workflowSaveDirectory(ctx.directory, scope, "static")
        const files = yield* Effect.promise(async () => {
          const { readdir } = await import("node:fs/promises")
          return readdir(directory).catch(() => [] as string[])
        })
        for (const file of files.filter((name) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}\.json$/.test(name))) {
          const name = path.parse(file).name
          if (commands[name]) continue
          const template = [
            `Start a Static Workflow using the saved task graph at ${JSON.stringify(path.join(directory, file))}.`,
            `Use ${JSON.stringify(name)} as the English Workflow name (coordinator_execution.label), and supply a separate one-sentence description in the conversation's language.`,
            "Read the saved specification, create a fresh coordinator execution, and have its architect copy the specification into the new execution's plan directory and publish that copy through the existing coordinator tools. Preserve role isolation, verification gates and permissions. Resume the execution through coordinator_control; this is not a Dynamic JavaScript workflow.",
            "$ARGUMENTS",
          ].join("\n\n")
          commands[name] = {
            name,
            description: `Run Static Workflow: ${name}`,
            source: "workflow",
            template,
            hints: hints(template),
          }
        }
      }

      return {
        commands,
      }
    })

    const state = yield* InstanceState.make<State>((ctx) => init(ctx))

    const get = Effect.fn("Command.get")(function* (name: string) {
      const s = yield* InstanceState.get(state)
      const command = s.commands[name]
      if (command?.source !== "skill") return command
      const info = yield* skill.get(name)
      return info && SkillSettings.userInvocable(info) ? command : undefined
    })

    const list = Effect.fn("Command.list")(function* () {
      const s = yield* InstanceState.get(state)
      const enabled = new Set((yield* skill.all()).filter(SkillSettings.userInvocable).map((item) => item.name))
      return Object.values(s.commands).filter((command) => command.source !== "skill" || enabled.has(command.name))
    })

    const refresh = (scope: "project" | "personal") =>
      scope === "personal" ? InstanceState.invalidateAll(state) : InstanceState.invalidate(state)
    const workflowNameConflict = Effect.fn("Command.workflowNameConflict")(function* (name: string) {
      const command = (yield* InstanceState.get(state)).commands[name]
      if (command && command.source !== "workflow")
        return `Command /${name} already exists. Choose another workflow name.`
    })
    yield* onPersonalPluginEdit(Global.make().data, () => refresh("personal"))
    return Service.of({ get, list, refresh, workflowNameConflict })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [Config.node, MCP.node, Skill.node] })

export * as Command from "."
