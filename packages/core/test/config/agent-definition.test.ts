import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Effect, Schema } from "effect"
import { AgentV2 } from "@opencode-ai/core/agent"
import { Config } from "@opencode-ai/core/config"
import { ConfigAgentPlugin } from "@opencode-ai/core/config/plugin/agent"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { ConfigAgentV1 } from "@opencode-ai/core/v1/config/agent"
import { ConfigMigrateV1 } from "@opencode-ai/core/v1/config/migrate"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { agentHost, host } from "../plugin/host"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([AgentV2.node, FSUtil.node, Global.node])))

it.live("ignores empty Markdown definitions while loading valid agents", () =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  ).pipe(
    Effect.flatMap((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "agents", "empty.md"), ""))
        yield* Effect.promise(() =>
          Bun.write(path.join(tmp.path, "agents", "review.md"), "---\nname: review\n---\nReview changes."),
        )
        const agents = yield* AgentV2.Service
        yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
          Effect.provideService(
            Config.Service,
            Config.Service.of({
              entries: () =>
                Effect.succeed([new Config.Directory({ type: "directory", path: AbsolutePath.make(tmp.path) })]),
            }),
          ),
        )
        expect(yield* agents.get(AgentV2.ID.make("empty"))).toBeUndefined()
        expect(yield* agents.get(AgentV2.ID.make("review"))).toMatchObject({ system: "Review changes." })
      }),
    ),
  ),
)

it.effect("classifies dot-prefixed descendants as user definitions and excludes sibling paths", () =>
  Effect.gen(function* () {
    const agents = yield* AgentV2.Service
    const global = yield* Global.Service
    const root = path.resolve("fixture-user-config")
    const files = [
      ["inside", path.join(root, "..nested", "config.json"), "user"],
      ["sibling", path.join(root, "..", "fixture-user-config-other", "config.json"), "project"],
    ] as const
    yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
      Effect.provideService(Global.Service, Global.Service.of({ ...global, config: root })),
      Effect.provideService(
        Config.Service,
        Config.Service.of({
          entries: () =>
            Effect.succeed(
              files.map(
                ([id, filepath]) =>
                  new Config.Document({
                    type: "document",
                    path: filepath,
                    info: Schema.decodeUnknownSync(Config.Info)({ agents: { [id]: {} } }),
                  }),
              ),
            ),
        }),
      ),
    )
    for (const [id, filepath, kind] of files) {
      expect((yield* agents.get(AgentV2.ID.make(id)))?.definitionSource).toEqual({ kind, path: filepath })
    }
  }),
)

it.live("loads official Markdown fields by declared name and derives source from the real file", () =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  ).pipe(
    Effect.flatMap((tmp) =>
      Effect.gen(function* () {
        const filepath = path.join(tmp.path, "agents", "nested", "filename.md")
        yield* Effect.promise(() =>
          Bun.write(
            filepath,
            `---
name: security-reviewer
description: Review permission boundaries
model: inherit
permissionMode: manual
tools: [Read, Grep, Glob, "Agent(worker, researcher)"]
disallowedTools: Write, Edit, mcp__private__*
skills: [review-checklist]
mcpServers:
  - existing
  - local-check:
      type: stdio
      command: bun
      args: [server.ts]
      env:
        ROLE: reviewer
  - remote-check:
      type: http
      url: https://example.test/mcp
      headers:
        x-role: reviewer
definitionSource:
  kind: managed
  path: forged
---
Review the requested changes.`,
          ),
        )
        const agents = yield* AgentV2.Service
        yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
          Effect.provideService(
            Config.Service,
            Config.Service.of({
              entries: () =>
                Effect.succeed([new Config.Directory({ type: "directory", path: AbsolutePath.make(tmp.path) })]),
            }),
          ),
        )
        const agent = yield* agents.get(AgentV2.ID.make("security-reviewer"))
        expect(agent).toMatchObject({
          modelSetting: "inherit",
          permissionMode: "default",
          system: "Review the requested changes.",
          definitionSource: { kind: "project", path: filepath },
          tools: ["Read", "Grep", "Glob", "Agent(worker, researcher)"],
          disallowedTools: ["Write", "Edit", "mcp__private__*"],
          skills: ["review-checklist"],
          mcpServers: [
            "existing",
            { "local-check": { type: "stdio", command: "bun", args: ["server.ts"], env: { ROLE: "reviewer" } } },
            { "remote-check": { type: "http", url: "https://example.test/mcp", headers: { "x-role": "reviewer" } } },
          ],
        })
        expect(agent?.model).toBeUndefined()
        expect(agent?.permissions).toEqual([])
        expect(yield* agents.get(AgentV2.ID.make("nested/filename"))).toBeUndefined()
      }),
    ),
  ),
)

it.live("project definitions replace user definitions and comma lists retain Agent type arguments", () =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  ).pipe(
    Effect.flatMap((tmp) =>
      Effect.gen(function* () {
        const user = path.join(tmp.path, "user")
        const project = path.join(tmp.path, "project")
        yield* Effect.promise(() =>
          Bun.write(
            path.join(user, "agents", "review.md"),
            "---\nname: review\nmodel: vendor/user\ntools: [Read]\npermissionMode: plan\nskills: [user-only]\n---\nUser definition",
          ),
        )
        yield* Effect.promise(() =>
          Bun.write(
            path.join(project, "agents", "other.md"),
            "---\nname: review\nmodel: sonnet\ntools: Agent(worker, researcher), Read, Bash\n---\nProject definition",
          ),
        )
        const agents = yield* AgentV2.Service
        yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
          Effect.provideService(
            Config.Service,
            Config.Service.of({
              entries: () =>
                Effect.succeed(
                  [user, project].map(
                    (directory) => new Config.Directory({ type: "directory", path: AbsolutePath.make(directory) }),
                  ),
                ),
            }),
          ),
          Effect.provideService(Global.Service, { ...Global.make(), config: user }),
        )
        const agent = yield* agents.get(AgentV2.ID.make("review"))
        expect(agent).toMatchObject({
          modelSetting: "sonnet",
          system: "Project definition",
          tools: ["Agent(worker, researcher)", "Read", "Bash"],
          definitionSource: { kind: "project", path: path.join(project, "agents", "other.md") },
        })
        expect(agent?.permissionMode).toBeUndefined()
        expect(agent?.skills).toBeUndefined()
        expect(agent?.model).toBeUndefined()
      }),
    ),
  ),
)

it.effect("explicit inherit clears a prior model and a later concrete model clears inherit", () =>
  Effect.gen(function* () {
    const agents = yield* AgentV2.Service
    yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
      Effect.provideService(
        Config.Service,
        Config.Service.of({
          entries: () =>
            Effect.succeed(
              [
                { reviewer: { model: "vendor/old" }, final: { model: "inherit" } },
                { reviewer: { model: "inherit" }, final: { model: "vendor/new" } },
              ].map(
                (definitions) =>
                  new Config.Document({
                    type: "document",
                    info: Schema.decodeUnknownSync(Config.Info)({ agents: definitions }),
                  }),
              ),
            ),
        }),
      ),
    )
    expect(yield* agents.get(AgentV2.ID.make("reviewer"))).toMatchObject({ modelSetting: "inherit", model: undefined })
    expect(yield* agents.get(AgentV2.ID.make("final"))).toMatchObject({
      modelSetting: undefined,
      model: { providerID: "vendor", id: "new" },
    })
  }),
)

test("legacy boolean tools retain permissions while official tool lists remain capabilities", () => {
  const legacy = ConfigMigrateV1.migrateAgent(
    Schema.decodeUnknownSync(ConfigAgentV1.Info)({
      tools: { write: false },
      permissionMode: "manual",
      skills: ["review"],
      disallowedTools: "Bash(git push *), mcp__private",
      isolation: "worktree",
      temperature: 0.2,
    }),
  )
  expect(legacy.permissions).toEqual([{ action: "edit", resource: "*", effect: "deny" }])
  expect(legacy.tools).toBeUndefined()
  expect(legacy.permissionMode).toBe("default")
  expect(legacy.disallowedTools).toEqual(["Bash(git push *)", "mcp__private"])
  expect(legacy.skills).toEqual(["review"])
  expect(legacy.request?.body).toEqual({ temperature: 0.2 })
  const official = ConfigMigrateV1.migrateAgent(
    Schema.decodeUnknownSync(ConfigAgentV1.Info)({ tools: ["Read", "Grep"] }),
  )
  expect(official.tools).toEqual(["Read", "Grep"])
  expect(official.permissions).toBeUndefined()
})

const parent = { providerID: ProviderV2.ID.make("vendor"), id: ModelV2.ID.make("parent") }
const explicit = { ...parent, id: ModelV2.ID.make("explicit") }
const definition = {
  ...AgentV2.Info.empty(AgentV2.ID.make("reviewer")),
  model: { ...parent, id: ModelV2.ID.make("definition") },
}
const envModel = { ...parent, id: ModelV2.ID.make("environment") }

describe("ordinary subagent and Team model selection", () => {
  test.each([
    [
      "explicit overrides definition and environment",
      { explicit, definition, env: { CLAUDE_CODE_SUBAGENT_MODEL: "vendor/environment" } },
      explicit,
    ],
    [
      "definition overrides environment",
      { definition, env: { CLAUDE_CODE_SUBAGENT_MODEL: "vendor/environment" } },
      definition.model,
    ],
    [
      "explicit inherit bypasses environment",
      {
        definition: { ...definition, model: undefined, modelSetting: "inherit" },
        env: { CLAUDE_CODE_SUBAGENT_MODEL: "vendor/environment" },
      },
      parent,
    ],
    [
      "environment supplies an omitted definition",
      { env: { CLAUDE_CODE_SUBAGENT_MODEL: "vendor/environment" } },
      envModel,
    ],
    ["inherit environment is omitted", { env: { CLAUDE_CODE_SUBAGENT_MODEL: "inherit" } }, parent],
    [
      "FORCE selects environment",
      {
        explicit,
        definition,
        env: { CLAUDE_CODE_SUBAGENT_MODEL: "vendor/environment", CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" },
      },
      envModel,
    ],
    ["FORCE alone selects parent", { explicit, definition, env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" } }, parent],
    ["disabled FORCE preserves explicit model", { explicit, env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "0" } }, explicit],
    [
      "Fork inherits despite FORCE",
      {
        explicit,
        definition,
        fork: true,
        env: { CLAUDE_CODE_SUBAGENT_MODEL: "vendor/environment", CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" },
      },
      parent,
    ],
    [
      "inherit skill inherits despite FORCE",
      {
        explicit,
        skillInherit: true,
        env: { CLAUDE_CODE_SUBAGENT_MODEL: "vendor/environment", CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" },
      },
      parent,
    ],
    [
      "built-in Plan retains parent without FORCE",
      {
        definition: AgentV2.Info.empty(AgentV2.ID.make("plan")),
        env: { CLAUDE_CODE_SUBAGENT_MODEL: "vendor/environment" },
      },
      parent,
    ],
    [
      "Stodex override can disable inherited FORCE",
      { explicit, env: { STODEX_SUBAGENT_MODEL_FORCE: "0", CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" } },
      explicit,
    ],
  ] as const)("%s", (_name, input, expected) => expect(AgentV2.subagentModel({ parent, ...input })).toEqual(expected))

  test("uses available model families and falls back without inventing providers or versions", () => {
    const available = ["claude-sonnet-4", "claude-sonnet-5", "environment"].map((id) =>
      ModelV2.Info.empty(parent.providerID, ModelV2.ID.make(id)),
    )
    expect(AgentV2.subagentModel({ parent, explicit: "sonnet", available, env: {} })).toEqual({
      ...parent,
      id: ModelV2.ID.make("claude-sonnet-5"),
    })
    expect(AgentV2.subagentModel({ parent, explicit: "unknown-alias", available, env: {} })).toEqual(parent)
    expect(
      AgentV2.subagentModel({
        parent,
        explicit: "vendor/blocked",
        available,
        env: { CLAUDE_CODE_SUBAGENT_MODEL: "vendor/environment" },
      }),
    ).toEqual(envModel)
    expect(AgentV2.subagentModel({ parent, explicit: "claude-sonnet-4", available, env: {} })).toEqual({
      ...parent,
      id: ModelV2.ID.make("claude-sonnet-4"),
    })
  })
})

test("permission inheritance never promotes bypass and Team dontAsk has its own rule", () => {
  const modes = ["default", "dontAsk", "plan", "bypassPermissions", "acceptEdits", "auto"] as const
  for (const mode of modes) {
    const configured = { ...definition, permissionMode: "plan" as const }
    expect(AgentV2.subagentPermissionMode({ parent: mode, definition: configured })).toBe(
      ["bypassPermissions", "acceptEdits", "auto"].includes(mode) ? mode : "plan",
    )
    expect(
      AgentV2.subagentPermissionMode({
        parent: mode,
        definition: { ...definition, permissionMode: "bypassPermissions" },
      }),
    ).toBe(mode)
    expect(
      AgentV2.subagentPermissionMode({
        parent: mode,
        definition: { ...configured, definitionSource: { kind: "plugin" } },
      }),
    ).toBe(mode)
  }
  expect(AgentV2.subagentPermissionMode({ parent: "dontAsk", teammate: true })).toBe("default")
  expect(AgentV2.subagentPermissionMode({ parent: "bypassPermissions", teammate: true })).toBe("bypassPermissions")
})
