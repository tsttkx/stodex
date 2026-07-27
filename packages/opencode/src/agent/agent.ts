import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Config } from "@/config/config"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { Provider } from "@/provider/provider"

import { generateObject, streamObject, type ModelMessage } from "ai"
import { Truncate } from "@/tool/truncate"
import { Auth } from "../auth"
import { ProviderTransform } from "@/provider/transform"

import PROMPT_GENERATE from "./generate.txt"
import PROMPT_COMPACTION from "./prompt/compaction.txt"
import PROMPT_EXPLORE from "./prompt/explore.txt"
import PROMPT_SUMMARY from "./prompt/summary.txt"
import PROMPT_TITLE from "./prompt/title.txt"
import PROMPT_INTAKE from "./prompt/intake.txt"
import PROMPT_SCHEDULER from "./prompt/scheduler.txt"
import PROMPT_ARCHITECT from "./prompt/architect.txt"
import PROMPT_WORKER from "./prompt/worker.txt"
import PROMPT_REVIEWER from "./prompt/reviewer.txt"
import PROMPT_MAIN from "./prompt/main.txt"
import { Permission } from "@/permission"
import { mergeDeep, pipe, sortBy, values } from "remeda"
import { Global } from "@opencode-ai/core/global"
import path from "path"
import { Plugin } from "@/plugin"
import { Skill } from "../skill"
import { Effect, Context, Layer, Schema } from "effect"
import { InstanceState } from "@/effect/instance-state"
import * as Option from "effect/Option"
import * as OtelTracer from "@effect/opentelemetry/Tracer"
import { AbsolutePath, type DeepMutable } from "@opencode-ai/core/schema"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"
import { Reference } from "@opencode-ai/core/reference"
import { Location } from "@opencode-ai/core/location"
import { PluginV2 } from "@opencode-ai/core/plugin"

/** Stodex 默认入口 agent：全工具智能体，小任务直接做、大任务展开多代理流水线。可被 config.default_agent 覆盖。 */
export const DEFAULT_AGENT = "main"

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
  coordinator_context_fetch: "deny",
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

type State = Omit<Interface, "generate">

export class Service extends Context.Service<Service, Interface>()("@opencode/Agent") {}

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
            }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(ctx.directory) }))))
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

        const user = Permission.fromConfig(cfg.permission ?? {})

        const agents: Record<string, Info> = {
          build: {
            name: "build",
            description:
              "直接执行角色：亲手 read/write/edit/bash 完成小修、微调、单文件改动。不启动 Stodex 多代理流水线（那是 Main 的职责）。",
            options: {},
            permission: Permission.merge(
              defaults,
              Permission.fromConfig({
                question: "allow",
                plan_enter: "allow",
                // Build 与 Main 工具集不重叠：Build 直接干活、不碰编排流水线；编排走 Main。
                // 拿掉这些后切到 Build 就"演不了 Main"，只能直接改文件。
                coordinator_execution: "deny",
                coordinator_graph: "deny",
                coordinator_status: "deny",
                coordinator_tick: "deny",
                coordinator_control: "deny",
                coordinator_operations: "deny",
                coordinator_listen: "deny",
                task: {
                  intake: "deny",
                  architect: "deny",
                  worker: "deny",
                  reviewer: "deny",
                  scheduler: "deny",
                },
              }),
              user,
            ),
            mode: "primary",
            native: true,
          },
          plan: {
            name: "plan",
            description: "Plan mode. Disallows all edit tools.",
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
                  [path.join(Global.Path.data, "plans", "*")]: "allow",
                },
                edit: {
                  "*": "deny",
                  [path.join(".opencode", "plans", "*.md")]: "allow",
                  [path.relative(ctx.worktree, path.join(Global.Path.data, path.join("plans", "*.md")))]: "allow",
                },
              }),
              user,
            ),
            mode: "primary",
            native: true,
          },
          general: {
            name: "general",
            description: `General-purpose agent for researching complex questions and executing multi-step tasks. Use this agent to execute multiple units of work in parallel.`,
            permission: Permission.merge(
              defaults,
              Permission.fromConfig({
                todowrite: "deny",
              }),
              user,
            ),
            options: {},
            mode: "subagent",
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
          main: {
            name: "main",
            description:
              "Stodex 主代理：唯一交互入口，拥有完整工具。小任务亲手做（read/write/edit/bash），大任务或用户指定时启动多代理流水线（intake/architect + 协调器驱动 worker/reviewer）。",
            permission: Permission.merge(
              defaults,
              Permission.fromConfig({
                // Main 全工具（继承 defaults 的 *: allow）：既能直接改文件跑命令，也能启动编排流水线。
                question: "allow",
                plan_enter: "allow",
                // worker/reviewer 只由协调器派发，Main 不手动 task 它们（避免绕开证据链/沙箱）。
                task: {
                  worker: "deny",
                  reviewer: "deny",
                },
              }),
              user,
            ),
            prompt: PROMPT_MAIN,
            options: {},
            mode: "primary",
            native: true,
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
        }

        for (const [key, value] of Object.entries(cfg.agent ?? {})) {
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
          if (value.model) item.model = Provider.parseModel(value.model)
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
          item.options = mergeDeep(item.options, value.options ?? {})
          item.permission = Permission.merge(item.permission, Permission.fromConfig(value.permission ?? {}))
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
          return agents[agent]
        })

        const list = Effect.fnUntraced(function* () {
          const cfg = yield* config.get()
          return pipe(
            agents,
            values(),
            sortBy(
              // Stodex 默认入口是 main（全工具智能体：小任务直接做，大任务展开流水线）
              [(x) => (cfg.default_agent ? x.name === cfg.default_agent : x.name === DEFAULT_AGENT), "desc"],
              [(x) => x.name, "asc"],
            ),
          )
        })

        const defaultInfo = Effect.fnUntraced(function* () {
          const c = yield* config.get()
          if (c.default_agent) {
            const agent = agents[c.default_agent]
            if (!agent) throw new Error(`default agent "${c.default_agent}" not found`)
            if (agent.mode === "subagent") throw new Error(`default agent "${c.default_agent}" is a subagent`)
            if (agent.hidden === true) throw new Error(`default agent "${c.default_agent}" is hidden`)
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
      generate: Effect.fn("Agent.generate")(function* (input: {
        description: string
        model?: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
      }) {
        const cfg = yield* config.get()
        const model = input.model ?? (yield* provider.defaultModel())
        const resolved = yield* provider.getModel(model.providerID, model.modelID)
        const language = yield* provider.getLanguage(resolved)
        const tracer = cfg.experimental?.openTelemetry
          ? Option.getOrUndefined(yield* Effect.serviceOption(OtelTracer.OtelTracer))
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

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [Config.node, Auth.node, Plugin.node, Skill.node, Provider.node, locationServiceMapNode],
})

export * as Agent from "./agent"
