import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { PermissionV1 } from "@stodex-ai/core/v1/permission"
import { Config } from "@/config/config"
import { onPersonalPluginEdit } from "@stodex-ai/core/plugin/marketplace"
import { serviceUse } from "@stodex-ai/core/effect/service-use"
import { Provider } from "@/provider/provider"

import type { ModelMessage } from "ai"
import { Truncate } from "@/tool/truncate"
import { Auth } from "../auth"
import { ProviderTransform } from "@/provider/transform"

import PROMPT_GENERATE from "./generate.txt"
import PROMPT_COMPACTION from "./prompt/compaction.txt"
import PROMPT_EXPLORE from "./prompt/explore.txt"
import PROMPT_GENERAL from "./prompt/general.txt"
import PROMPT_PLAN from "./prompt/plan.txt"
import PROMPT_SUMMARY from "./prompt/summary.txt"
import PROMPT_TITLE from "./prompt/title.txt"
import PROMPT_INTAKE from "./prompt/intake.txt"
import PROMPT_SCHEDULER from "./prompt/scheduler.txt"
import PROMPT_ARCHITECT from "./prompt/architect.txt"
import PROMPT_WORKER from "./prompt/worker.txt"
import PROMPT_REVIEWER from "./prompt/reviewer.txt"
import PROMPT_COORDINATOR from "./prompt/coordinator.txt"
import { Permission } from "@/permission"
import { mergeDeep } from "remeda/operations/mergeDeep"
import { pipe } from "remeda/operations/pipe"
import { sortBy } from "remeda/operations/sortBy"
import { values } from "remeda/operations/values"
import { Global } from "@stodex-ai/core/global"
import path from "path"
import { Plugin } from "@/plugin"
import { Skill } from "../skill"
import { Effect, Context, Layer, Schema } from "effect"
import { InstanceState } from "@/effect/instance-state"
import * as Option from "effect/Option"
import { AbsolutePath, type DeepMutable } from "@stodex-ai/core/schema"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { ModelV2 } from "@stodex-ai/core/model"
import { LocationServiceMap, locationServiceMapLayer } from "@stodex-ai/core/location-service-layer"
import { Reference } from "@stodex-ai/core/reference"
import { Location } from "@stodex-ai/core/location"
import { PluginV2 } from "@stodex-ai/core/plugin"
import { AgentMemorySnapshot } from "@/memory/agent-snapshot"
import { MemoryPaths } from "@/memory/paths"
import { StatusLine } from "@stodex-ai/core/status-line"

export const DEFAULT_AGENT = "general"

/**
 * worker / reviewer 用不到的编排类工具。被 deny 的工具不会进入模型请求，
 * 因此每砍一个就省下它在**每次派发**里的描述与参数 schema（task 还附带全部 agent 类型清单）。
 * 只砍编排能力，不动它们真正干活的读写/编辑/bash/搜索/联网。
 */
const WORKER_SIDE_DENIES = {
  task: "deny",
  todowrite: "deny",
  coordinator_execution: "deny",
  coordinator_graph: "deny",
  coordinator_status: "deny",
  coordinator_tick: "deny",
  coordinator_control: "deny",
  coordinator_operations: "deny",
  coordinator_listen: "deny",
  coordinator_review_verdict: "deny",
  coordinator_planning: "deny",
} as const

const REVIEWER_SIDE_PERMISSIONS = {
  ...WORKER_SIDE_DENIES,
  coordinator_review_verdict: "allow",
} as const

export const Info = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  mode: Schema.Literals(["subagent", "primary", "all"]),
  native: Schema.optional(Schema.Boolean),
  hidden: Schema.optional(Schema.Boolean),
  topP: Schema.optional(Schema.Finite),
  temperature: Schema.optional(Schema.Finite),
  color: Schema.optional(Schema.String),
  permission: PermissionV1.Ruleset,
  model: Schema.optional(
    Schema.Struct({
      modelID: ModelV2.ID,
      providerID: ProviderV2.ID,
    }),
  ),
  variant: Schema.optional(Schema.String),
  prompt: Schema.optional(Schema.String),
  options: Schema.Record(Schema.String, Schema.Unknown),
  steps: Schema.optional(Schema.Finite),
  memory: Schema.optional(Schema.Literals(["user", "project", "local"])),
  pendingSnapshotUpdate: Schema.optional(
    Schema.Struct({
      snapshotTimestamp: Schema.String,
    }),
  ),
}).annotate({ identifier: "Agent" })
export type Info = DeepMutable<Schema.Schema.Type<typeof Info>>

const GeneratedAgent = Schema.Struct({
  identifier: Schema.String,
  whenToUse: Schema.String,
  systemPrompt: Schema.String,
})

export interface Interface {
  readonly get: (agent: string) => Effect.Effect<Info>
  readonly list: () => Effect.Effect<Info[]>
  readonly defaultInfo: () => Effect.Effect<Info>
  readonly defaultAgent: () => Effect.Effect<string>
  readonly reload: (scope?: "global") => Effect.Effect<void>
  readonly generate: (input: {
    description: string
    model?: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
  }) => Effect.Effect<
    {
      identifier: string
      whenToUse: string
      systemPrompt: string
    },
    Provider.DefaultModelError
  >
}

type State = Omit<Interface, "generate" | "reload">

export class Service extends Context.Service<Service, Interface>()("@stodex/Agent") {}

export const use = serviceUse(Service)

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const auth = yield* Auth.Service
    const plugin = yield* Plugin.Service
    const skill = yield* Skill.Service
    const provider = yield* Provider.Service
    const locations = yield* LocationServiceMap.Service

    const state = yield* InstanceState.make<State>(
      Effect.fn("Agent.state")(function* (ctx) {
        const cfg = yield* config.get()
        const skillDirs = yield* skill.dirs()
        const referenceDirs = Object.keys(cfg.references ?? cfg.reference ?? {}).length
          ? yield* Effect.gen(function* () {
              yield* (yield* PluginV2.Service).wait(PluginV2.ID.make("core/config-reference"))
              return (yield* (yield* Reference.Service).list()).map((reference) => reference.path)
            }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(ctx.directory) })).pipe(Layer.orDie)))
          : []
        const whitelistedDirs = [
          Truncate.GLOB,
          path.join(Global.Path.tmp, "*"),
          ...skillDirs.map((dir) => path.join(dir, "*")),
          ...referenceDirs.map((dir) => path.join(dir, "*")),
        ]
        const readonlyExternalDirectory = {
          "*": "ask",
          ...Object.fromEntries(whitelistedDirs.map((dir) => [dir, "allow"])),
        } satisfies Record<string, "allow" | "ask" | "deny">

        const defaults = Permission.fromConfig({
          "*": "allow",
          doom_loop: "ask",
          external_directory: {
            "*": "ask",
            ...Object.fromEntries(whitelistedDirs.map((dir) => [dir, "allow"])),
          },
          question: "deny",
          plan_enter: "deny",
          plan_exit: "deny",
          // mirrors github.com/github/gitignore Node.gitignore pattern for .env files
          read: {
            "*": "allow",
            "*.env": "ask",
            "*.env.*": "ask",
            "*.env.example": "allow",
          },
        })

        const user = Permission.merge(permissionModeRules(cfg.permission_mode), Permission.fromConfig(cfg.permission ?? {}))

        const agents: Record<string, Info> = Object.assign(Object.create(null), {
          plan: {
            name: "plan",
            description:
              "Software architect agent for designing implementation plans. Use this when you need a step-by-step strategy, critical files, and architectural trade-offs.",
            options: {},
            permission: Permission.merge(
              defaults,
              Permission.fromConfig({
                question: "allow",
                plan_exit: "allow",
                task: {
                  general: "deny",
                },
                external_directory: {
                  [path.join(Global.make().plans, "*")]: "allow",
                },
                edit: {
                  "*": "deny",
                  [path.relative(ctx.worktree, path.join(Global.make().plans, "*.md"))]: "allow",
                },
              }),
              user,
            ),
            prompt: PROMPT_PLAN,
            mode: "all",
            native: true,
          },
          general: {
            name: "general",
            description:
              "General-purpose agent for researching complex questions, searching for code, and executing multi-step tasks.",
            permission: Permission.merge(
              defaults,
              Permission.fromConfig({
                question: "allow",
                plan_enter: "allow",
                task: {
                  worker: "deny",
                  reviewer: "deny",
                },
              }),
              user,
            ),
            prompt: PROMPT_GENERAL,
            options: {},
            mode: "all",
            native: true,
          },
          explore: {
            name: "explore",
            permission: Permission.merge(
              defaults,
              Permission.fromConfig({
                "*": "deny",
                grep: "allow",
                glob: "allow",
                list: "allow",
                bash: "allow",
                webfetch: "allow",
                websearch: "allow",
                read: "allow",
                external_directory: readonlyExternalDirectory,
              }),
              user,
            ),
            description: `Fast agent specialized for exploring codebases. Use this when you need to quickly find files by patterns (eg. "src/components/**/*.tsx"), search code for keywords (eg. "API endpoints"), or answer questions about the codebase (eg. "how do API endpoints work?"). When calling this agent, specify the desired thoroughness level: "quick" for basic searches, "medium" for moderate exploration, or "very thorough" for comprehensive analysis across multiple locations and naming conventions.`,
            prompt: PROMPT_EXPLORE,
            options: {},
            mode: "subagent",
            native: true,
          },
          "statusline-setup": {
            name: "statusline-setup",
            description: "Use this agent to configure the user's Stodex status line setting.",
            permission: Permission.merge(
              defaults,
              user,
              Permission.fromConfig({
                "*": "deny",
                external_directory: {
                  [path.join(Global.Path.home, "*")]: "allow",
                },
                read: "allow",
                edit: {
                  [path.join(Global.make().config, "*")]: "allow",
                },
              }),
            ),
            prompt: StatusLine.setupAgentPrompt(Global.make().config),
            options: {},
            mode: "subagent",
            native: true,
            color: "orange",
          },
          compaction: {
            name: "compaction",
            mode: "primary",
            native: true,
            hidden: true,
            prompt: PROMPT_COMPACTION,
            permission: Permission.merge(
              defaults,
              Permission.fromConfig({
                "*": "deny",
              }),
              user,
            ),
            options: {},
          },
          title: {
            name: "title",
            mode: "primary",
            options: {},
            native: true,
            hidden: true,
            temperature: 0.5,
            permission: Permission.merge(
              defaults,
              Permission.fromConfig({
                "*": "deny",
              }),
              user,
            ),
            prompt: PROMPT_TITLE,
          },
          summary: {
            name: "summary",
            mode: "primary",
            options: {},
            native: true,
            hidden: true,
            permission: Permission.merge(
              defaults,
              Permission.fromConfig({
                "*": "deny",
              }),
              user,
            ),
            prompt: PROMPT_SUMMARY,
          },
          // ── Stodex 交付角色 ──
          coordinator: {
            name: "coordinator",
            description: "Static Workflow 后台规划控制器：串联 intake、architect 与确认事件，不生产交付物。",
            permission: Permission.merge(
              defaults,
              Permission.fromConfig({
                "*": "deny",
                task: {
                  intake: "allow",
                  architect: "allow",
                },
                coordinator_status: "allow",
                coordinator_control: "allow",
                question: "allow",
                coordinator_planning: "allow",
              }),
              user,
            ),
            prompt: PROMPT_COORDINATOR,
            options: {},
            mode: "subagent",
            native: true,
            hidden: true,
          },
          intake: {
            name: "intake",
            description:
              "Stodex 需求澄清角色：把模糊需求澄清成结构化任务契约（目标/范围/标准/交付物）。只读+提问。",
            permission: Permission.merge(
              defaults,
              Permission.fromConfig({
                "*": "deny",
                external_directory: readonlyExternalDirectory,
                read: "allow",
                glob: "allow",
                grep: "allow",
                list: "allow",
                webfetch: "allow",
                websearch: "allow",
                edit: {
                  "*": "deny",
                  // 前缀容忍：非 git 目录会把 worktree 上溯到父目录，相对路径带上项目名前缀，
                  // 只写死根锚定模式会让 plan 写入全被 deny → intake/architect 颤振（真实事故：demo 目录未 git init）
                  ".stodex/executions/*/plan/*": "allow",
                  ".stodex/executions/*/plan/**": "allow",
                  "**/.stodex/executions/*/plan/*": "allow",
                  "**/.stodex/executions/*/plan/**": "allow",
                },
              }),
              user,
            ),
            prompt: PROMPT_INTAKE,
            options: {},
            mode: "subagent",
            native: true,
          },
          scheduler: {
            name: "scheduler",
            description: "Stodex 可选策略顾问：只读分析状态和调度策略，不启动、取消、重试或推进任务。",
            permission: Permission.merge(
              defaults,
              Permission.fromConfig({
                "*": "deny",
                external_directory: readonlyExternalDirectory,
                read: "allow",
                glob: "allow",
                grep: "allow",
                list: "allow",
                coordinator_status: "allow",
              }),
              user,
            ),
            prompt: PROMPT_SCHEDULER,
            options: {},
            mode: "subagent",
            native: true,
            hidden: true,
          },
          architect: {
            name: "architect",
            description:
              "Stodex 规划架构师：设计交付蓝图与任务拆解，生成 task-graph.json。只读+仅写 plan 目录。",
            permission: Permission.merge(
              defaults,
              Permission.fromConfig({
                "*": "deny",
                external_directory: readonlyExternalDirectory,
                read: "allow",
                glob: "allow",
                grep: "allow",
                list: "allow",
                coordinator_graph: "allow",
                edit: {
                  "*": "deny",
                  // 前缀容忍：非 git 目录会把 worktree 上溯到父目录，相对路径带上项目名前缀，
                  // 只写死根锚定模式会让 plan 写入全被 deny → intake/architect 颤振（真实事故：demo 目录未 git init）
                  ".stodex/executions/*/plan/*": "allow",
                  ".stodex/executions/*/plan/**": "allow",
                  "**/.stodex/executions/*/plan/*": "allow",
                  "**/.stodex/executions/*/plan/**": "allow",
                },
              }),
              user,
            ),
            prompt: PROMPT_ARCHITECT,
            options: {},
            mode: "subagent",
            native: true,
          },
          worker: {
            name: "worker",
            description:
              "Stodex 生产角色：在独立上下文中生产单项交付物（脚本/文档/项目组件），附独立验证证据。",
            permission: Permission.merge(
              defaults,
              // 干活工具（读写/编辑/bash/搜索/联网）全开：executable_check 需真跑验证。
              // 但砍掉它永远用不到的编排类工具——被 deny 的工具不会进请求，省下每次派发的 schema token。
              Permission.fromConfig(WORKER_SIDE_DENIES),
              user,
            ),
            prompt: PROMPT_WORKER,
            options: {},
            mode: "subagent",
            native: true,
          },
          reviewer: {
            name: "reviewer",
            description:
              "Stodex 审查角色：对交付物做规格对照 + 独立复核验证（可真跑产物），给 PASS/FAIL。",
            permission: Permission.merge(
              defaults,
              // 与 worker 对称的宽权限：可 read/write/bash/联网，能 import/pytest 真跑产物验证，不再只读。
              // 项目外文件仍走 defaults 的 external_directory: ask（经 Main 审批）。审查独立性由产物哈希审计
              // 兜底——改了已交付文件其哈希对不上 → 审查作废，无需靠权限限制。
              // 同样砍掉用不到的编排类工具，减少每次派发的 schema token。
              Permission.fromConfig(REVIEWER_SIDE_PERMISSIONS),
              user,
            ),
            prompt: PROMPT_REVIEWER,
            options: {},
            mode: "subagent",
            native: true,
          },
        })

        for (const [key, value] of Object.entries(cfg.agent ?? {})) {
          if (key === "main" || key === "build") continue
          if (value.disable) {
            delete agents[key]
            continue
          }
          let item = agents[key]
          if (!item)
            item = agents[key] = {
              name: key,
              mode: "all",
              permission: Permission.merge(defaults, user),
              options: {},
              native: false,
            }
          if (value.model && value.model !== "inherit") item.model = Provider.parseModel(value.model)
          item.variant = value.variant ?? item.variant
          item.prompt = value.prompt ?? item.prompt
          item.description = value.description ?? item.description
          item.temperature = value.temperature ?? item.temperature
          item.topP = value.top_p ?? item.topP
          item.mode = value.mode ?? item.mode
          item.color = value.color ?? item.color
          item.hidden = value.hidden ?? item.hidden
          item.name = value.name ?? item.name
          item.steps = value.steps ?? item.steps
          item.memory = value.memory ?? item.memory
          item.options = mergeDeep(item.options, value.options ?? {})
          item.permission = Permission.merge(item.permission, Permission.fromConfig(value.permission ?? {}))
        }

        if (MemoryPaths.enabled(cfg)) {
          yield* Effect.forEach(
            Object.values(agents),
            Effect.fnUntraced(function* (agent) {
              if (agent.native === true || agent.memory !== "user") return
              const snapshot = yield* Effect.promise(() =>
                AgentMemorySnapshot.check({ instance: ctx, agent: agent.name, scope: agent.memory! }),
              )
              if (snapshot.action === "initialize") {
                yield* Effect.promise(() =>
                  AgentMemorySnapshot.initialize({
                    instance: ctx,
                    agent: agent.name,
                    scope: agent.memory!,
                    snapshotTimestamp: snapshot.snapshotTimestamp,
                  }),
                )
                return
              }
              if (snapshot.action === "prompt-update") {
                agent.pendingSnapshotUpdate = { snapshotTimestamp: snapshot.snapshotTimestamp }
              }
            }),
            { concurrency: "unbounded" },
          )
        }

        // Ensure Truncate.GLOB is allowed unless explicitly configured
        for (const name in agents) {
          const agent = agents[name]
          const explicit = agent.permission.some((r) => {
            if (r.permission !== "external_directory") return false
            if (r.action !== "deny") return false
            return r.pattern === Truncate.GLOB
          })
          if (explicit) continue

          agents[name].permission = Permission.merge(
            agents[name].permission,
            Permission.fromConfig({ external_directory: { [Truncate.GLOB]: "allow" } }),
          )
        }

        const get = Effect.fnUntraced(function* (agent: string) {
          // Existing transcripts can still contain the removed primary names.
          return agents[agent === "main" || agent === "build" ? DEFAULT_AGENT : agent]
        })

        const list = Effect.fnUntraced(function* () {
          const cfg = yield* config.get()
          const configuredDefault = cfg.default_agent === "main" || cfg.default_agent === "build"
            ? DEFAULT_AGENT
            : cfg.default_agent
          return pipe(
            agents,
            values(),
            sortBy(
              [(x) => (configuredDefault ? x.name === configuredDefault : x.name === DEFAULT_AGENT), "desc"],
              [(x) => x.name, "asc"],
            ),
          )
        })

        const defaultInfo = Effect.fnUntraced(function* () {
          const c = yield* config.get()
          const configuredDefault = c.default_agent === "main" || c.default_agent === "build"
            ? DEFAULT_AGENT
            : c.default_agent
          if (configuredDefault) {
            const agent = agents[configuredDefault]
            if (!agent) throw new Error(`default agent "${configuredDefault}" not found`)
            if (agent.mode === "subagent") throw new Error(`default agent "${configuredDefault}" is a subagent`)
            if (agent.hidden === true) throw new Error(`default agent "${configuredDefault}" is hidden`)
            return agent
          }
          const preferred = agents[DEFAULT_AGENT]
          if (preferred && preferred.mode !== "subagent" && preferred.hidden !== true) return preferred
          const visible = Object.values(agents).find((a) => a.mode !== "subagent" && a.hidden !== true)
          if (!visible) throw new Error("no primary visible agent found")
          return visible
        })

        const defaultAgent = Effect.fnUntraced(function* () {
          return (yield* defaultInfo()).name
        })

        return {
          get,
          list,
          defaultInfo,
          defaultAgent,
        } satisfies State
      }),
    )

    yield* onPersonalPluginEdit(Global.make().data, () => InstanceState.invalidateAll(state))
    return Service.of({
      get: Effect.fn("Agent.get")(function* (agent: string) {
        return yield* InstanceState.useEffect(state, (s) => s.get(agent))
      }),
      list: Effect.fn("Agent.list")(function* () {
        return yield* InstanceState.useEffect(state, (s) => s.list())
      }),
      defaultInfo: Effect.fn("Agent.defaultInfo")(function* () {
        return yield* InstanceState.useEffect(state, (s) => s.defaultInfo())
      }),
      defaultAgent: Effect.fn("Agent.defaultAgent")(function* () {
        return yield* InstanceState.useEffect(state, (s) => s.defaultAgent())
      }),
      reload: Effect.fn("Agent.reload")(function* (scope?: "global") {
        yield* scope === "global" ? InstanceState.invalidateAll(state) : InstanceState.invalidate(state)
      }),
      generate: Effect.fn("Agent.generate")(function* (input: {
        description: string
        model?: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
      }) {
        const { generateObject, streamObject } = yield* Effect.promise(() => import("ai"))
        const cfg = yield* config.get()
        const model = input.model ?? (yield* provider.defaultModel())
        const resolved = yield* provider.getModel(model.providerID, model.modelID)
        const language = yield* provider.getLanguage(resolved)
        const tracer = cfg.experimental?.openTelemetry
          ? yield* Effect.gen(function* () {
              const { OtelTracer } = yield* Effect.promise(() => import("@effect/opentelemetry/Tracer"))
              return Option.getOrUndefined(yield* Effect.serviceOption(OtelTracer))
            })
          : undefined

        const system = [PROMPT_GENERATE]
        yield* plugin.trigger("experimental.chat.system.transform", { model: resolved }, { system })
        const existing = yield* InstanceState.useEffect(state, (s) => s.list())

        // TODO: clean this up so provider specific logic doesnt bleed over
        const authInfo = yield* auth.get(model.providerID).pipe(Effect.orDie)
        const isOpenaiOauth = model.providerID === "openai" && authInfo?.type === "oauth"

        const params = {
          experimental_telemetry: {
            isEnabled: cfg.experimental?.openTelemetry,
            tracer,
            metadata: {
              userId: cfg.username ?? "unknown",
            },
          },
          temperature: 0.3,
          messages: [
            ...(isOpenaiOauth
              ? []
              : system.map(
                  (item): ModelMessage => ({
                    role: "system",
                    content: item,
                  }),
                )),
            {
              role: "user",
              content: `Create an agent configuration based on this request: "${input.description}".\n\nIMPORTANT: The following identifiers already exist and must NOT be used: ${existing.map((i) => i.name).join(", ")}\n  Return ONLY the JSON object, no other text, do not wrap in backticks`,
            },
          ],
          model: language,
          schema: Object.assign(
            Schema.toStandardSchemaV1(GeneratedAgent),
            Schema.toStandardJSONSchemaV1(GeneratedAgent),
          ),
        } satisfies Parameters<typeof generateObject>[0]

        if (isOpenaiOauth) {
          return yield* Effect.promise(async () => {
            const result = streamObject({
              ...params,
              providerOptions: ProviderTransform.providerOptions(resolved, {
                instructions: system.join("\n"),
                store: false,
              }),
              onError: () => {},
            })
            for await (const part of result.fullStream) {
              if (part.type === "error") throw part.error
            }
            return result.object
          })
        }

        return yield* Effect.promise(() => generateObject(params).then((r) => r.object))
      }),
    })
  }),
)

const locationServiceMapNode = LayerNode.make({
  service: LocationServiceMap.Service,
  layer: locationServiceMapLayer,
  deps: [],
})

function permissionModeRules(mode: Config.PermissionMode | undefined): PermissionV1.Ruleset {
  if (!mode || mode === "default") return []
  if (mode === "acceptEdits") return [{ permission: "edit", action: "allow", pattern: "*" }]
  if (mode === "plan") {
    return [
      { permission: "edit", action: "deny", pattern: "*" },
      { permission: "bash", action: "deny", pattern: "*" },
    ]
  }
  if (mode === "dontAsk") return [{ permission: "*", action: "deny", pattern: "*" }]
  return [{ permission: "*", action: "allow", pattern: "*" }]
}

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [Config.node, Auth.node, Plugin.node, Skill.node, Provider.node, locationServiceMapNode],
})

export * as Agent from "./agent"
