import path from "path"
import fs from "fs/promises"
import { describe, expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { FastCheck } from "effect/testing"
import { Config } from "@stodex-ai/core/config"
import { ConfigProvider } from "@stodex-ai/core/config/provider"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { ConfigMigrateV1 } from "@stodex-ai/core/v1/config/migrate"
import { ConfigV1 } from "@stodex-ai/core/v1/config/config"
import { Global } from "@stodex-ai/core/global"
import { Location } from "@stodex-ai/core/location"
import { Policy } from "@stodex-ai/core/policy"
import { Project } from "@stodex-ai/core/project"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

function testLayer(
  directory: string,
  globalDirectory = path.join(directory, "global"),
  projectDirectory = directory,
  vcs?: Project.Vcs,
) {
  const locationLayer = Layer.succeed(
    Location.Service,
    Location.Service.of(
      location(
        { directory: AbsolutePath.make(directory) },
        { projectDirectory: AbsolutePath.make(projectDirectory), vcs },
      ),
    ),
  )
  return AppNodeBuilder.build(LayerNode.group([Config.node, Policy.node]), [
    [Location.node, locationLayer],
    [Global.node, Global.layerWith({ config: globalDirectory })],
  ])
}

const provider = {
  api: { type: "native", settings: {} },
  request: {
    headers: {},
    body: {},
  },
  models: {},
}

describe("Config", () => {
  it.live("loads mixed-case model efforts and an explicit default from a configuration file", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Bun.write(
              path.join(tmp.path, "stodex.json"),
              JSON.stringify({
                models: [
                  {
                    providerName: "cheap_dpsk",
                    catalogProvider: "deepseek",
                    model: "deepseek-v4.1-flash",
                    apiFormat: "openai_responses",
                    baseUrl: "https://relay.test/v1",
                    apiKey: "test-key",
                    effort: ["Low", "High", "Max"],
                    defaultEffort: "High",
                  },
                ],
              }),
            ),
          )
          yield* Effect.gen(function* () {
            const config = yield* Config.Service
            const models = Config.latest(yield* config.entries(), "models")
            expect(models).toHaveLength(1)
            expect(models?.[0]).toMatchObject({
              model: "deepseek-v4.1-flash",
              effort: ["low", "high", "max"],
              defaultEffort: "high",
            })
          }).pipe(Effect.provide(testLayer(tmp.path)))
        }),
      ),
    ),
  )

  for (const source of ["userSettings", "projectSettings", "localSettings"] as const) {
    it.live(`permission source ${source} reads and updates the effective JSONC file`, () =>
      Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
      ).pipe(Effect.flatMap((tmp) => Effect.gen(function* () {
        const global = path.join(tmp.path, "global")
        const directory = source === "userSettings" ? global : source === "localSettings" ? path.join(tmp.path, ".stodex") : tmp.path
        const lower = JSON.stringify({ permission: { bash: "allow" } })
        yield* Effect.promise(() => Bun.write(path.join(directory, "stodex.json"), lower))
        yield* Effect.promise(() => Bun.write(path.join(directory, "stodex.jsonc"), '{\n // retain this comment\n "permission": {"bash": "deny"}\n}'))
        yield* Effect.gen(function* () {
          const config = yield* Config.Service
          expect(yield* config.getPermissionSource!(source)).toEqual({ permission: { bash: "deny" } })
          yield* config.updatePermissionSource!({ source, settings: { permission: { bash: "ask" } } })
          expect(yield* config.getPermissionSource!(source)).toEqual({ permission: { bash: "ask" } })
          expect(yield* Effect.promise(() => Bun.file(path.join(directory, "stodex.json")).text())).toBe(lower)
          expect(yield* Effect.promise(() => Bun.file(path.join(directory, "stodex.jsonc")).text())).toContain("// retain this comment")
        }).pipe(Effect.provide(testLayer(tmp.path, global)))
      }))),
    )
  }

  it.live("explicit reload observes updated, created and removed configuration sources", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(Effect.flatMap((tmp) => Effect.gen(function* () {
      const file = path.join(tmp.path, "stodex.json")
      const local = path.join(tmp.path, ".stodex", "stodex.jsonc")
      yield* Effect.promise(() => Bun.write(file, JSON.stringify({ model: "test/initial" })))
      yield* Effect.gen(function* () {
        const config = yield* Config.Service
        expect(Config.latest(yield* config.entries(), "model")).toBe("test/initial")
        yield* Effect.promise(() => Bun.write(file, JSON.stringify({ model: "test/updated" })))
        expect(Config.latest(yield* config.entries(), "model")).toBe("test/initial")
        yield* config.reload!()
        expect(Config.latest(yield* config.entries(), "model")).toBe("test/updated")
        yield* Effect.promise(() => Bun.write(local, JSON.stringify({ model: "test/local" })))
        yield* config.reload!()
        expect(Config.latest(yield* config.entries(), "model")).toBe("test/local")
        yield* Effect.promise(() => fs.rm(local))
        yield* config.reload!()
        expect(Config.latest(yield* config.entries(), "model")).toBe("test/updated")
      }).pipe(Effect.provide(testLayer(tmp.path)))
    }))),
  )

  for (const entry of [
    { input: { permission: {}, mcp: { servers: { docs: { type: "remote", url: "https://mcp.example.test", disabled: true } } } }, key: "mcp" as const, expected: { servers: { docs: { type: "remote", url: "https://mcp.example.test", disabled: true } } } },
    { input: { permission: {}, skills: ["./current-skills"] }, key: "skills" as const, expected: ["./current-skills"] },
    { input: { skills: { paths: ["./skills"] }, agents: { review: { description: "Keep current fields" } } }, key: "agents" as const, expected: { review: { description: "Keep current fields" } } },
    { input: { mcp: { docs: { type: "remote", url: "https://mcp.example.test", enabled: false } } }, key: "mcp" as const, expected: { servers: { docs: { type: "remote", url: "https://mcp.example.test", disabled: true } } } },
    { input: { permission: {}, mcp: { docs: { type: "remote", url: "https://mcp.example.test", enabled: false } } }, key: "mcp" as const, expected: { servers: { docs: { type: "remote", url: "https://mcp.example.test", disabled: true } } } },
    { input: { skills: { paths: ["./skills"] } }, key: "skills" as const, expected: ["./skills"] },
    { input: { compaction: { preserve_recent_tokens: 1234, reserved: 321 } }, key: "compaction" as const, expected: { keep: { tokens: 1234 }, buffer: 321 } },
    { input: { permission: {}, compaction: { preserve_recent_tokens: 1234, reserved: 321 } }, key: "compaction" as const, expected: { keep: { tokens: 1234 }, buffer: 321 } },
  ]) {
    it.live(`retains legacy nested settings ${JSON.stringify(entry.input)}`, () =>
      Effect.acquireRelease(Effect.promise(() => tmpdir()), (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]())).pipe(
        Effect.flatMap((tmp) => Effect.gen(function* () {
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "stodex.json"), JSON.stringify(entry.input)))
          yield* Effect.gen(function* () {
            const config = yield* Config.Service
            expect(Config.latest(yield* config.entries(), entry.key)).toMatchObject(entry.expected)
          }).pipe(Effect.provide(testLayer(tmp.path)))
        })),
      ),
    )
  }

  it.live("loads inline configuration after files and before explicit Claude settings", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(Effect.flatMap((tmp) => Effect.acquireUseRelease(
      Effect.sync(() => Object.fromEntries(
        ["STODEX_CONFIG_CONTENT", "STODEX_CLAUDE_FLAG_SETTINGS"]
          .map((key) => [key, process.env[key]]),
      )),
      () => Effect.gen(function* () {
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "stodex.json"), JSON.stringify({ model: "file/model" })))
        for (const entry of [
          { content: '{"model":"inline/provider","provider":{"inline":{"models":{"extra":{"name":"Extra"}}}}}', expected: "inline/provider", provider: true },
          { content: '{"model":"inline/model"}', expected: "inline/model" },
          { content: '{"model":"inline/model"}', settings: true, expected: "explicit/model" },
          { content: '{"model":', expected: "file/model" },
        ]) {
          delete process.env.STODEX_CONFIG_CONTENT
          delete process.env.STODEX_CLAUDE_FLAG_SETTINGS
          process.env.STODEX_CONFIG_CONTENT = entry.content
          if (entry.settings) {
            const file = path.join(tmp.path, "settings.json")
            yield* Effect.promise(() => Bun.write(file, JSON.stringify({ model: "explicit/model" })))
            process.env.STODEX_CLAUDE_FLAG_SETTINGS = file
          }
          yield* Effect.gen(function* () {
            const config = yield* Config.Service
            const entries = yield* config.entries()
            expect(Config.latest(entries, "model")).toBe(entry.expected)
            if (entry.provider) {
              expect(entries.some((item) => item.type === "document" && item.info.providers?.inline?.models?.extra)).toBe(true)
            }
          }).pipe(Effect.provide(testLayer(tmp.path)))
        }
      }),
      (original) => Effect.sync(() => {
        for (const [key, value] of Object.entries(original)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }),
    ))),
  )

  it.live("permission updates preserve malformed or non-object configuration files", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(Effect.flatMap((tmp) => Effect.gen(function* () {
      const config = yield* Config.Service
      const file = path.join(tmp.path, "stodex.json")
      for (const content of ["null", "[]", '"original"', '{"model":"keep",']) {
        yield* Effect.promise(() => Bun.write(file, content))
        const result = yield* config.updatePermissionSource!({
          source: "projectSettings", settings: { permission: { read: "allow" } },
        }).pipe(Effect.exit)
        expect(result._tag).toBe("Failure")
        expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(content)
      }
    }).pipe(Effect.provide(testLayer(tmp.path))))), 30_000,
  )

  it.effect("returns the latest defined scalar from priority-ordered documents", () =>
    Effect.sync(() => {
      const entries = [
        new Config.Document({ type: "document", info: new Config.Info({ model: "openrouter/openai/gpt-5" }) }),
        new Config.Directory({ type: "directory", path: AbsolutePath.make("/skills") }),
        new Config.Document({ type: "document", info: new Config.Info({}) }),
        new Config.Document({ type: "document", info: new Config.Info({ model: "openrouter/openai/gpt-5.5" }) }),
      ]

      expect(Config.latest(entries, "model")).toBe("openrouter/openai/gpt-5.5")
      expect(Config.latest(entries, "default_agent")).toBeUndefined()
    }),
  )

  it.live("reads and persists Claude permission update destinations without discarding JSONC", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) => {
        const globalDirectory = path.join(tmp.path, "global")
        const files = {
          userSettings: path.join(globalDirectory, "stodex.jsonc"),
          projectSettings: path.join(tmp.path, "stodex.jsonc"),
          localSettings: path.join(tmp.path, ".stodex", "stodex.jsonc"),
        } as const
        return Effect.gen(function* () {
          yield* Effect.promise(() =>
            Promise.all(
              Object.values(files).map(async (file) => {
                await fs.mkdir(path.dirname(file), { recursive: true })
                await fs.writeFile(file, '{\n  // keep this comment\n  "permission": {}\n}\n')
              }),
            ),
          )
          yield* Effect.gen(function* () {
            const config = yield* Config.Service
            for (const source of ["userSettings", "projectSettings", "localSettings"] as const) {
              expect(yield* config.getPermissionSource!(source)).toEqual({ permission: {} })
              yield* config.updatePermissionSource!({
                source,
                settings: {
                  permission: { bash: { "git status": "allow" } },
                  permissionMode: "acceptEdits",
                },
              })
              const text = yield* Effect.promise(() => fs.readFile(files[source], "utf8"))
              expect(text).toContain("// keep this comment")
              expect(yield* config.getPermissionSource!(source)).toEqual({
                permission: { bash: { "git status": "allow" } },
                permissionMode: "acceptEdits",
              })
            }
          }).pipe(Effect.provide(testLayer(tmp.path, globalDirectory)))
        })
      }),
    ),
  )

  it.live("uses migrated user settings alongside the empty first-run template and preserves explicit JSONC precedence", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(Effect.flatMap((tmp) => {
      const directory = path.join(tmp.path, "user settings")
      return Effect.gen(function* () {
        const config = yield* Config.Service
        const file = Bun.file(path.join(directory, "stodex.json"))
        const template = Bun.file(path.join(directory, "stodex.jsonc"))
        yield* Effect.promise(() => Bun.write(template, "{}"))
        yield* Effect.promise(() => Bun.write(file, JSON.stringify({ permission: { bash: "deny" }, model: "custom/model" })))
        expect(yield* config.getPermissionSource!("userSettings")).toEqual({ permission: { bash: "deny" } })
        yield* config.updatePermissionSource!({ source: "userSettings", settings: { permission: { bash: "ask" } } })
        expect(yield* Effect.promise(() => file.json())).toMatchObject({ model: "custom/model", permission: { bash: "ask" } })
        expect(yield* Effect.promise(() => template.text())).toBe("{}")
        yield* Effect.promise(() => Bun.write(template, '{// explicitly configured override\n"permission":{"bash":"allow"}}'))
        expect(yield* config.getPermissionSource!("userSettings")).toEqual({ permission: { bash: "allow" } })
      }).pipe(Effect.provide(testLayer(tmp.path, directory)))
    })),
  )

  it.effect("detects v1 configuration from any v1-only top-level key", () =>
    Effect.sync(() => {
      expect(ConfigMigrateV1.isV1({ snapshot: false })).toBe(true)
      expect(ConfigMigrateV1.isV1({ snapshot: false, agents: {} })).toBe(true)
      expect(ConfigMigrateV1.isV1({ reference: {} })).toBe(true)
      expect(ConfigMigrateV1.isV1({ shell: "/bin/zsh", model: "anthropic/claude" })).toBe(false)
      expect(ConfigMigrateV1.isV1({ references: {} })).toBe(false)
    }),
  )

  it.effect("migrates arbitrary v1 configuration into valid v2 configuration", () =>
    Effect.sync(() => {
      FastCheck.assert(
        FastCheck.property(Schema.toArbitrary(ConfigV1.Info), (info) => {
          Schema.decodeUnknownSync(Config.Info)(ConfigMigrateV1.migrate(info), { errors: "all" })
        }),
        { numRuns: 100 },
      )
    }),
    30_000,
  )

  it.effect("migrates partial model capabilities and decoded inline MCP optional fields", () =>
    Effect.sync(() => {
      const legacy = Schema.decodeUnknownSync(ConfigV1.Info)({
        agent: { inspect: { mcpServers: [{ docs: { type: "sse", url: "https://mcp.example.test" } }] } },
        provider: { local: { models: { partial: { tool_call: false } } } },
      })
      const migrated = Schema.decodeUnknownSync(Config.Info)(ConfigMigrateV1.migrate(legacy))
      expect(migrated.agents?.inspect?.mcpServers).toMatchObject([{ docs: { type: "sse", url: "https://mcp.example.test" } }])
      expect(migrated.providers?.local?.models?.partial?.capabilities?.tools).toBe(false)
      expect(migrated.providers?.local?.models?.partial?.capabilities?.reasoning).toBeUndefined()
    }),
  )

  it.effect("migrates v1 provider setup options into AISDK settings", () =>
    Effect.sync(() => {
      const migrated = ConfigMigrateV1.migrate({
        provider: {
          bedrock: {
            npm: "@ai-sdk/amazon-bedrock",
            options: {
              headers: { "x-test": "1" },
              body: { trace: true },
              region: "us-east-1",
              profile: "dev",
            },
          },
        },
      })

      expect(migrated.providers?.bedrock?.api).toEqual({
        type: "aisdk",
        package: "@ai-sdk/amazon-bedrock",
        settings: { region: "us-east-1", profile: "dev" },
      })
      expect(migrated.providers?.bedrock?.request).toEqual({
        headers: { "x-test": "1" },
        body: { trace: true },
      })
    }),
  )

  it.effect("migrates Claude MCP transport, dynamic headers, OAuth metadata, and WebSocket fields", () =>
    Effect.sync(() => {
      expect(
        ConfigMigrateV1.migrate({
          mcp: {
            remote: {
              type: "remote",
              transport: "sse",
              url: "https://mcp.example.test/sse",
              headers: { "X-Static": "value" },
              headersHelper: "helper-command",
              oauth: {
                clientId: "client",
                callbackPort: 3210,
                authServerMetadataUrl: "https://auth.example.test/.well-known/oauth-authorization-server",
              },
            },
            socket: {
              type: "websocket",
              url: "wss://mcp.example.test/ws",
              headers: { "X-Static": "value" },
              headersHelper: "helper-command",
            },
          },
        }).mcp?.servers,
      ).toEqual({
        remote: {
          type: "remote",
          transport: "sse",
          url: "https://mcp.example.test/sse",
          headers: { "X-Static": "value" },
          headers_helper: "helper-command",
          oauth: {
            client_id: "client",
            client_secret: undefined,
            scope: undefined,
            callback_port: 3210,
            redirect_uri: undefined,
            auth_server_metadata_url: "https://auth.example.test/.well-known/oauth-authorization-server",
          },
          disabled: undefined,
          timeout: undefined,
        },
        socket: {
          type: "websocket",
          url: "wss://mcp.example.test/ws",
          headers: { "X-Static": "value" },
          headers_helper: "helper-command",
          disabled: undefined,
          timeout: undefined,
        },
      })
    }),
  )

  it.effect("migrates v1 command configuration", () =>
    Effect.sync(() => {
      expect(
        ConfigMigrateV1.migrate({
          command: {
            review: {
              template: "Review changes",
              description: "Review code",
              agent: "reviewer",
              model: "anthropic/claude",
              variant: "high",
              subtask: true,
            },
          },
        }).commands,
      ).toEqual({
        review: {
          template: "Review changes",
          description: "Review code",
          agent: "reviewer",
          model: "anthropic/claude",
          variant: "high",
          subtask: true,
        },
      })
    }),
  )

  it.live("returns an empty configuration when directory files do not exist", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const config = yield* Config.Service
          const entries = yield* config.entries()

          expect(entries).toEqual([
            new Config.Directory({ type: "directory", path: AbsolutePath.make(path.join(tmp.path, "global")) }),
          ])
        }).pipe(Effect.provide(testLayer(tmp.path))),
      ),
    ),
  )

  it.live("loads stodex JSON and JSONC files from lowest to highest priority", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Promise.all([
              fs.writeFile(
                path.join(tmp.path, "stodex.json"),
                JSON.stringify({ $schema: "base", providers: { base: provider } }),
              ),
              fs.writeFile(
                path.join(tmp.path, "stodex.jsonc"),
                `{
                  // Later global files override scalar fields while retaining providers.
                  "$schema": "last",
                  "providers": { "last": ${JSON.stringify(provider)} },
                }`,
              ),
            ]),
          )
          return yield* Effect.gen(function* () {
            const config = yield* Config.Service
            const documents = (yield* config.entries()).filter((entry) => entry.type === "document")

            expect(documents).toHaveLength(2)
            expect(documents.map((document) => document.type)).toEqual(["document", "document"])
            expect(documents.map((document) => document.info.$schema)).toEqual(["base", "last"])
            expect(documents[0]).toBeInstanceOf(Config.Document)
            expect(documents[0]?.path).toBe(path.join(tmp.path, "stodex.json"))
            expect(documents[1]?.info.providers?.last).toBeInstanceOf(ConfigProvider.Info)

            yield* Effect.promise(() =>
              fs.writeFile(path.join(tmp.path, "stodex.jsonc"), JSON.stringify({ $schema: "changed" })),
            )
            expect(
              (yield* config.entries())
                .filter((entry) => entry.type === "document")
                .map((document) => document.info.$schema),
            ).toEqual(["base", "last"])
          }).pipe(Effect.provide(testLayer(tmp.path)))
        }),
      ),
    ),
  )

  it.live("does not load legacy config.json files", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            fs.writeFile(path.join(tmp.path, "config.json"), JSON.stringify({ $schema: "legacy" })),
          )

          return yield* Effect.gen(function* () {
            const config = yield* Config.Service
            const documents = (yield* config.entries()).filter((entry) => entry.type === "document")

            expect(documents).toHaveLength(0)
          }).pipe(Effect.provide(testLayer(tmp.path)))
        }),
      ),
    ),
  )

  it.live("accepts $schema metadata without writing it into config files", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const file = path.join(tmp.path, "stodex.json")
          const contents = JSON.stringify({
            shell: "/bin/zsh",
            experimental: { policies: [{ effect: "deny", action: "provider.use", resource: "openai" }] },
            providers: { local: provider },
          })
          yield* Effect.promise(() => fs.writeFile(file, contents))

          return yield* Effect.gen(function* () {
            const config = yield* Config.Service
            const documents = (yield* config.entries()).filter((entry) => entry.type === "document")

            expect(documents[0]?.info.$schema).toBeUndefined()
            expect(documents[0]?.info.shell).toBe("/bin/zsh")
            expect(documents[0]?.info.experimental?.policies?.[0]).toEqual({
              effect: "deny",
              action: "provider.use",
              resource: "openai",
            })
            expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe(contents)
          }).pipe(Effect.provide(testLayer(tmp.path)))
        }),
      ),
    ),
  )

  it.live("loads supported scalar and resource configuration", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            fs.writeFile(
              path.join(tmp.path, "stodex.json"),
              JSON.stringify({
                shell: "/bin/bash",
                model: "anthropic/claude",
                default_agent: "reviewer",
                autoupdate: "notify",
                share: "disabled",
                enterprise: { url: "https://share.example.com" },
                username: "test-user",
                permissions: [
                  { action: "bash", resource: "*", effect: "ask" },
                  { action: "bash", resource: "git status", effect: "allow" },
                ],
                agents: {
                  reviewer: {
                    model: "openrouter/openai/gpt-5",
                    variant: "high",
                    request: {
                      headers: { "x-agent": "reviewer" },
                      body: { reasoningEffort: "high" },
                    },
                    description: "Review changes for correctness",
                    system: "Find regressions.",
                    mode: "subagent",
                    hidden: false,
                    color: "warning",
                    steps: 12,
                    disabled: false,
                    permissions: [{ action: "edit", resource: "*", effect: "deny" }],
                  },
                },
                snapshots: false,
                watcher: { ignore: ["node_modules/**", "dist/**", ".git"] },
                formatter: {
                  prettier: { disabled: true },
                  custom: { command: ["custom-fmt", "$FILE"], extensions: [".foo"] },
                },
                lsp: { typescript: { disabled: true }, custom: { command: ["custom-lsp"], extensions: [".foo"] } },
                attachments: {
                  image: { auto_resize: false, max_width: 1200, max_height: 900, max_base64_bytes: 1048576 },
                },
                tool_output: { max_lines: 1000, max_bytes: 32768 },
                mcp: {
                  timeout: { startup: 5000, request: 60000 },
                  servers: {
                    local: {
                      type: "local",
                      command: ["node", "./mcp/server.js"],
                      environment: { API_KEY: "secret" },
                      disabled: false,
                      timeout: { request: 10000 },
                    },
                    remote: {
                      type: "remote",
                      url: "https://mcp.example.com/mcp",
                      headers: { Authorization: "Bearer token" },
                      oauth: { client_id: "client", scope: "read write", callback_port: 19876 },
                      disabled: true,
                      timeout: { startup: 15000 },
                    },
                  },
                },
                compaction: {
                  auto: true,
                  prune: false,
                  keep: { tokens: 2000 },
                  buffer: 10000,
                },
                skills: ["./skills", "~/shared-skills", "https://example.com/.well-known/skills/"],
                instructions: ["CONTRIBUTING.md", ".cursor/rules/*.md", "https://example.com/shared-rules.md"],
                references: {
                  local: { path: "../library" },
                  sdk: { repository: "github.com/example/sdk", branch: "main" },
                  shorthand: "github.com/example/docs",
                },
                plugins: [
                  "stodex-helicone-session",
                  { package: "@my-org/audit-plugin", options: { endpoint: "https://audit.example.com" } },
                ],
              }),
            ),
          )

          return yield* Effect.gen(function* () {
            const config = yield* Config.Service
            const documents = (yield* config.entries()).filter((entry) => entry.type === "document")

            expect(documents).toHaveLength(1)
            expect(documents[0]?.info.shell).toBe("/bin/bash")
            expect(documents[0]?.info.model).toBe("anthropic/claude")
            expect(documents[0]?.info.default_agent).toBe("reviewer")
            expect(documents[0]?.info.autoupdate).toBe("notify")
            expect(documents[0]?.info.share).toBe("disabled")
            expect(documents[0]?.info.enterprise).toEqual({ url: "https://share.example.com" })
            expect(documents[0]?.info.username).toBe("test-user")
            expect(documents[0]?.info.permissions).toEqual([
              { action: "bash", resource: "*", effect: "ask" },
              { action: "bash", resource: "git status", effect: "allow" },
            ])
            const reviewer = documents[0]?.info.agents?.reviewer
            expect(reviewer?.model).toBe("openrouter/openai/gpt-5")
            expect(reviewer?.variant).toBe("high")
            expect(reviewer?.request).toEqual({
              headers: { "x-agent": "reviewer" },
              body: { reasoningEffort: "high" },
            })
            expect(reviewer?.description).toBe("Review changes for correctness")
            expect(reviewer?.system).toBe("Find regressions.")
            expect(reviewer?.mode).toBe("subagent")
            expect(reviewer?.hidden).toBe(false)
            expect(reviewer?.color).toBe("warning")
            expect(reviewer?.steps).toBe(12)
            expect(reviewer?.disabled).toBe(false)
            expect(reviewer?.permissions).toEqual([{ action: "edit", resource: "*", effect: "deny" }])
            expect(documents[0]?.info.snapshots).toBe(false)
            expect(documents[0]?.info.watcher).toEqual({ ignore: ["node_modules/**", "dist/**", ".git"] })
            expect(documents[0]?.info.formatter).toEqual({
              prettier: { disabled: true },
              custom: { command: ["custom-fmt", "$FILE"], extensions: [".foo"] },
            })
            expect(documents[0]?.info.lsp).toEqual({
              typescript: { disabled: true },
              custom: { command: ["custom-lsp"], extensions: [".foo"] },
            })
            expect(documents[0]?.info.attachments).toEqual({
              image: { auto_resize: false, max_width: 1200, max_height: 900, max_base64_bytes: 1048576 },
            })
            expect(documents[0]?.info.tool_output).toEqual({ max_lines: 1000, max_bytes: 32768 })
            expect(documents[0]?.info.mcp).toEqual({
              timeout: { startup: 5000, request: 60000 },
              servers: {
                local: {
                  type: "local",
                  command: ["node", "./mcp/server.js"],
                  environment: { API_KEY: "secret" },
                  disabled: false,
                  timeout: { request: 10000 },
                },
                remote: {
                  type: "remote",
                  url: "https://mcp.example.com/mcp",
                  headers: { Authorization: "Bearer token" },
                  oauth: { client_id: "client", scope: "read write", callback_port: 19876 },
                  disabled: true,
                  timeout: { startup: 15000 },
                },
              },
            })
            expect(documents[0]?.info.compaction).toEqual({
              auto: true,
              prune: false,
              keep: { tokens: 2000 },
              buffer: 10000,
            })
            expect(documents[0]?.info.skills).toEqual([
              "./skills",
              "~/shared-skills",
              "https://example.com/.well-known/skills/",
            ])
            expect(documents[0]?.info.instructions).toEqual([
              "CONTRIBUTING.md",
              ".cursor/rules/*.md",
              "https://example.com/shared-rules.md",
            ])
            expect(documents[0]?.info.references).toEqual({
              local: { path: "../library" },
              sdk: { repository: "github.com/example/sdk", branch: "main" },
              shorthand: "github.com/example/docs",
            })
            expect(documents[0]?.info.plugins).toEqual([
              "stodex-helicone-session",
              { package: "@my-org/audit-plugin", options: { endpoint: "https://audit.example.com" } },
            ])
          }).pipe(Effect.provide(testLayer(tmp.path)))
        }),
      ),
    ),
  )

  it.live("migrates the deprecated reference key into references", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            fs.writeFile(
              path.join(tmp.path, "stodex.json"),
              JSON.stringify({
                reference: {
                  local: { path: "../library" },
                  sdk: { repository: "github.com/example/sdk", branch: "main" },
                  shorthand: "github.com/example/docs",
                },
              }),
            ),
          )

          return yield* Effect.gen(function* () {
            const config = yield* Config.Service
            const documents = (yield* config.entries()).filter((entry) => entry.type === "document")

            expect(documents).toHaveLength(1)
            expect(documents[0]?.info.references).toEqual({
              local: { path: "../library" },
              sdk: { repository: "github.com/example/sdk", branch: "main" },
              shorthand: "github.com/example/docs",
            })
          }).pipe(Effect.provide(testLayer(tmp.path)))
        }),
      ),
    ),
  )

  it.live("migrates v1 configuration when a v1-only key is present", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            fs.writeFile(
              path.join(tmp.path, "stodex.json"),
              JSON.stringify({
                shell: "/bin/zsh",
                default_agent: "reviewer",
                snapshot: false,
                autoshare: true,
                permission: {
                  bash: "ask",
                  edit: { "*.md": "allow", "*": "deny" },
                  question: "deny",
                },
                agent: {
                  reviewer: {
                    prompt: "Review changes.",
                    disable: true,
                    temperature: 0.2,
                    permission: { read: "allow" },
                  },
                },
                plugin: [
                  "stodex-helicone-session",
                  ["@my-org/audit-plugin", { endpoint: "https://audit.example.com" }],
                ],
                skills: { paths: ["./skills"], urls: ["https://example.com/.well-known/skills/"] },
                references: {
                  docs: { path: "../docs", description: "Use for product documentation", hidden: true },
                },
                attachment: { image: { auto_resize: false, max_width: 1200 } },
                provider: {
                  custom: {
                    options: { apiKey: "secret" },
                    models: {
                      model: {
                        options: { reasoningEffort: "high" },
                        variants: { fast: { temperature: 0.2 } },
                      },
                    },
                  },
                  openai: {
                    npm: "@ai-sdk/openai",
                    options: { apiKey: "secret", organization: "org" },
                    models: {
                      model: {
                        options: { temperature: 0.3, reasoningEffort: "high", serviceTier: "priority" },
                        variants: { high: { reasoningEffort: "high", reasoningSummary: "auto" } },
                      },
                    },
                  },
                  anthropic: {
                    npm: "@ai-sdk/anthropic",
                    models: {
                      model: {
                        options: {
                          effort: "high",
                          taskBudget: 4096,
                          metadata: { userId: "user-1" },
                        },
                      },
                    },
                  },
                },
                compaction: { auto: true, tail_turns: 3, preserve_recent_tokens: 2000, reserved: 10000 },
                experimental: { mcp_timeout: 5000 },
                mcp: {
                  local: { type: "local", command: ["node", "server.js"], enabled: false, timeout: 10000 },
                  remote: {
                    type: "remote",
                    url: "https://mcp.example.com",
                    oauth: { clientId: "client", callbackPort: 19876 },
                    timeout: 20000,
                  },
                },
              }),
            ),
          )

          return yield* Effect.gen(function* () {
            const config = yield* Config.Service
            const documents = (yield* config.entries()).filter((entry) => entry.type === "document")

            expect(documents).toHaveLength(1)
            expect(documents[0]?.info).toBeInstanceOf(Config.Info)
            expect(documents[0]?.info.shell).toBe("/bin/zsh")
            expect(documents[0]?.info.default_agent).toBe("reviewer")
            expect(documents[0]?.info.snapshots).toBe(false)
            expect(documents[0]?.info.share).toBe("auto")
            expect(documents[0]?.info.permissions).toEqual([
              { action: "bash", resource: "*", effect: "ask" },
              { action: "edit", resource: "*.md", effect: "allow" },
              { action: "edit", resource: "*", effect: "deny" },
              { action: "question", resource: "*", effect: "deny" },
            ])
            expect(documents[0]?.info.agents?.reviewer).toMatchObject({
              system: "Review changes.",
              disabled: true,
              request: { body: { temperature: 0.2 } },
              permissions: [{ action: "read", resource: "*", effect: "allow" }],
            })
            expect(documents[0]?.info.plugins).toEqual([
              "stodex-helicone-session",
              { package: "@my-org/audit-plugin", options: { endpoint: "https://audit.example.com" } },
            ])
            expect(documents[0]?.info.skills).toEqual(["./skills", "https://example.com/.well-known/skills/"])
            expect(documents[0]?.info.references).toEqual({
              docs: { path: "../docs", description: "Use for product documentation", hidden: true },
            })
            expect(documents[0]?.info.attachments).toEqual({ image: { auto_resize: false, max_width: 1200 } })
            expect(documents[0]?.info.providers?.custom).toMatchObject({
              request: { body: { apiKey: "secret" } },
              models: {
                model: {
                  request: { body: { reasoningEffort: "high" } },
                  variants: [{ id: "fast", body: { temperature: 0.2 } }],
                },
              },
            })
            expect(documents[0]?.info.providers?.openai).toMatchObject({
              api: { settings: {} },
              request: { headers: { Authorization: "Bearer secret", "OpenAI-Organization": "org" } },
              models: {
                model: {
                  request: {
                    body: { temperature: 0.3, reasoning: { effort: "high" }, service_tier: "priority" },
                  },
                  variants: [{ id: "high", body: { reasoning: { effort: "high", summary: "auto" } } }],
                },
              },
            })
            expect(documents[0]?.info.providers?.anthropic).toMatchObject({
              models: {
                model: {
                  request: {
                    body: {
                      output_config: { effort: "high", task_budget: 4096 },
                      metadata: { user_id: "user-1" },
                    },
                  },
                },
              },
            })
            expect(documents[0]?.info.compaction).toEqual({
              auto: true,
              prune: undefined,
              keep: { tokens: 2000 },
              buffer: 10000,
            })
            expect(documents[0]?.info.mcp).toMatchObject({
              timeout: { request: 5000 },
              servers: {
                local: {
                  type: "local",
                  command: ["node", "server.js"],
                  disabled: true,
                  timeout: { request: 10000 },
                },
                remote: {
                  type: "remote",
                  url: "https://mcp.example.com",
                  oauth: { client_id: "client", callback_port: 19876 },
                  timeout: { request: 20000 },
                },
              },
            })
          }).pipe(Effect.provide(testLayer(tmp.path)))
        }),
      ),
    ),
  )

  it.live("ignores an invalid file while loading valid config values", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Promise.all([
              fs.writeFile(path.join(tmp.path, "stodex.json"), JSON.stringify({ $schema: "base" })),
              fs.writeFile(path.join(tmp.path, "stodex.jsonc"), "{ invalid"),
            ]),
          )
          return yield* Effect.gen(function* () {
            const config = yield* Config.Service
            const documents = (yield* config.entries()).filter((entry) => entry.type === "document")

            expect(documents.map((document) => document.info.$schema)).toEqual(["base"])
          }).pipe(Effect.provide(testLayer(tmp.path)))
        }),
      ),
    ),
  )

  it.live("loads policy statements in reverse config order", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) => {
        const global = path.join(tmp.path, "global")
        return Effect.gen(function* () {
          yield* Effect.promise(async () => {
            await fs.mkdir(global, { recursive: true })
            await fs.writeFile(
              path.join(global, "stodex.json"),
              JSON.stringify({
                experimental: { policies: [{ effect: "deny", action: "provider.use", resource: "openai" }] },
              }),
            )
            await fs.writeFile(
              path.join(tmp.path, "stodex.json"),
              JSON.stringify({
                experimental: { policies: [{ effect: "allow", action: "provider.use", resource: "openai" }] },
              }),
            )
          })

          return yield* Effect.gen(function* () {
            const policy = yield* Policy.Service

            expect(yield* policy.evaluate("provider.use", "openai", "allow")).toBe("deny")
          }).pipe(Effect.provide(testLayer(tmp.path, global)))
        })
      }),
    ),
  )

  it.live("loads global, ancestor, and .stodex configuration up to the project boundary", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) => {
        const global = path.join(tmp.path, "global")
        const root = path.join(tmp.path, "repo")
        const parent = path.join(root, "packages")
        const directory = path.join(parent, "app")
        return Effect.gen(function* () {
          yield* Effect.promise(async () => {
            await fs.mkdir(global, { recursive: true })
            await fs.mkdir(directory, { recursive: true })
            await fs.mkdir(path.join(root, ".stodex"), { recursive: true })
            await fs.mkdir(path.join(directory, ".stodex"), { recursive: true })
            await Promise.all([
              fs.writeFile(path.join(tmp.path, "stodex.json"), JSON.stringify({ $schema: "outside" })),
              fs.writeFile(path.join(global, "stodex.json"), JSON.stringify({ $schema: "global" })),
              fs.writeFile(path.join(root, "stodex.json"), JSON.stringify({ $schema: "root" })),
              fs.writeFile(path.join(parent, "stodex.jsonc"), JSON.stringify({ $schema: "parent" })),
              fs.writeFile(path.join(directory, "stodex.json"), JSON.stringify({ $schema: "directory" })),
              fs.writeFile(path.join(root, ".stodex", "stodex.json"), JSON.stringify({ $schema: "root-dot" })),
              fs.writeFile(
                path.join(directory, ".stodex", "stodex.jsonc"),
                JSON.stringify({ $schema: "directory-dot" }),
              ),
            ])
          })

          return yield* Effect.gen(function* () {
            const config = yield* Config.Service
            const entries = yield* config.entries()
            const documents = entries.filter((entry) => entry.type === "document")

            expect(entries.filter((entry) => entry.type === "directory").map((entry) => entry.path)).toEqual([
              AbsolutePath.make(global),
              AbsolutePath.make(path.join(root, ".stodex")),
              AbsolutePath.make(path.join(directory, ".stodex")),
            ])
            expect(documents.map((document) => document.info.$schema)).toEqual([
              "global",
              "root",
              "parent",
              "directory",
              "root-dot",
              "directory-dot",
            ])
            expect(entries.map((entry) => (entry.type === "document" ? entry.info.$schema : entry.path))).toEqual([
              "global",
              AbsolutePath.make(global),
              "root",
              "parent",
              "directory",
              "root-dot",
              AbsolutePath.make(path.join(root, ".stodex")),
              "directory-dot",
              AbsolutePath.make(path.join(directory, ".stodex")),
            ])
          }).pipe(
            Effect.provide(
              testLayer(directory, global, root, {
                type: "git",
                store: AbsolutePath.make(path.join(root, ".git")),
              }),
            ),
          )
        })
      }),
    ),
  )

  it.live("filters V2 configuration to Claude --setting-sources before location startup", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) => {
        const global = path.join(tmp.path, "global")
        const root = path.join(tmp.path, "repo")
        const local = path.join(root, ".stodex")
        return Effect.acquireUseRelease(
          Effect.sync(() => {
            const original = process.env.STODEX_CLAUDE_SETTING_SOURCES
            process.env.STODEX_CLAUDE_SETTING_SOURCES = JSON.stringify(["projectSettings"])
            return original
          }),
          () =>
            Effect.gen(function* () {
              yield* Effect.promise(async () => {
                await fs.mkdir(global, { recursive: true })
                await fs.mkdir(local, { recursive: true })
                await Promise.all([
                  fs.writeFile(path.join(global, "stodex.json"), JSON.stringify({ $schema: "user-source" })),
                  fs.writeFile(path.join(root, "stodex.json"), JSON.stringify({ $schema: "project-source" })),
                  fs.writeFile(path.join(local, "stodex.json"), JSON.stringify({ $schema: "local-source" })),
                ])
              })

              return yield* Effect.gen(function* () {
                const config = yield* Config.Service
                expect(
                  (yield* config.entries())
                    .filter((entry) => entry.type === "document")
                    .map((entry) => entry.info.$schema),
                ).toEqual(["project-source"])
              }).pipe(
                Effect.provide(
                  testLayer(root, global, root, {
                    type: "git",
                    store: AbsolutePath.make(path.join(root, ".git")),
                  }),
                ),
              )
            }),
          (original) =>
            Effect.sync(() => {
              if (original === undefined) {
                delete process.env.STODEX_CLAUDE_SETTING_SOURCES
                return
              }
              process.env.STODEX_CLAUDE_SETTING_SOURCES = original
            }),
        )
      }),
    ),
  )

})


it.effect("preserves recap preferences through legacy and current config schemas", () => Effect.gen(function* () {
  const legacy = yield* Schema.decodeUnknownEffect(ConfigV1.Info)({ showRecaps: false, showTurnDuration: false })
  const current = yield* Schema.decodeUnknownEffect(Config.Info)(ConfigMigrateV1.migrate(legacy))
  expect(current.showRecaps).toBe(false)
  expect(current.showTurnDuration).toBe(false)
}))
