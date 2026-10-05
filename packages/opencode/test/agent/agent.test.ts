import { afterEach, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Effect, Exit, Layer } from "effect"
import path from "path"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { Agent } from "../../src/agent/agent"
import { Auth } from "../../src/auth"
import { Config } from "../../src/config/config"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { InstanceState } from "../../src/effect/instance-state"
import { Global } from "@opencode-ai/core/global"
import { Permission } from "../../src/permission"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Plugin } from "../../src/plugin"
import { Provider } from "../../src/provider/provider"
import { Skill } from "../../src/skill"
import { Truncate } from "../../src/tool/truncate"

const agentLayer = (flags: Partial<RuntimeFlags.Info> = {}) =>
  LayerNode.compile(
    LayerNode.group([Agent.node, Plugin.node, Provider.node, Auth.node, Config.node, Skill.node, RuntimeFlags.node]),
    [[RuntimeFlags.node, RuntimeFlags.layer(flags)]],
  )

const it = testEffect(agentLayer())

// Helper to evaluate permission for a tool with wildcard pattern
function evalPerm(agent: Agent.Info | undefined, permission: string): PermissionV1.Action | undefined {
  if (!agent) return undefined
  return Permission.evaluate(permission, "*", agent.permission).action
}

function load<A>(fn: (svc: Agent.Interface) => Effect.Effect<A>) {
  return Agent.Service.use(fn)
}

const expectDefaultAgentError = Effect.fn("AgentTest.expectDefaultAgentError")(function* (message: string) {
  const exit = yield* load((svc) => svc.defaultAgent()).pipe(Effect.exit)
  expect(Exit.isFailure(exit)).toBe(true)
  if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain(message)
})

afterEach(async () => {
  await disposeAllInstances()
})

it.instance("does not resolve inherited object properties as agents", () =>
  Effect.gen(function* () {
    for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty"])
      expect(yield* load((svc) => svc.get(name))).toBeUndefined()
  }),
)

it.instance(
  "loads a custom agent whose name shadows an inherited object property",
  () =>
    Effect.gen(function* () {
      const custom = yield* load((svc) => svc.get("toString"))
      expect(custom).toMatchObject({ name: "toString", description: "Project helper", native: false })
      expect((yield* load((svc) => svc.list())).map((agent) => agent.name)).toContain("toString")
    }),
  { config: { agent: { toString: { description: "Project helper" } } } },
)

it.instance("returns default native agents when no config", () =>
  Effect.gen(function* () {
    const agents = yield* load((svc) => svc.list())
    const names = agents.map((a) => a.name)
    expect(names).not.toContain("main")
    expect(names).not.toContain("build")
    expect(names).toContain("plan")
    expect(names).toContain("general")
    expect(names).toContain("explore")
    expect(names).toContain("statusline-setup")
    expect(names).toContain("compaction")
    expect(names).toContain("title")
    expect(names).toContain("summary")
  }),
)

it.instance("statusline setup agent keeps Claude's Read/Edit-only boundary", () =>
  Effect.gen(function* () {
    const statusLine = yield* load((svc) => svc.get("statusline-setup"))
    expect(statusLine?.mode).toBe("subagent")
    expect(statusLine?.prompt).toContain("Extract the PS1 value using this regex pattern")
    expect(evalPerm(statusLine, "read")).toBe("allow")
    expect(Permission.evaluate("edit", path.join(Global.Path.config, "stodex.json"), statusLine!.permission).action).toBe("allow")
    expect(evalPerm(statusLine, "write")).toBe("deny")
    expect(evalPerm(statusLine, "bash")).toBe("deny")
  }),
  10_000,
)

it.instance("general-purpose agent is the default full-tool agent", () =>
  Effect.gen(function* () {
    const general = yield* load((svc) => svc.get("general"))
    expect(general).toBeDefined()
    expect(general?.mode).toBe("all")
    expect(general?.native).toBe(true)
    expect(evalPerm(general, "edit")).toBe("allow")
    expect(evalPerm(general, "bash")).toBe("allow")
    expect(general?.prompt).toContain("Preserve CCB's orchestration selection exactly")
    expect(general?.prompt).toContain("Launch multiple `task` agents concurrently in one assistant message")
    expect(general?.prompt).toContain("Dynamic Workflow is not an automatic difficulty tier")
    expect(general?.prompt).toContain("Difficulty alone never selects Static Workflow")
    expect(general?.prompt).toContain('A generic request to "use a workflow" selects Dynamic Workflow')
    expect(general?.prompt).toContain("Static Workflow request uses the existing coordinator state machine")
    expect(general?.prompt).toContain("Never bypass the rejection by changing the script name or description")
  }),
)

it.instance("general can orchestrate but cannot launch worker/reviewer directly", () =>
  Effect.gen(function* () {
    const general = yield* load((svc) => svc.get("general"))
    expect(evalPerm(general, "write")).toBe("allow")
    expect(evalPerm(general, "edit")).toBe("allow")
    expect(evalPerm(general, "coordinator_execution")).toBe("allow")
    expect(evalPerm(general, "coordinator_control")).toBe("allow")
    expect(Permission.evaluate("task", "intake", general!.permission).action).toBe("allow")
    expect(Permission.evaluate("task", "architect", general!.permission).action).toBe("allow")
    expect(Permission.evaluate("task", "worker", general!.permission).action).toBe("deny")
    expect(Permission.evaluate("task", "reviewer", general!.permission).action).toBe("deny")
  }),
)

it.instance("Static Workflow coordinator is a hidden background control role", () =>
  Effect.gen(function* () {
    const coordinator = yield* load((svc) => svc.get("coordinator"))
    const general = yield* load((svc) => svc.get("general"))

    expect(coordinator?.hidden).toBe(true)
    expect(coordinator?.mode).toBe("subagent")
    expect(evalPerm(coordinator, "edit")).toBe("deny")
    expect(evalPerm(coordinator, "bash")).toBe("deny")
    expect(evalPerm(coordinator, "coordinator_planning")).toBe("allow")
    expect(evalPerm(coordinator, "coordinator_control")).toBe("allow")
    expect(Permission.evaluate("task", "intake", coordinator!.permission).action).toBe("allow")
    expect(Permission.evaluate("task", "architect", coordinator!.permission).action).toBe("allow")
    expect(Permission.evaluate("task", "worker", coordinator!.permission).action).toBe("deny")
    expect(coordinator?.prompt).toContain("正常规划过程、Thinking、工具日志和子 Agent 结果全部留在本会话")
    expect(general?.prompt).toContain("For every separately requested Workflow")
    expect(general?.prompt).toContain("create every execution and launch one coordinator task per execution")
    expect(general?.prompt).toContain("the exact returned `execution_id`")
    expect(general?.prompt).toContain("only that Workflow's full requirement")
  }),
)

it.instance("removed primary names only resolve for historical transcripts", () =>
  Effect.gen(function* () {
    expect((yield* load((svc) => svc.get("main")))?.name).toBe("general")
    expect((yield* load((svc) => svc.get("build")))?.name).toBe("general")
    const names = (yield* load((svc) => svc.list())).map((agent) => agent.name)
    expect(names).not.toContain("main")
    expect(names).not.toContain("build")
  }),
)

it.instance("planning agents preserve absolute deliverables and fail closed on ambiguous nesting", () =>
  Effect.gen(function* () {
    const intake = yield* load((svc) => svc.get("intake"))
    const architect = yield* load((svc) => svc.get("architect"))

    expect(intake?.prompt).toContain("Manifest 只接受已澄清的绝对物理路径")
    expect(intake?.prompt).toContain("不得机械放到 execution 根")
    expect(intake?.prompt).toContain("只有用户明确要求“项目/仓库目录内再建同名包”")
    expect(intake?.prompt).toContain("必须写入 `open_questions` 并以 `status: blocked` 返回")
    expect(intake?.prompt).toContain("只列用户交付物，不列执行实例内部材料")
    expect(intake?.prompt).toContain("由你增量修正，不能当作必须保留的用户要求")
    expect(intake?.prompt).toContain("你仅声明这些路径，不越过自身 plan 写权限生产交付物")
    expect(architect?.prompt).toContain("`constraints.workdir` 只控制执行 cwd")
    expect(architect?.prompt).toContain("蓝图必须显式展示路径合同")
    expect(architect?.prompt).toContain("不是 Manifest `deliverables` 或任务 `outputs`")
    expect(architect?.prompt).toContain("由 intake 增量修复")
    expect(architect?.prompt).toContain("不得自行改 Manifest、放宽 `.stodex` 禁令")
    expect(architect?.prompt).toContain("修复后仍按 discussing / proposing / confirmed 门控继续")
  }),
)

it.instance("reviewer alone can submit a coordinator verdict", () =>
  Effect.gen(function* () {
    const worker = yield* load((svc) => svc.get("worker"))
    const reviewer = yield* load((svc) => svc.get("reviewer"))

    expect(evalPerm(worker, "coordinator_review_verdict")).toBe("deny")
    expect(evalPerm(reviewer, "coordinator_review_verdict")).toBe("allow")
    expect(evalPerm(reviewer, "coordinator_execution")).toBe("deny")
    expect(evalPerm(reviewer, "coordinator_control")).toBe("deny")
    expect(evalPerm(reviewer, "coordinator_operations")).toBe("deny")
  }),
)

it.instance("plan agent denies edits except Stodex plans", () =>
  Effect.gen(function* () {
    const plan = yield* load((svc) => svc.get("plan"))
    expect(plan).toBeDefined()
    expect(plan?.mode).toBe("all")
    expect(plan?.prompt).toContain("Critical Files for Implementation")
    // Wildcard is denied
    expect(evalPerm(plan, "edit")).toBe("deny")
    // But specific path is allowed
    expect(Permission.evaluate("edit", ".stodex/plans/foo.md", plan!.permission).action).toBe("deny")
    const instance = yield* InstanceState.context
    expect(
      Permission.evaluate(
        "edit",
        path.relative(instance.worktree, path.join(Global.Path.plans, "foo.md")),
        plan!.permission,
      ).action,
    ).toBe("allow")
    expect(
      Permission.evaluate("external_directory", path.join(Global.Path.plans, "*"), plan!.permission).action,
    ).toBe("allow")
  }),
)

it.instance("plan agent denies the general subagent by default", () =>
  Effect.gen(function* () {
    const plan = yield* load((svc) => svc.get("plan"))
    expect(plan).toBeDefined()
    expect(Permission.evaluate("task", "general", plan!.permission).action).toBe("deny")
    expect(Permission.evaluate("task", "explore", plan!.permission).action).toBe("allow")
    expect(Permission.evaluate("task", "custom", plan!.permission).action).toBe("allow")
  }),
)

it.instance(
  "user permission can allow the general subagent from plan mode",
  () =>
    Effect.gen(function* () {
      const plan = yield* load((svc) => svc.get("plan"))
      expect(plan).toBeDefined()
      expect(Permission.evaluate("task", "general", plan!.permission).action).toBe("allow")
    }),
  {
    config: {
      permission: {
        task: {
          general: "allow",
        },
      },
    },
  },
)

it.instance("explore agent denies edit and write", () =>
  Effect.gen(function* () {
    const explore = yield* load((svc) => svc.get("explore"))
    expect(explore).toBeDefined()
    expect(explore?.mode).toBe("subagent")
    expect(evalPerm(explore, "edit")).toBe("deny")
    expect(evalPerm(explore, "write")).toBe("deny")
    expect(evalPerm(explore, "todowrite")).toBe("deny")
  }),
)

it.instance("explore agent asks for external directories and allows whitelisted external paths", () =>
  Effect.gen(function* () {
    const explore = yield* load((svc) => svc.get("explore"))
    expect(explore).toBeDefined()
    expect(Permission.evaluate("external_directory", "/some/other/path", explore!.permission).action).toBe("ask")
    expect(Permission.evaluate("external_directory", Truncate.GLOB, explore!.permission).action).toBe("allow")
    expect(
      Permission.evaluate("external_directory", path.join(Global.Path.tmp, "agent-work"), explore!.permission).action,
    ).toBe("allow")
  }),
)

it.instance(
  "reference config does not create subagents",
  () =>
    Effect.gen(function* () {
      const agents = yield* load((svc) => svc.list())
      const names = agents.map((agent) => agent.name)
      expect(names).not.toContain("effect")
      expect(names).not.toContain("effectFull")
      expect(names).not.toContain("localdocs")
      expect(names).not.toContain("localdocsFull")
    }),
  {
    config: {
      references: {
        effect: "github.com/effect/effect-smol",
        effectFull: {
          repository: "Effect-TS/effect",
          branch: "main",
        },
        localdocs: "../docs",
        localdocsFull: {
          path: "../local-docs",
        },
      },
    },
  },
)

it.instance("general agent is available as both primary and subagent", () =>
  Effect.gen(function* () {
    const general = yield* load((svc) => svc.get("general"))
    expect(general).toBeDefined()
    expect(general?.mode).toBe("all")
    expect(general?.hidden).toBeUndefined()
    expect(evalPerm(general, "todowrite")).toBe("allow")
  }),
)

it.instance("compaction agent denies all permissions", () =>
  Effect.gen(function* () {
    const compaction = yield* load((svc) => svc.get("compaction"))
    expect(compaction).toBeDefined()
    expect(compaction?.hidden).toBe(true)
    expect(evalPerm(compaction, "bash")).toBe("deny")
    expect(evalPerm(compaction, "edit")).toBe("deny")
    expect(evalPerm(compaction, "read")).toBe("deny")
  }),
)

it.instance(
  "custom agent from config creates new agent",
  () =>
    Effect.gen(function* () {
      const custom = yield* load((svc) => svc.get("my_custom_agent"))
      expect(custom).toBeDefined()
      expect(String(custom?.model?.providerID)).toBe("openai")
      expect(String(custom?.model?.modelID)).toBe("gpt-4")
      expect(custom?.description).toBe("My custom agent")
      expect(custom?.temperature).toBe(0.5)
      expect(custom?.topP).toBe(0.9)
      expect(custom?.native).toBe(false)
      expect(custom?.mode).toBe("all")
    }),
  {
    config: {
      agent: {
        my_custom_agent: {
          model: "openai/gpt-4",
          description: "My custom agent",
          temperature: 0.5,
          top_p: 0.9,
        },
      },
    },
  },
)

it.instance(
  "custom agent config overrides native agent properties",
  () =>
    Effect.gen(function* () {
      const general = yield* load((svc) => svc.get("general"))
      expect(general).toBeDefined()
      expect(String(general?.model?.providerID)).toBe("anthropic")
      expect(String(general?.model?.modelID)).toBe("claude-3")
      expect(general?.description).toBe("Custom general agent")
      expect(general?.temperature).toBe(0.7)
      expect(general?.color).toBe("#FF0000")
      expect(general?.native).toBe(true)
    }),
  {
    config: {
      agent: {
        general: {
          model: "anthropic/claude-3",
          description: "Custom general agent",
          temperature: 0.7,
          color: "#FF0000",
        },
      },
    },
  },
)

it.instance(
  "inherit model sentinel clears a per-agent model override",
  () =>
    Effect.gen(function* () {
      const general = yield* load((svc) => svc.get("general"))
      expect(general?.model).toBeUndefined()
    }),
  {
    config: {
      agent: {
        general: { model: "inherit" },
      },
    },
  },
)

it.instance(
  "agent disable removes agent from list",
  () =>
    Effect.gen(function* () {
      const explore = yield* load((svc) => svc.get("explore"))
      expect(explore).toBeUndefined()
      const agents = yield* load((svc) => svc.list())
      const names = agents.map((a) => a.name)
      expect(names).not.toContain("explore")
    }),
  {
    config: {
      agent: {
        explore: { disable: true },
      },
    },
  },
)

it.instance(
  "agent permission config merges with defaults",
  () =>
    Effect.gen(function* () {
      const general = yield* load((svc) => svc.get("general"))
      expect(general).toBeDefined()
      // Specific pattern is denied
      expect(Permission.evaluate("bash", "rm -rf *", general!.permission).action).toBe("deny")
      // Edit still allowed
      expect(evalPerm(general, "edit")).toBe("allow")
    }),
  {
    config: {
      agent: {
        general: {
          permission: {
            bash: {
              "rm -rf *": "deny",
            },
          },
        },
      },
    },
  },
)

it.instance(
  "global permission config applies to all agents",
  () =>
    Effect.gen(function* () {
      const general = yield* load((svc) => svc.get("general"))
      expect(general).toBeDefined()
      expect(evalPerm(general, "bash")).toBe("deny")
    }),
  {
    config: {
      permission: {
        bash: "deny",
      },
    },
  },
)

it.instance(
  "agent steps/maxSteps config sets steps property",
  () =>
    Effect.gen(function* () {
      const general = yield* load((svc) => svc.get("general"))
      const plan = yield* load((svc) => svc.get("plan"))
      expect(general?.steps).toBe(50)
      expect(plan?.steps).toBe(100)
    }),
  {
    config: {
      agent: {
        general: { steps: 50 },
        plan: { maxSteps: 100 },
      },
    },
  },
)

it.instance(
  "agent mode can be overridden",
  () =>
    Effect.gen(function* () {
      const explore = yield* load((svc) => svc.get("explore"))
      expect(explore?.mode).toBe("primary")
    }),
  {
    config: {
      agent: {
        explore: { mode: "primary" },
      },
    },
  },
)

it.instance(
  "agent name can be overridden",
  () =>
    Effect.gen(function* () {
      const general = yield* load((svc) => svc.get("general"))
      expect(general?.name).toBe("Generalist")
    }),
  {
    config: {
      agent: {
        general: { name: "Generalist" },
      },
    },
  },
)

it.instance(
  "agent prompt can be set from config",
  () =>
    Effect.gen(function* () {
      const general = yield* load((svc) => svc.get("general"))
      expect(general?.prompt).toBe("Custom system prompt")
    }),
  {
    config: {
      agent: {
        general: { prompt: "Custom system prompt" },
      },
    },
  },
)

it.instance(
  "unknown agent properties are placed into options",
  () =>
    Effect.gen(function* () {
      const general = yield* load((svc) => svc.get("general"))
      expect(general?.options.random_property).toBe("hello")
      expect(general?.options.another_random).toBe(123)
    }),
  {
    config: {
      agent: {
        general: {
          random_property: "hello",
          another_random: 123,
        },
      },
    },
  },
)

it.instance(
  "agent options merge correctly",
  () =>
    Effect.gen(function* () {
      const general = yield* load((svc) => svc.get("general"))
      expect(general?.options.custom_option).toBe(true)
      expect(general?.options.another_option).toBe("value")
    }),
  {
    config: {
      agent: {
        general: {
          options: {
            custom_option: true,
            another_option: "value",
          },
        },
      },
    },
  },
)

it.instance(
  "multiple custom agents can be defined",
  () =>
    Effect.gen(function* () {
      const agentA = yield* load((svc) => svc.get("agent_a"))
      const agentB = yield* load((svc) => svc.get("agent_b"))
      expect(agentA?.description).toBe("Agent A")
      expect(agentA?.mode).toBe("subagent")
      expect(agentB?.description).toBe("Agent B")
      expect(agentB?.mode).toBe("primary")
    }),
  {
    config: {
      agent: {
        agent_a: {
          description: "Agent A",
          mode: "subagent",
        },
        agent_b: {
          description: "Agent B",
          mode: "primary",
        },
      },
    },
  },
)

it.instance(
  "Agent.list keeps the default agent first and sorts the rest by name",
  () =>
    Effect.gen(function* () {
      const names = (yield* load((svc) => svc.list())).map((a) => a.name)
      expect(names[0]).toBe("plan")
      expect(names.slice(1)).toEqual(names.slice(1).toSorted((a, b) => a.localeCompare(b)))
    }),
  {
    config: {
      default_agent: "plan",
      agent: {
        zebra: {
          description: "Zebra",
          mode: "subagent",
        },
        alpha: {
          description: "Alpha",
          mode: "subagent",
        },
      },
    },
  },
)

it.instance("Agent.get returns undefined for non-existent agent", () =>
  Effect.gen(function* () {
    const nonExistent = yield* load((svc) => svc.get("does_not_exist"))
    expect(nonExistent).toBeUndefined()
  }),
)

it.instance("default permission includes doom_loop and external_directory as ask", () =>
  Effect.gen(function* () {
    const general = yield* load((svc) => svc.get("general"))
    expect(evalPerm(general, "doom_loop")).toBe("ask")
    expect(evalPerm(general, "external_directory")).toBe("ask")
  }),
)

it.instance("webfetch is allowed by default", () =>
  Effect.gen(function* () {
    const general = yield* load((svc) => svc.get("general"))
    expect(evalPerm(general, "webfetch")).toBe("allow")
  }),
)

it.instance(
  "legacy tools config converts to permissions",
  () =>
    Effect.gen(function* () {
      const general = yield* load((svc) => svc.get("general"))
      expect(evalPerm(general, "bash")).toBe("deny")
      expect(evalPerm(general, "read")).toBe("deny")
    }),
  {
    config: {
      agent: {
        general: {
          tools: {
            bash: false,
            read: false,
          },
        },
      },
    },
  },
)

it.instance(
  "legacy tools config maps write/edit/patch to edit permission",
  () =>
    Effect.gen(function* () {
      const general = yield* load((svc) => svc.get("general"))
      expect(evalPerm(general, "edit")).toBe("deny")
    }),
  {
    config: {
      agent: {
        general: {
          tools: {
            write: false,
          },
        },
      },
    },
  },
)

it.instance(
  "Truncate.GLOB is allowed even when user denies external_directory globally",
  () =>
    Effect.gen(function* () {
      const general = yield* load((svc) => svc.get("general"))
      expect(Permission.evaluate("external_directory", Truncate.GLOB, general!.permission).action).toBe("allow")
      expect(Permission.evaluate("external_directory", Truncate.DIR, general!.permission).action).toBe("deny")
      expect(Permission.evaluate("external_directory", "/some/other/path", general!.permission).action).toBe("deny")
    }),
  {
    config: {
      permission: {
        external_directory: "deny",
      },
    },
  },
)

it.instance("global tmp directory children are allowed for external_directory", () =>
  Effect.gen(function* () {
    const general = yield* load((svc) => svc.get("general"))
    expect(
      Permission.evaluate("external_directory", path.join(Global.Path.tmp, "scratch"), general!.permission).action,
    ).toBe("allow")
    expect(Permission.evaluate("external_directory", "/some/other/path", general!.permission).action).toBe("ask")
  }),
)

it.instance(
  "Truncate.GLOB is allowed even when user denies external_directory per-agent",
  () =>
    Effect.gen(function* () {
      const general = yield* load((svc) => svc.get("general"))
      expect(Permission.evaluate("external_directory", Truncate.GLOB, general!.permission).action).toBe("allow")
      expect(Permission.evaluate("external_directory", Truncate.DIR, general!.permission).action).toBe("deny")
      expect(Permission.evaluate("external_directory", "/some/other/path", general!.permission).action).toBe("deny")
    }),
  {
    config: {
      agent: {
        general: {
          permission: {
            external_directory: "deny",
          },
        },
      },
    },
  },
)

it.instance(
  "explicit Truncate.GLOB deny is respected",
  () =>
    Effect.gen(function* () {
      const general = yield* load((svc) => svc.get("general"))
      expect(Permission.evaluate("external_directory", Truncate.GLOB, general!.permission).action).toBe("deny")
      expect(Permission.evaluate("external_directory", Truncate.DIR, general!.permission).action).toBe("deny")
    }),
  {
    config: {
      permission: {
        external_directory: {
          "*": "deny",
          [Truncate.GLOB]: "deny",
        },
      },
    },
  },
)

it.instance(
  "skill directories are allowed for external_directory",
  () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const skillDir = path.join(test.directory, ".stodex", "skill", "perm-skill")
      yield* Effect.promise(() =>
        Bun.write(
          path.join(skillDir, "SKILL.md"),
          `---
name: perm-skill
description: Permission skill.
---

# Permission Skill
`,
        ),
      )

      const home = process.env.OPENCODE_TEST_HOME
      process.env.OPENCODE_TEST_HOME = test.directory
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          process.env.OPENCODE_TEST_HOME = home
        }),
      )

      const general = yield* load((svc) => svc.get("general"))
      const target = path.join(skillDir, "reference", "notes.md")
      expect(Permission.evaluate("external_directory", target, general!.permission).action).toBe("allow")
    }),
  { git: true },
)

it.instance(
  "project reference directories are allowed for external_directory",
  () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const general = yield* load((svc) => svc.get("general"))
      const target = path.resolve(test.directory, "../docs/reference/notes.md")
      expect(Permission.evaluate("external_directory", target, general!.permission).action).toBe("allow")
    }),
  {
    git: true,
    config: {
      references: {
        docs: "../docs",
      },
    },
  },
)

it.instance("defaultAgent returns general when no default_agent config", () =>
  Effect.gen(function* () {
    const agent = yield* load((svc) => svc.defaultAgent())
    expect(agent).toBe("general")
  }),
)

it.instance("defaultInfo returns resolved general agent when no default_agent config", () =>
  Effect.gen(function* () {
    const agent = yield* load((svc) => svc.defaultInfo())
    expect(agent.name).toBe("general")
    expect(agent.mode).toBe("all")
  }),
)

it.instance(
  "defaultAgent respects default_agent config set to plan",
  () =>
    Effect.gen(function* () {
      const agent = yield* load((svc) => svc.defaultAgent())
      expect(agent).toBe("plan")
    }),
  {
    config: {
      default_agent: "plan",
    },
  },
)

it.instance(
  "defaultAgent respects default_agent config set to custom agent with mode all",
  () =>
    Effect.gen(function* () {
      const agent = yield* load((svc) => svc.defaultAgent())
      expect(agent).toBe("my_custom")
    }),
  {
    config: {
      default_agent: "my_custom",
      agent: {
        my_custom: {
          description: "My custom agent",
        },
      },
    },
  },
)

it.instance(
  "defaultAgent throws when default_agent points to subagent",
  () => expectDefaultAgentError('default agent "explore" is a subagent'),
  {
    config: {
      default_agent: "explore",
    },
  },
)

it.instance(
  "defaultAgent throws when default_agent points to hidden agent",
  () => expectDefaultAgentError('default agent "compaction" is hidden'),
  {
    config: {
      default_agent: "compaction",
    },
  },
)

it.instance(
  "defaultAgent throws when default_agent points to non-existent agent",
  () => expectDefaultAgentError('default agent "does_not_exist" not found'),
  {
    config: {
      default_agent: "does_not_exist",
    },
  },
)

it.instance(
  "removed legacy agent config cannot restore main or build",
  () =>
    Effect.gen(function* () {
      const agent = yield* load((svc) => svc.defaultAgent())
      expect(agent).toBe("general")
      const names = (yield* load((svc) => svc.list())).map((item) => item.name)
      expect(names).not.toContain("main")
      expect(names).not.toContain("build")
    }),
  {
    config: {
      agent: {
        main: { disable: true },
        build: { description: "legacy" },
      },
    },
  },
)

it.instance(
  "defaultAgent throws when all primary agents are disabled",
  () => expectDefaultAgentError("no primary visible agent found"),
  {
    config: {
      agent: {
        general: { disable: true },
        plan: { disable: true },
      },
    },
  },
)
