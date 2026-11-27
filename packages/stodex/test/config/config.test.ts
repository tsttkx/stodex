import { test, expect, describe, afterEach, beforeEach, spyOn } from "bun:test"
import { ConfigV1 } from "@stodex-ai/core/v1/config/config"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { httpClient } from "@stodex-ai/core/effect/app-node-platform"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option } from "effect"
import { NamedError } from "@stodex-ai/core/util/error"
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/unstable/http"
import { Config } from "@/config/config"
import { ConfigManaged } from "@/config/managed"
import { ConfigParse } from "../../src/config/parse"
import { Npm } from "@stodex-ai/core/npm"

import { InstanceRef } from "../../src/effect/instance-ref"
import { InstanceState } from "../../src/effect/instance-state"
import type { InstanceContext } from "../../src/project/instance-context"
import { Auth } from "../../src/auth"
import { Account } from "../../src/account/account"
import { AccessToken, AccountID, OrgID } from "../../src/account/schema"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Glob } from "@stodex-ai/core/util/glob"
import { Env } from "../../src/env"
import {
  provideTmpdirInstance,
  TestInstance,
  tmpdir,
  tmpdirScoped,
  withTestInstance,
  provideInstanceEffect,
  testInstanceStoreLayer,
  withTmpdirInstance,
} from "../fixture/fixture"
import { InstanceRuntime } from "@/project/instance-runtime"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { testEffect } from "../lib/effect"
import path from "path"
import fs from "fs/promises"
import os from "os"
import { pathToFileURL } from "url"
import { Global } from "@stodex-ai/core/global"
import { ProjectV2 } from "@stodex-ai/core/project"
import { Filesystem } from "@/util/filesystem"
import { ConfigPlugin } from "@/config/plugin"
import { ConfigPluginV1 } from "@stodex-ai/core/v1/config/plugin"
import { AccountTest } from "../fake/account"
import { AuthTest } from "../fake/auth"
import { NpmTest } from "../fake/npm"

const unexpectedHttp = HttpClient.make((request) =>
  Effect.die(`unexpected http request: ${request.method} ${request.url}`),
)

const json = (request: Parameters<typeof HttpClientResponse.fromWeb>[0], body: unknown, status = 200) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  )

const wellKnownAuth = (url: string) =>
  Layer.mock(Auth.Service)({
    all: () =>
      Effect.succeed({
        [url]: new Auth.WellKnown({ type: "wellknown", key: "TEST_TOKEN", token: "test-token" }),
      }),
  })

function remoteConfigClient(input: {
  wellKnown: unknown
  remote?: unknown
  remoteHtml?: string
  seen: { wellKnown?: string; remote?: string; authorization?: string }
}) {
  return HttpClient.make((request) => {
    if (request.url.includes(".well-known/stodex")) {
      input.seen.wellKnown = request.url
      return Effect.succeed(json(request, input.wellKnown))
    }
    if (request.url.includes("config.example.com") && (input.remote !== undefined || input.remoteHtml !== undefined)) {
      input.seen.remote = request.url
      input.seen.authorization = request.headers.authorization
      if (input.remoteHtml !== undefined) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(input.remoteHtml, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
          ),
        )
      }
      return Effect.succeed(json(request, input.remote))
    }
    return Effect.succeed(json(request, {}, 404))
  })
}

const configLayer = (
  options: {
    auth?: Layer.Layer<Auth.Service>
    account?: Layer.Layer<Account.Service>
    client?: HttpClient.HttpClient
    npm?: Layer.Layer<Npm.Service>
  } = {},
) =>
  LayerNode.compile(LayerNode.group([Config.node, FSUtil.node, Env.node, CrossSpawnSpawner.node]), [
    [Auth.node, options.auth ?? AuthTest.empty],
    [Account.node, options.account ?? AccountTest.empty],
    [Npm.node, options.npm ?? NpmTest.noop],
    [httpClient, Layer.succeed(HttpClient.HttpClient, options.client ?? unexpectedHttp)],
  ])

const layer = configLayer()

const it = testEffect(layer)
const configIt = (options?: Parameters<typeof configLayer>[0]) => testEffect(configLayer(options))

const schemaConfig = (config: object) => ({ $schema: "https://example.test/stodex.schema.json", ...config })

const provideCurrentInstance = <A, E, R>(effect: Effect.Effect<A, E, R>, ctx: InstanceContext) =>
  effect.pipe(Effect.provideService(InstanceRef, ctx))

const load = (ctx: InstanceContext) =>
  Effect.runPromise(
    Config.Service.use((svc) => provideCurrentInstance(svc.get(), ctx)).pipe(Effect.scoped, Effect.provide(layer)),
  )
const clearEffect = (wait = false) =>
  Config.use
    .invalidate()
    .pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.andThen(wait ? Effect.promise(() => InstanceRuntime.disposeAllInstances()) : Effect.void),
    )
const clear = (wait = false) => Effect.runPromise(clearEffect(wait))
// Get managed config directory from environment (set in preload.ts)
const managedConfigDir = process.env.STODEX_TEST_MANAGED_CONFIG_DIR!
const originalTestToken = process.env.TEST_TOKEN
const originalConsoleToken = process.env.STODEX_CONSOLE_TOKEN

beforeEach(async () => {
  await clear(true)
})

afterEach(async () => {
  await fs.rm(managedConfigDir, { force: true, recursive: true }).catch(() => {})
  if (originalTestToken === undefined) delete process.env.TEST_TOKEN
  else process.env.TEST_TOKEN = originalTestToken
  if (originalConsoleToken === undefined) delete process.env.STODEX_CONSOLE_TOKEN
  else process.env.STODEX_CONSOLE_TOKEN = originalConsoleToken
  await clear(true)
})

const writeManagedSettingsEffect = (settings: object, filename?: string) =>
  FSUtil.use.writeWithDirs(path.join(managedConfigDir, filename ?? "stodex.json"), JSON.stringify(settings))

async function writeConfig(dir: string, config: object, name = "stodex.json") {
  await Filesystem.write(path.join(dir, name), JSON.stringify(config))
}

const writeConfigEffect = (dir: string, config: object, name = "stodex.json") =>
  FSUtil.use.writeWithDirs(path.join(dir, name), JSON.stringify(config))

const withInstanceDir = <A, E, R>(dir: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(TestInstance, { directory: dir }),
    provideInstanceEffect(dir),
    Effect.provide(testInstanceStoreLayer),
    Effect.provide(LayerNode.compile(CrossSpawnSpawner.node)),
  )

const withGlobalConfigDir = <A, E, R>(dir: string, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const previous = Global.Path.config
      ;(Global.Path as { config: string }).config = dir
      yield* clearEffect(true)
      return previous
    }),
    () => effect,
    (previous) =>
      Effect.gen(function* () {
        ;(Global.Path as { config: string }).config = previous
        yield* clearEffect(true)
      }),
  )

const withGlobalConfig = <A, E, R>(
  input: { config?: object; name?: string },
  fn: (input: { dir: string }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    if (input.config) yield* writeConfigEffect(dir, schemaConfig(input.config), input.name)
    return yield* withGlobalConfigDir(dir, fn({ dir }))
  })

const withConfigTree = <A, E, R>(
  input: { global?: object; project?: object; local?: object },
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const root = yield* tmpdirScoped()
    const global = yield* tmpdirScoped()
    const directory = path.join(root, "project")
    yield* Effect.all(
      [
        input.global ? writeConfigEffect(global, schemaConfig(input.global)) : undefined,
        input.project ? writeConfigEffect(directory, schemaConfig(input.project)) : undefined,
        input.local ? writeConfigEffect(path.join(directory, ".stodex"), schemaConfig(input.local)) : undefined,
      ].filter((effect): effect is Effect.Effect<void, FSUtil.Error, FSUtil.Service> => effect !== undefined),
      { concurrency: "unbounded" },
    )
    return yield* withGlobalConfigDir(global, withInstanceDir(directory, effect))
  })

const wellKnown = (input: {
  authUrl?: string
  config?: unknown
  remoteConfig?: { url: string; headers?: Record<string, string> }
  remote?: unknown
  remoteHtml?: string
  wellKnown?: unknown
}) => {
  const seen: { wellKnown?: string; remote?: string; authorization?: string } = {}
  const client = remoteConfigClient({
    seen,
    wellKnown: input.wellKnown ?? {
      ...(input.config !== undefined ? { config: input.config } : {}),
      ...(input.remoteConfig !== undefined ? { remote_config: input.remoteConfig } : {}),
    },
    remote: input.remote,
    remoteHtml: input.remoteHtml,
  })
  return {
    seen,
    it: configIt({ auth: wellKnownAuth(input.authUrl ?? "https://example.com"), client }),
  }
}

function withProcessEnv<A, E, R>(key: string, value: string | undefined, effect: Effect.Effect<A, E, R>) {
  return withProcessEnvs({ [key]: value }, effect)
}

function withProcessEnvs<A, E, R>(entries: Record<string, string | undefined>, effect: Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const originals: Record<string, string | undefined> = {}
      for (const [key, value] of Object.entries(entries)) {
        originals[key] = process.env[key]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      return originals
    }),
    () => effect,
    (originals) =>
      Effect.sync(() => {
        for (const [key, original] of Object.entries(originals)) {
          if (original !== undefined) process.env[key] = original
          else delete process.env[key]
        }
      }),
  )
}

async function check(map: (dir: string) => string) {
  if (process.platform !== "win32") return
  await using globalTmp = await tmpdir()
  await using tmp = await tmpdir({ git: true, config: { snapshot: true } })
  const prev = Global.Path.config
  ;(Global.Path as { config: string }).config = globalTmp.path
  await clear()
  try {
    await writeConfig(globalTmp.path, {
      $schema: "https://example.test/stodex.schema.json",
      snapshot: false,
    })
    await withTestInstance({
      directory: map(tmp.path),
      fn: async (ctx) => {
        const cfg = await load(ctx)
        expect(cfg.snapshot).toBe(true)
        expect(ctx.directory).toBe(Filesystem.resolve(tmp.path))
        expect(ctx.project.id).not.toBe(ProjectV2.ID.global)
      },
    })
  } finally {
    await InstanceRuntime.disposeAllInstances()
    ;(Global.Path as { config: string }).config = prev
    await clear()
  }
}

it.instance("loads config with defaults when no files exist", () =>
  Effect.gen(function* () {
    const config = yield* Config.use.get()
    expect(config.username).toBeDefined()
  }),
)

it.instance("falls back to generic username when system user info is unavailable", () =>
  Effect.gen(function* () {
    const userInfo = spyOn(os, "userInfo").mockImplementation(() => {
      throw Object.assign(new Error("missing passwd entry"), { code: "ENOENT" })
    })
    try {
      const config = yield* Config.use.get()
      expect(config.username).toBe("user")
    } finally {
      userInfo.mockRestore()
    }
  }),
)

it.effect("creates a Stodex global config without an upstream schema", () =>
  withGlobalConfig({}, ({ dir }) =>
    Effect.gen(function* () {
      yield* Config.use.get().pipe(provideInstanceEffect(dir))

      const content = yield* FSUtil.use.readFileString(path.join(dir, "stodex.jsonc"))
      expect(JSON.parse(content)).toEqual({})
    }).pipe(Effect.provide(testInstanceStoreLayer), Effect.provide(LayerNode.compile(CrossSpawnSpawner.node))),
  ),
)

it.effect("does not create global config when STODEX_CONFIG_DIR is set", () =>
  Effect.gen(function* () {
    const custom = yield* tmpdirScoped()
    yield* withGlobalConfig({}, ({ dir }) =>
      withProcessEnv(
        "STODEX_CONFIG_DIR",
        custom,
        Effect.gen(function* () {
          yield* Config.use.get().pipe(provideInstanceEffect(dir))

          expect(yield* FSUtil.use.existsSafe(path.join(dir, "stodex.jsonc"))).toBe(false)
        }).pipe(Effect.provide(testInstanceStoreLayer), Effect.provide(LayerNode.compile(CrossSpawnSpawner.node))),
      ),
    )
  }),
)

it.instance(
  "loads JSON config file",
  Effect.gen(function* () {
    const config = yield* Config.use.get()
    expect(config.model).toBe("test/model")
    expect(config.username).toBe("testuser")
  }),
  { config: { model: "test/model", username: "testuser" } },
)

it.instance(
  "loads shell config field",
  Effect.gen(function* () {
    const config = yield* Config.use.get()
    expect(config.shell).toBe("bash")
  }),
  { config: { shell: "bash" } },
)

it.instance("updates config and preserves empty shell sentinel", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(
      path.join(test.directory, ".stodex"),
      { $schema: "https://example.test/stodex.schema.json", shell: "bash" },
      "stodex.json",
    )

    yield* Config.Service.use((svc) => svc.update(ConfigParse.schema(ConfigV1.Info, { shell: "" }, "test:config")))

    const writtenConfig = yield* FSUtil.use.readJson(path.join(test.directory, ".stodex", "stodex.json"))
    expect(writtenConfig).toMatchObject({ shell: "" })
  }),
)

it.effect("updates global config and omits empty shell key in json", () =>
  withGlobalConfig({ config: { shell: "bash" } }, ({ dir }) =>
    Effect.gen(function* () {
      yield* Config.use.updateGlobal({ shell: "" })

      const writtenConfig = yield* FSUtil.use.readJson(path.join(dir, "stodex.json"))
      expect(writtenConfig).not.toHaveProperty("shell")
    }),
  ),
)

it.effect("updates global config and omits empty shell key in jsonc", () =>
  withGlobalConfig({ config: { shell: "bash", model: "test/model" }, name: "stodex.jsonc" }, ({ dir }) =>
    Effect.gen(function* () {
      yield* Config.use.updateGlobal({ shell: "" })

      const file = path.join(dir, "stodex.jsonc")
      const writtenConfig = yield* FSUtil.use.readFileString(file)
      const parsed = ConfigParse.schema(ConfigV1.Info, ConfigParse.jsonc(writtenConfig, file), file)
      expect(writtenConfig).not.toContain('"shell"')
      expect(parsed.shell).toBeUndefined()
      expect(parsed.model).toBe("test/model")
    }),
  ),
)

it.instance(
  "loads formatter boolean config",
  Effect.gen(function* () {
    const config = yield* Config.use.get()
    expect(config.formatter).toBe(true)
  }),
  { config: { formatter: true } },
)

it.instance(
  "loads lsp boolean config",
  Effect.gen(function* () {
    const config = yield* Config.use.get()
    expect(config.lsp).toBe(true)
  }),
  { config: { lsp: true } },
)

test("loads project config from Git Bash and MSYS2 paths on Windows", async () => {
  // Git Bash and MSYS2 both use /<drive>/... paths on Windows.
  await check((dir) => {
    const drive = dir[0].toLowerCase()
    const rest = dir.slice(2).replaceAll("\\", "/")
    return `/${drive}${rest}`
  })
})

test("loads project config from Cygwin paths on Windows", async () => {
  await check((dir) => {
    const drive = dir[0].toLowerCase()
    const rest = dir.slice(2).replaceAll("\\", "/")
    return `/cygdrive/${drive}${rest}`
  })
})

it.instance("ignores V2-owned UI and hook keys in the legacy config view", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      model: "test/model",
      theme: "legacy",
      tui: { scroll_speed: 4 },
      hooks: { Stop: [{ hooks: [{ type: "command", command: "printf test" }] }] },
      allowedHttpHookUrls: ["https://example.com/*"],
      httpHookAllowedEnvVars: ["TOKEN"],
    })

    const config = yield* Config.use.get()
    expect(config.model).toBe("test/model")
    expect((config as Record<string, unknown>).theme).toBeUndefined()
    expect((config as Record<string, unknown>).tui).toBeUndefined()
    expect((config as Record<string, unknown>).hooks).toBeUndefined()
    expect((config as Record<string, unknown>).allowedHttpHookUrls).toBeUndefined()
    expect((config as Record<string, unknown>).httpHookAllowedEnvVars).toBeUndefined()
  }),
)

it.instance("loads JSONC config file", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* FSUtil.use.writeWithDirs(
      path.join(test.directory, "stodex.jsonc"),
      `{
        // This is a comment
        "$schema": "https://example.test/stodex.schema.json",
        "model": "test/model",
        "username": "testuser"
      }`,
    )
    const config = yield* Config.use.get()
    expect(config.model).toBe("test/model")
    expect(config.username).toBe("testuser")
  }),
)

it.instance("jsonc overrides json in the same directory", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(
      test.directory,
      {
        $schema: "https://example.test/stodex.schema.json",
        model: "base",
        username: "base",
      },
      "stodex.jsonc",
    )
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      model: "override",
    })
    const config = yield* Config.use.get()
    expect(config.model).toBe("base")
    expect(config.username).toBe("base")
  }),
)

it.instance("handles environment variable substitution", () =>
  withProcessEnv(
    "TEST_VAR",
    "test-user",
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* writeConfigEffect(test.directory, {
        $schema: "https://example.test/stodex.schema.json",
        username: "{env:TEST_VAR}",
      })
      const config = yield* Config.use.get()
      expect(config.username).toBe("test-user")
    }),
  ),
)

it.instance("preserves env variables without injecting an upstream schema", () =>
  withProcessEnv(
    "PRESERVE_VAR",
    "secret_value",
    Effect.gen(function* () {
      const test = yield* TestInstance
      // Reading config must not inject a schema or expand secrets into the file.
      yield* FSUtil.use.writeWithDirs(
        path.join(test.directory, "stodex.json"),
        JSON.stringify({ username: "{env:PRESERVE_VAR}" }),
      )
      const config = yield* Config.use.get()
      expect(config.username).toBe("secret_value")

      // Read the file to verify the env variable was preserved
      const content = yield* FSUtil.use.readFileString(path.join(test.directory, "stodex.json"))
      expect(content).toContain("{env:PRESERVE_VAR}")
      expect(content).not.toContain("secret_value")
      expect(content).not.toContain("$schema")
    }),
  ),
)

it.instance("removes the old auto-inserted schema while preserving JSONC comments and secret placeholders", () =>
  withProcessEnv("STODEX_SCHEMA_TEST_VALUE", "resolved-only-in-memory", Effect.gen(function* () {
    const test = yield* TestInstance
    const filename = path.join(test.directory, "stodex.jsonc")
    yield* FSUtil.use.writeWithDirs(filename, `{
      // Keep this configuration comment.
      "$schema": "https://opencode.ai/config.json",
      "username": "{env:STODEX_SCHEMA_TEST_VALUE}",
      "showRecaps": false,
    }`)
    const config = yield* Config.use.get()
    expect(config.$schema).toBeUndefined()
    expect(config.username).toBe("resolved-only-in-memory")
    expect(config.showRecaps).toBe(false)
    const saved = yield* FSUtil.use.readFileString(filename)
    expect(saved).toContain("Keep this configuration comment.")
    expect(saved).toContain("{env:STODEX_SCHEMA_TEST_VALUE}")
    expect(saved).not.toContain("resolved-only-in-memory")
    expect(saved).not.toContain("opencode.ai")
  })),
)

it.instance("loads STODEX_CONFIG without reading another application's default filename", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    const filename = path.join(test.directory, "custom-stodex.json")
    yield* FSUtil.use.writeWithDirs(filename, JSON.stringify({ username: "stodex-override" }))
    yield* FSUtil.use.writeWithDirs(path.join(test.directory, "opencode.json"), JSON.stringify({ username: "wrong-client" }))
    yield* withProcessEnv("STODEX_CONFIG", filename, Effect.gen(function* () {
      expect((yield* Config.use.get()).username).toBe("stodex-override")
    }))
  }),
)

it.instance("loads the canonical STODEX_CONFIG_CONTENT inline environment variable", () =>
  withProcessEnvs({
    STODEX_CONFIG_CONTENT: JSON.stringify({ username: "stodex-inline", showRecaps: false }),
  }, Effect.gen(function* () {
    const config = yield* Config.use.get()
    expect(config.username).toBe("stodex-inline")
    expect(config.showRecaps).toBe(false)
  })),
)

it.instance("handles file inclusion substitution", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* FSUtil.use.writeWithDirs(path.join(test.directory, "included.txt"), "test-user")
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      username: "{file:included.txt}",
    })
    const config = yield* Config.use.get()
    expect(config.username).toBe("test-user")
  }),
)

it.instance("handles file inclusion with replacement tokens", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* FSUtil.use.writeWithDirs(path.join(test.directory, "included.md"), "const out = await Bun.$`echo hi`")
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      username: "{file:included.md}",
    })
    const config = yield* Config.use.get()
    expect(config.username).toBe("const out = await Bun.$`echo hi`")
  }),
)

const accountTokenIt = configIt({
  account: Layer.mock(Account.Service)({
    active: () =>
      Effect.succeed(
        Option.some({
          id: AccountID.make("account-1"),
          email: "user@example.com",
          url: "https://control.example.com",
          active_org_id: OrgID.make("org-1"),
        }),
      ),
    activeOrg: () =>
      Effect.succeed(
        Option.some({
          account: {
            id: AccountID.make("account-1"),
            email: "user@example.com",
            url: "https://control.example.com",
            active_org_id: OrgID.make("org-1"),
          },
          org: {
            id: OrgID.make("org-1"),
            name: "Example Org",
          },
        }),
      ),
    config: () =>
      Effect.succeed(
        Option.some({
          provider: { stodex: { options: { apiKey: "{env:STODEX_CONSOLE_TOKEN}" } } },
        }),
      ),
    token: () => Effect.succeed(Option.some(AccessToken.make("st_test_token"))),
  }),
})

accountTokenIt.instance("resolves env templates in account config with account token", () =>
  Effect.gen(function* () {
    const config = yield* Config.use.get()
    expect(config.provider?.["stodex"]?.options?.apiKey).toBe("st_test_token")
  }),
)

it.instance("validates config schema and throws on invalid fields", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      invalid_field: "should cause error",
    })
    const exit = yield* Config.use.get().pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
  }),
)

it.instance("throws error for invalid JSON", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* FSUtil.use.writeWithDirs(path.join(test.directory, "stodex.json"), "{ invalid json }")
    const exit = yield* Config.use.get().pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
  }),
)

it.instance("handles agent configuration", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      agent: {
        test_agent: {
          model: "test/model",
          temperature: 0.7,
          description: "test agent",
        },
      },
    })
    const config = yield* Config.use.get()
    expect(config.agent?.["test_agent"]).toEqual(
      expect.objectContaining({
        model: "test/model",
        temperature: 0.7,
        description: "test agent",
      }),
    )
  }),
)

it.instance("treats agent variant as model-scoped setting (not provider option)", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      agent: {
        test_agent: {
          model: "openai/gpt-5.2",
          variant: "xhigh",
          max_tokens: 123,
        },
      },
    })
    const config = yield* Config.use.get()
    const agent = config.agent?.["test_agent"]

    expect(agent?.variant).toBe("xhigh")
    expect(agent?.options).toMatchObject({
      max_tokens: 123,
    })
    expect(agent?.options).not.toHaveProperty("variant")
  }),
)

it.instance("handles command configuration", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      command: {
        test_command: {
          template: "test template",
          description: "test command",
          agent: "test_agent",
        },
      },
    })
    const config = yield* Config.use.get()
    expect(config.command?.["test_command"]).toEqual({
      template: "test template",
      description: "test command",
      agent: "test_agent",
    })
  }),
)

it.instance("migrates autoshare to share field", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      autoshare: true,
    })
    const config = yield* Config.use.get()
    expect(config.share).toBe("auto")
    expect(config.autoshare).toBe(true)
  }),
)

it.instance("migrates mode field to agent field", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      mode: {
        test_mode: {
          model: "test/model",
          temperature: 0.5,
        },
      },
    })
    const config = yield* Config.use.get()
    expect(config.agent?.["test_mode"]).toEqual({
      model: "test/model",
      temperature: 0.5,
      mode: "primary",
      options: {},
      permission: {},
    })
  }),
)

it.instance("accepts the deprecated reference field", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      reference: {
        local: { path: "../library" },
        sdk: { repository: "github.com/example/sdk", branch: "main" },
        shorthand: "github.com/example/docs",
      },
    })
    const config = yield* Config.use.get()
    expect(config.reference).toEqual({
      local: { path: "../library" },
      sdk: { repository: "github.com/example/sdk", branch: "main" },
      shorthand: "github.com/example/docs",
    })
  }),
)

it.instance("loads config from .stodex directory", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* FSUtil.use.writeWithDirs(
      path.join(test.directory, ".stodex", "agent", "test.md"),
      `---
model: test/model
---
Test agent prompt`,
    )

    const config = yield* Config.use.get()
    expect(config.agent?.["test"]).toEqual(
      expect.objectContaining({
        name: "test",
        model: "test/model",
        prompt: "Test agent prompt",
      }),
    )
  }),
)

it.instance("agent markdown permission config preserves user key order", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* FSUtil.use.writeWithDirs(
      path.join(test.directory, ".stodex", "agent", "ordered.md"),
      `---
permission:
  bash: allow
  "*": deny
  edit: ask
---
Ordered permissions`,
    )

    const config = yield* Config.use.get()
    expect(Object.keys(config.agent?.ordered?.permission ?? {})).toEqual(["bash", "*", "edit"])
  }),
)

it.instance("loads agents from .stodex/agents (plural)", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* FSUtil.use.writeWithDirs(
      path.join(test.directory, ".stodex", "agents", "helper.md"),
      `---
model: test/model
mode: subagent
---
Helper agent prompt`,
    )

    yield* FSUtil.use.writeWithDirs(
      path.join(test.directory, ".stodex", "agents", "nested", "child.md"),
      `---
model: test/model
mode: subagent
---
Nested agent prompt`,
    )

    const config = yield* Config.use.get()

    expect(config.agent?.["helper"]).toMatchObject({
      name: "helper",
      model: "test/model",
      mode: "subagent",
      prompt: "Helper agent prompt",
    })

    expect(config.agent?.["nested/child"]).toMatchObject({
      name: "nested/child",
      model: "test/model",
      mode: "subagent",
      prompt: "Nested agent prompt",
    })
  }),
)

it.instance("loads commands from .stodex/command (singular)", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* FSUtil.use.writeWithDirs(
      path.join(test.directory, ".stodex", "command", "hello.md"),
      `---
description: Test command
---
Hello from singular command`,
    )

    yield* FSUtil.use.writeWithDirs(
      path.join(test.directory, ".stodex", "command", "nested", "child.md"),
      `---
description: Nested command
---
Nested command template`,
    )

    const config = yield* Config.use.get()

    expect(config.command?.["hello"]).toEqual({
      description: "Test command",
      template: "Hello from singular command",
    })

    expect(config.command?.["nested/child"]).toEqual({
      description: "Nested command",
      template: "Nested command template",
    })
  }),
)

it.instance("loads commands from .stodex/commands (plural)", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* FSUtil.use.writeWithDirs(
      path.join(test.directory, ".stodex", "commands", "hello.md"),
      `---
description: Test command
---
Hello from plural commands`,
    )

    yield* FSUtil.use.writeWithDirs(
      path.join(test.directory, ".stodex", "commands", "nested", "child.md"),
      `---
description: Nested command
---
Nested command template`,
    )

    const config = yield* Config.use.get()

    expect(config.command?.["hello"]).toEqual({
      description: "Test command",
      template: "Hello from plural commands",
    })

    expect(config.command?.["nested/child"]).toEqual({
      description: "Nested command",
      template: "Nested command template",
    })
  }),
)

it.instance("updates config and writes to file", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* Config.Service.use((svc) =>
      svc.update(ConfigParse.schema(ConfigV1.Info, { model: "updated/model" }, "test:config")),
    )

    const writtenConfig = yield* FSUtil.use.readJson(path.join(test.directory, ".stodex", "stodex.json"))
    expect(writtenConfig).toMatchObject({ model: "updated/model" })
  }),
)

it.instance("gets config directories", () =>
  Effect.gen(function* () {
    const dirs = yield* Config.use.directories()
    expect(dirs.length).toBeGreaterThanOrEqual(1)
  }),
)

it.effect("does not try to install dependencies in read-only STODEX_CONFIG_DIR", () =>
  Effect.gen(function* () {
    if (process.platform === "win32") return

    const dir = yield* tmpdirScoped()
    const readonly = path.join(dir, "readonly")
    yield* FSUtil.use.ensureDir(readonly)
    yield* FSUtil.use.chmod(readonly, 0o555)
    yield* Effect.addFinalizer(() => FSUtil.use.chmod(readonly, 0o755).pipe(Effect.ignore))

    yield* withProcessEnv("STODEX_CONFIG_DIR", readonly, Config.use.get().pipe(provideInstanceEffect(dir)))
  }).pipe(Effect.provide(testInstanceStoreLayer), Effect.provide(LayerNode.compile(CrossSpawnSpawner.node))),
)

it.effect("ignores an inaccessible STODEX_CONFIG_DIR", () =>
  Effect.gen(function* () {
    if (process.platform === "win32") return

    const dir = yield* tmpdirScoped()
    const configDir = path.join(dir, "inaccessible")
    yield* FSUtil.use.ensureDir(configDir)
    yield* FSUtil.use.chmod(configDir, 0o000)
    yield* Effect.addFinalizer(() => FSUtil.use.chmod(configDir, 0o755).pipe(Effect.ignore))

    yield* withProcessEnv("STODEX_CONFIG_DIR", configDir, Config.use.get().pipe(provideInstanceEffect(dir)))
  }).pipe(Effect.provide(testInstanceStoreLayer), Effect.provide(LayerNode.compile(CrossSpawnSpawner.node))),
)

it.effect("creates a missing STODEX_CONFIG_DIR", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const configDir = path.join(dir, "configdir")

    yield* withProcessEnv("STODEX_CONFIG_DIR", configDir, Config.use.get().pipe(provideInstanceEffect(dir)))

    expect(yield* FSUtil.use.readFileString(path.join(configDir, ".gitignore"))).toContain("node_modules")
  }).pipe(Effect.provide(testInstanceStoreLayer), Effect.provide(LayerNode.compile(CrossSpawnSpawner.node))),
)

it.effect("installs dependencies in writable STODEX_CONFIG_DIR", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const configDir = path.join(dir, "configdir")
    yield* FSUtil.use.ensureDir(configDir)

    yield* withProcessEnv(
      "STODEX_CONFIG_DIR",
      configDir,
      Config.Service.use((svc) => svc.get().pipe(Effect.andThen(svc.waitForDependencies()))).pipe(
        provideInstanceEffect(dir),
      ),
    )

    expect(yield* FSUtil.use.readFileString(path.join(configDir, ".gitignore"))).toContain("package-lock.json")
  }).pipe(Effect.provide(testInstanceStoreLayer), Effect.provide(LayerNode.compile(CrossSpawnSpawner.node))),
)

testEffect(Layer.empty).effect("starts dependencies only on demand and shares installation across cancelled and concurrent waiters", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>()
    const started = yield* Deferred.make<void>()
    const calls: string[] = []
    const completed: string[] = []
    const expected = { count: 0 }
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    yield* Effect.gen(function* () {
      const config = yield* Config.Service
      yield* config.get()
      const directories = yield* config.directories()
      expected.count = directories.length
      yield* Effect.yieldNow
      expect(calls).toEqual([])
      const first = yield* config.waitForDependencies().pipe(Effect.forkScoped)
      yield* Deferred.await(started)
      const second = yield* config.waitForDependencies().pipe(Effect.forkScoped)
      yield* Fiber.interrupt(first)
      expect(completed).toEqual([])
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(second)
      yield* config.waitForDependencies()
      expect(calls.toSorted()).toEqual(directories.toSorted())
      expect(completed.toSorted()).toEqual(directories.toSorted())
    }).pipe(withTmpdirInstance(), Effect.provide(configLayer({ npm: Layer.mock(Npm.Service)({
      install: (directory, input) => Effect.gen(function* () {
        expect(input?.add.map((item) => item.name)).toEqual(["@stodex-ai/plugin"])
        expect(input?.add[0].version).toStartWith("file:")
        calls.push(directory)
        if (calls.length === expected.count) yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(release)
        completed.push(directory)
      }),
    }) })))
  }),
)

for (const name of ["stodex.json", "stodex.jsonc"]) {
  it.instance(`config persistence preserves raw shared fields in local ${name}`, () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const file = path.join(test.directory, ".stodex", name)
      const existing = {
        providers: { example: { api: { url: "https://example.test" } } },
        agents: { writer: { system: "Write a short answer.", mode: "subagent", tools: [], skills: [] } },
        hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] },
        allowedHttpHookUrls: ["https://example.test/*"],
        httpHookAllowedEnvVars: ["TOKEN"],
        provider: { example: { options: { apiKey: "{env:TEST_TOKEN}" } } },
        agent: { explore: { model: "old/model", description: "keep me" } },
      }
      yield* FSUtil.use.writeWithDirs(file, JSON.stringify(existing, null, 2))
      expect((yield* Config.use.get()).agent?.explore?.model).toBe("old/model")
      yield* Config.use.update({ agent: { explore: { model: "inherit" } } })
      const saved = ConfigParse.jsonc(yield* FSUtil.use.readFileString(file), file)
      expect(saved).toEqual({ ...existing, agent: { explore: { description: "keep me" } } })
    }),
  )

  it.live(`config persistence preserves raw shared fields in global ${name}`, () =>
    withGlobalConfig({ name, config: { hooks: {}, providers: {}, model: "old/model" } }, ({ dir }) =>
      Effect.gen(function* () {
        const result = yield* Config.use.updateGlobal({ model: "new/model" })
        const file = path.join(dir, name)
        const saved = ConfigParse.jsonc(yield* FSUtil.use.readFileString(file), file)
        expect(saved).toMatchObject({ hooks: {}, providers: {}, model: "new/model" })
        expect(result.info.model).toBe("new/model")
        expect(result.changed).toBe(true)
      }),
    ),
  )

  it.live(`portable snapshots keep their spelling and work through legacy updates in ${name}`, () =>
    withGlobalConfig({ name, config: { snapshots: false, model: "old/model" } }, ({ dir }) =>
      Effect.gen(function* () {
        const file = path.join(dir, name)
        expect((yield* Config.use.getGlobal()).snapshot).toBe(false)
        yield* Config.use.updateGlobal({ model: "new/model" })
        expect(ConfigParse.jsonc(yield* FSUtil.use.readFileString(file), file)).toMatchObject({ snapshots: false })
        const result = yield* Config.use.updateGlobal({ snapshot: true })
        expect(result.info.snapshot).toBe(true)
        const saved = ConfigParse.jsonc(yield* FSUtil.use.readFileString(file), file)
        expect(saved).toMatchObject({ snapshots: true, model: "new/model" })
        expect(saved).not.toHaveProperty("snapshot")
      }),
    ),
  )
}

it.instance("config reads a corrected project file after a failed lookup", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    const file = path.join(test.directory, ".stodex", "stodex.json")
    const dependent = yield* InstanceState.make(() => Config.use.get())
    yield* FSUtil.use.writeWithDirs(file, JSON.stringify({ unknownSetting: true }))
    const failed = yield* InstanceState.get(dependent).pipe(Effect.exit)
    expect(Exit.isFailure(failed) && NamedError.hasName(Cause.squash(failed.cause), "ConfigInvalidError")).toBe(true)
    yield* FSUtil.use.writeWithDirs(file, JSON.stringify({ model: "example/recovered" }))
    expect((yield* InstanceState.get(dependent)).model).toBe("example/recovered")
  }),
)

it.instance("config persistence updates the effective local JSONC and preserves comments", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    const dir = path.join(test.directory, ".stodex")
    const json = path.join(dir, "stodex.json")
    const jsonc = path.join(dir, "stodex.jsonc")
    yield* FSUtil.use.writeWithDirs(json, '{"model":"lower/model"}')
    yield* FSUtil.use.writeWithDirs(jsonc, '{\n  // keep this explanation\n  "model": "higher/model"\n}')
    yield* Config.use.update({ model: "new/model" })
    const saved = yield* FSUtil.use.readFileString(jsonc)
    expect(ConfigParse.jsonc(saved, jsonc)).toMatchObject({ model: "new/model" })
    expect(saved).toContain("// keep this explanation")
    expect(yield* FSUtil.use.readFileString(json)).toBe('{"model":"lower/model"}')
  }),
)

it.live("font patches merge on disk and survive a fresh global config read", () =>
  withGlobalConfig({ config: { model: "example/model" }, name: "stodex.jsonc" }, ({ dir }) =>
    Effect.gen(function* () {
      yield* Config.use.updateGlobal({ fonts: { messageFontSize: 18, sans: "Example Sans" } })
      yield* Config.use.updateGlobal({ fonts: { messageFontSize: "default" } })
      const expected = { messageFontSize: "default", sans: "Example Sans" } as const
      const saved = yield* FSUtil.use.readFileString(path.join(dir, "stodex.jsonc"))
      expect(JSON.parse(saved)).toMatchObject({ model: "example/model", fonts: expected })
      expect((yield* Config.use.getGlobal(true)).fonts).toEqual(expected)
    }),
  ),
)

it.live("copyFullResponse persists both values in global JSONC without discarding shared fields", () =>
  withGlobalConfig({ name: "stodex.jsonc" }, ({ dir }) =>
    Effect.gen(function* () {
      const file = path.join(dir, "stodex.jsonc")
      yield* FSUtil.use.writeWithDirs(
        file,
        '{\n  // keep copy preference explanation\n  "providers": {},\n  "hooks": {},\n  "copyFullResponse": false\n}',
      )
      expect((yield* Config.use.getGlobal()).copyFullResponse).toBe(false)
      for (const copyFullResponse of [true, false]) {
        const result = yield* Config.use.updateGlobal({ copyFullResponse })
        expect(result.info.copyFullResponse).toBe(copyFullResponse)
        const saved = yield* FSUtil.use.readFileString(file)
        expect(saved).toContain("// keep copy preference explanation")
        expect(ConfigParse.jsonc(saved, file)).toMatchObject({ providers: {}, hooks: {}, copyFullResponse })
        yield* clearEffect(true)
        expect((yield* Config.use.getGlobal()).copyFullResponse).toBe(copyFullResponse)
      }
    }),
  ),
)

it.live("config persistence rejects a malformed global source without replacing it", () =>
  withGlobalConfig({ name: "stodex.jsonc" }, ({ dir }) =>
    Effect.gen(function* () {
      const file = path.join(dir, "stodex.jsonc")
      yield* FSUtil.use.writeWithDirs(file, "[]")
      const result = yield* Config.use.updateGlobal({ model: "new/model" }).pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* FSUtil.use.readFileString(file)).toBe("[]")
    }),
  ),
)

it.instance("config persistence rejects a malformed permission source without replacing it", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    const file = path.join(test.directory, ".stodex", "stodex.jsonc")
    yield* FSUtil.use.writeWithDirs(file, "[]")
    const result = yield* Config.use
      .updatePermissionSource({
        source: "localSettings",
        permission: { bash: "ask" },
      })
      .pipe(Effect.exit)
    expect(Exit.isFailure(result)).toBe(true)
    expect(yield* FSUtil.use.readFileString(file)).toBe("[]")
  }),
)

it.instance("config persistence keeps concurrent updates to different agents", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    const file = path.join(test.directory, ".stodex", "stodex.json")
    yield* FSUtil.use.writeWithDirs(file, "{}")
    yield* Effect.forEach(
      Array.from({ length: 8 }, (_, index) => index),
      (index) => Config.use.update({ agent: { [`agent-${index}`]: { model: `test/model-${index}` } } }),
      { concurrency: "unbounded" },
    )
    const saved = ConfigParse.schema(
      ConfigV1.Info,
      ConfigParse.jsonc(yield* FSUtil.use.readFileString(file), file),
      file,
    )
    expect(Object.keys(saved.agent ?? {})).toHaveLength(8)
  }),
)

it.live("config persistence keeps concurrent global updates to different agents", () =>
  withGlobalConfig({ config: {} }, ({ dir }) =>
    Effect.gen(function* () {
      yield* Effect.forEach(
        Array.from({ length: 8 }, (_, index) => index),
        (index) => Config.use.updateGlobal({ agent: { [`agent-${index}`]: { model: `test/model-${index}` } } }),
        { concurrency: "unbounded" },
      )
      const file = path.join(dir, "stodex.json")
      const saved = ConfigParse.schema(
        ConfigV1.Info,
        ConfigParse.jsonc(yield* FSUtil.use.readFileString(file), file),
        file,
      )
      expect(Object.keys(saved.agent ?? {})).toHaveLength(8)
    }),
  ),
)

it.instance("config persistence serializes permissions with model updates", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    const file = path.join(test.directory, ".stodex", "stodex.jsonc")
    yield* FSUtil.use.writeWithDirs(file, '{"permission":{"read":"allow"}}')
    yield* Effect.all(
      [
        Config.use.update({ model: "new/model" }),
        Config.use.updatePermissionSource({ source: "localSettings", permission: { bash: "ask" } }),
      ],
      { concurrency: "unbounded" },
    )
    expect(ConfigParse.jsonc(yield* FSUtil.use.readFileString(file), file)).toEqual({
      model: "new/model",
      permission: { bash: "ask" },
    })
  }),
)

testEffect(Layer.empty).effect("keeps dependency failure nonfatal and retries only after config state invalidation", () =>
  Effect.gen(function* () {
    const calls: string[] = []
    yield* Effect.gen(function* () {
      const config = yield* Config.Service
      yield* config.get()
      const directories = yield* config.directories()
      expect(calls).toEqual([])
      yield* config.waitForDependencies()
      yield* config.waitForDependencies()
      expect(calls.toSorted()).toEqual(directories.toSorted())
      yield* config.updatePermissionSource({ source: "localSettings", permission: {} })
      yield* config.get()
      const reloadedDirectories = yield* config.directories()
      expect(calls.toSorted()).toEqual(directories.toSorted())
      yield* config.waitForDependencies()
      expect(calls.toSorted()).toEqual([...directories, ...reloadedDirectories].toSorted())
    }).pipe(withTmpdirInstance(), Effect.provide(configLayer({ npm: Layer.mock(Npm.Service)({
      install: (directory) => Effect.sync(() => { calls.push(directory) }).pipe(Effect.andThen(Effect.die("isolated dependency failure"))),
    }) })))
  }),
)

testEffect(Layer.empty).effect("keeps lazy dependency installation scoped to each config instance", () =>
  Effect.gen(function* () {
    const calls: string[] = []
    yield* Effect.gen(function* () {
      const second = yield* tmpdirScoped()
      const config = yield* Config.Service
      const firstDirectories = yield* config.directories()
      const secondDirectories = yield* config.directories().pipe(provideInstanceEffect(second))
      expect(calls).toEqual([])
      yield* config.waitForDependencies()
      expect(calls.toSorted()).toEqual(firstDirectories.toSorted())
      yield* config.waitForDependencies().pipe(provideInstanceEffect(second))
      expect(calls.toSorted()).toEqual([...firstDirectories, ...secondDirectories].toSorted())
      yield* config.waitForDependencies()
      yield* config.waitForDependencies().pipe(provideInstanceEffect(second))
      expect(calls.toSorted()).toEqual([...firstDirectories, ...secondDirectories].toSorted())
    }).pipe(withTmpdirInstance(), Effect.provide(configLayer({ npm: Layer.mock(Npm.Service)({
      install: (directory) => Effect.sync(() => { calls.push(directory) }),
    }) })))
  }),
)

// Note: deduplication and serialization of npm installs is now handled by the
// core Npm.Service (via EffectFlock). Those behaviors are tested in the core
// package's npm tests, not here.

it.instance("resolves scoped npm plugins in config", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    const pluginDir = path.join(test.directory, "node_modules", "@scope", "plugin")
    yield* FSUtil.use.writeWithDirs(
      path.join(test.directory, "package.json"),
      JSON.stringify({ name: "config-fixture", version: "1.0.0", type: "module" }, null, 2),
    )
    yield* FSUtil.use.writeWithDirs(
      path.join(pluginDir, "package.json"),
      JSON.stringify(
        {
          name: "@scope/plugin",
          version: "1.0.0",
          type: "module",
          main: "./index.js",
        },
        null,
        2,
      ),
    )
    yield* FSUtil.use.writeWithDirs(path.join(pluginDir, "index.js"), "export default {}\n")
    yield* writeConfigEffect(test.directory, { plugin: ["@scope/plugin"] })

    const config = yield* Config.use.get()
    expect(config.plugin ?? []).toContain("@scope/plugin")
  }),
)

it.effect("merges plugin arrays from global and local configs", () =>
  withConfigTree(
    {
      global: { plugin: ["global-plugin-1", "global-plugin-2"] },
      local: { plugin: ["local-plugin-1"] },
    },
    Effect.gen(function* () {
      const plugins = (yield* Config.use.get()).plugin ?? []

      expect(plugins.some((p) => p.includes("global-plugin-1"))).toBe(true)
      expect(plugins.some((p) => p.includes("global-plugin-2"))).toBe(true)
      expect(plugins.some((p) => p.includes("local-plugin-1"))).toBe(true)
      expect(
        plugins.filter((p) => p.includes("global-plugin") || p.includes("local-plugin")).length,
      ).toBeGreaterThanOrEqual(3)
    }),
  ),
)

it.effect("global config remains global when project config is disabled", () =>
  withConfigTree(
    {
      global: { model: "global/model", plugin: ["global-plugin"] },
      project: { model: "project/model" },
      local: { model: "local/model" },
    },
    withProcessEnv(
      "STODEX_DISABLE_PROJECT_CONFIG",
      "true",
      Effect.gen(function* () {
        const config = yield* Config.use.get()
        expect(config.model).toBe("global/model")
        expect(config.plugin_origins?.find((item) => item.spec === "global-plugin")?.scope).toBe("global")
      }),
    ),
  ),
)

it.effect("filters legacy configuration to Claude --setting-sources before instance startup", () =>
  withProcessEnv(
    "STODEX_CLAUDE_SETTING_SOURCES",
    JSON.stringify(["projectSettings"]),
    withConfigTree(
      {
        global: { instructions: ["user-source.md"] },
        project: { instructions: ["project-source.md"] },
        local: { instructions: ["local-source.md"] },
      },
      Effect.gen(function* () {
        expect((yield* Config.use.get()).instructions).toEqual(["project-source.md"])
      }),
    ),
  ),
)

it.instance("does not error when only custom agent is a subagent", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* FSUtil.use.writeWithDirs(
      path.join(test.directory, ".stodex", "agent", "helper.md"),
      `---
model: test/model
mode: subagent
---
Helper subagent prompt`,
    )

    const config = yield* Config.use.get()
    expect(config.agent?.["helper"]).toMatchObject({
      name: "helper",
      model: "test/model",
      mode: "subagent",
      prompt: "Helper subagent prompt",
    })
  }),
)

it.effect("merges instructions arrays from global and local configs", () =>
  withConfigTree(
    {
      global: { instructions: ["global-instructions.md", "shared-rules.md"] },
      local: { instructions: ["local-instructions.md"] },
    },
    Effect.gen(function* () {
      expect((yield* Config.use.get()).instructions).toEqual([
        "global-instructions.md",
        "shared-rules.md",
        "local-instructions.md",
      ])
    }),
  ),
)

it.effect("deduplicates duplicate instructions from global and local configs", () =>
  withConfigTree(
    {
      global: { instructions: ["duplicate.md", "global-only.md"] },
      local: { instructions: ["duplicate.md", "local-only.md"] },
    },
    Effect.gen(function* () {
      expect((yield* Config.use.get()).instructions).toEqual(["duplicate.md", "global-only.md", "local-only.md"])
    }),
  ),
)

it.effect("deduplicates duplicate plugins from global and local configs", () =>
  withConfigTree(
    {
      global: { plugin: ["duplicate-plugin", "global-plugin-1"] },
      local: { plugin: ["duplicate-plugin", "local-plugin-1"] },
    },
    Effect.gen(function* () {
      const plugins = (yield* Config.use.get()).plugin ?? []

      expect(plugins.some((p) => p.includes("global-plugin-1"))).toBe(true)
      expect(plugins.some((p) => p.includes("local-plugin-1"))).toBe(true)
      expect(plugins.filter((p) => p.includes("duplicate-plugin")).length).toBe(1)
      expect(
        plugins.filter(
          (p) => p.includes("global-plugin") || p.includes("local-plugin") || p.includes("duplicate-plugin"),
        ).length,
      ).toBe(3)
    }),
  ),
)

it.effect("keeps plugin origins aligned with merged plugin list", () =>
  withConfigTree(
    {
      global: { plugin: [["shared-plugin@1.0.0", { source: "global" }], "global-only@1.0.0"] },
      local: { plugin: [["shared-plugin@2.0.0", { source: "local" }], "local-only@1.0.0"] },
    },
    Effect.gen(function* () {
      const config = yield* Config.use.get()
      const plugins = config.plugin ?? []
      const origins = config.plugin_origins ?? []
      const names = plugins.map((item) => ConfigPlugin.pluginSpecifier(item))

      expect(names).toContain("shared-plugin@2.0.0")
      expect(names).not.toContain("shared-plugin@1.0.0")
      expect(names).toContain("global-only@1.0.0")
      expect(names).toContain("local-only@1.0.0")
      expect(origins.map((item) => item.spec)).toEqual(plugins)
      expect(origins.find((item) => ConfigPlugin.pluginSpecifier(item.spec) === "shared-plugin@2.0.0")?.scope).toBe(
        "local",
      )
    }),
  ),
)

// Legacy tools migration tests

it.instance("migrates legacy tools config to permissions - allow", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      agent: { test: { tools: { bash: true, read: true } } },
    })

    const config = yield* Config.use.get()
    expect(config.agent?.["test"]?.permission).toEqual({
      bash: "allow",
      read: "allow",
    })
  }),
)

it.instance("migrates legacy tools config to permissions - deny", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      agent: { test: { tools: { bash: false, webfetch: false } } },
    })

    const config = yield* Config.use.get()
    expect(config.agent?.["test"]?.permission).toEqual({
      bash: "deny",
      webfetch: "deny",
    })
  }),
)

it.instance("migrates legacy write tool to edit permission", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      agent: { test: { tools: { write: true } } },
    })

    const config = yield* Config.use.get()
    expect(config.agent?.["test"]?.permission).toEqual({ edit: "allow" })
  }),
)

// Managed settings tests
// Note: preload.ts sets STODEX_TEST_MANAGED_CONFIG which Global.Path.managedConfig uses

it.instance(
  "managed settings override user settings",
  Effect.gen(function* () {
    yield* writeManagedSettingsEffect({
      $schema: "https://example.test/stodex.schema.json",
      model: "managed/model",
      share: "disabled",
    })

    const config = yield* Config.use.get()
    expect(config.model).toBe("managed/model")
    expect(config.share).toBe("disabled")
    expect(config.username).toBe("testuser")
  }),
  { config: { model: "user/model", share: "auto", username: "testuser" } },
)

it.instance(
  "managed settings override project settings",
  Effect.gen(function* () {
    yield* writeManagedSettingsEffect({
      $schema: "https://example.test/stodex.schema.json",
      autoupdate: false,
      disabled_providers: ["openai"],
    })

    const config = yield* Config.use.get()
    expect(config.autoupdate).toBe(false)
    expect(config.disabled_providers).toEqual(["openai"])
  }),
  { config: { autoupdate: true, disabled_providers: [] } },
)

it.instance("managed jsonc settings override managed json settings", () =>
  Effect.gen(function* () {
    yield* writeManagedSettingsEffect({ model: "managed/json" })
    yield* writeManagedSettingsEffect({ model: "managed/jsonc" }, "stodex.jsonc")

    const config = yield* Config.use.get()
    expect(config.model).toBe("managed/jsonc")
  }),
)

it.instance(
  "missing managed settings file is not an error",
  Effect.gen(function* () {
    const config = yield* Config.use.get()
    expect(config.model).toBe("user/model")
  }),
  { config: { model: "user/model" } },
)

it.instance("migrates legacy edit tool to edit permission", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      agent: { test: { tools: { edit: false } } },
    })

    const config = yield* Config.use.get()
    expect(config.agent?.["test"]?.permission).toEqual({ edit: "deny" })
  }),
)

it.instance("migrates legacy patch tool to edit permission", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      agent: { test: { tools: { patch: true } } },
    })

    const config = yield* Config.use.get()
    expect(config.agent?.["test"]?.permission).toEqual({ edit: "allow" })
  }),
)

it.instance("migrates mixed legacy tools config", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      agent: { test: { tools: { bash: true, write: true, read: false, webfetch: true } } },
    })

    const config = yield* Config.use.get()
    expect(config.agent?.["test"]?.permission).toEqual({
      bash: "allow",
      edit: "allow",
      read: "deny",
      webfetch: "allow",
    })
  }),
)

it.instance("merges legacy tools with existing permission config", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      agent: { test: { permission: { glob: "allow" }, tools: { bash: true } } },
    })

    const config = yield* Config.use.get()
    expect(config.agent?.["test"]?.permission).toEqual({
      glob: "allow",
      bash: "allow",
    })
  }),
)

it.instance("permission config preserves user key order", () =>
  // Permission precedence follows the order users write in config, so parsing
  // must not canonicalise known keys ahead of wildcard or custom keys.
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      permission: {
        "*": "deny",
        edit: "ask",
        write: "ask",
        external_directory: "ask",
        read: "allow",
        todowrite: "allow",
        "thoughts_*": "allow",
        "reasoning_model_*": "allow",
        "tools_*": "allow",
        "pr_comments_*": "allow",
      },
    })

    const config = yield* Config.use.get()
    expect(Object.keys(config.permission!)).toEqual([
      "*",
      "edit",
      "write",
      "external_directory",
      "read",
      "todowrite",
      "thoughts_*",
      "reasoning_model_*",
      "tools_*",
      "pr_comments_*",
    ])
  }),
)

test("config parser preserves permission order while rejecting unknown top-level keys", () => {
  const config = ConfigParse.schema(
    ConfigV1.Info,
    {
      permission: {
        bash: "allow",
        "*": "deny",
        edit: "ask",
      },
    },
    "test",
  )

  expect(Object.keys(config.permission!)).toEqual(["bash", "*", "edit"])
  try {
    ConfigParse.schema(ConfigV1.Info, { invalid_field: true }, "test")
    throw new Error("expected config parse to fail")
  } catch (err) {
    const error = err as { data?: { issues?: Array<{ code?: string; keys?: string[]; path?: string[] }> } }
    expect(error.data?.issues?.[0]).toMatchObject({ code: "unrecognized_keys", keys: ["invalid_field"], path: [] })
  }
})

it.instance("project .mcp.json loads Claude transports, expands variables and preserves origins", () => Effect.gen(function* () {
  const tmp = yield* TestInstance
  const config = yield* Config.Service
  const loaded = yield* config.get()
  expect(loaded.mcp?.stdio).toEqual({ type: "local", command: ["node", "server.js", "fallback:-tail"], environment: { VALUE: 'quoted " value' }, timeout: 6000 })
  expect(loaded.mcp?.http).toMatchObject({ type: "remote", transport: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer example" }, oauth: { clientId: "test" } })
  expect(loaded.mcp?.sse).toMatchObject({ type: "remote", transport: "sse" })
  expect(loaded.mcp?.ws).toMatchObject({ type: "websocket", url: "ws://localhost:3456" })
  expect(loaded.mcp_origins?.stdio).toBe(path.join(tmp.directory, ".mcp.json"))
  expect(loaded.mcp_errors).toEqual([])
  const original = yield* Effect.promise(() => Bun.file(path.join(tmp.directory, ".mcp.json")).text())
  expect(original).not.toContain("$schema")
  expect(original).toContain("${STODEX_MCP_UNSET_FIXTURE:-fallback:-tail}")
}), { init: (directory) => Effect.promise(async () => { await Bun.write(path.join(directory, ".mcp.json"), JSON.stringify({ mcpServers: {
  stdio: { command: "node", args: ["server.js", "${STODEX_MCP_UNSET_FIXTURE:-fallback:-tail}"], env: { VALUE: '${STODEX_MCP_UNSET_FIXTURE:-quoted " value}' }, timeout: 6000 },
  http: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer ${STODEX_MCP_UNSET_FIXTURE:-example}" }, oauth: { clientId: "test" } },
  sse: { type: "sse", url: "https://example.com/sse" },
  ws: { type: "ws", url: "ws://localhost:3456" },
} })) }) })

it.instance("project .mcp.json reports malformed configuration without silently loading an empty list", () => Effect.gen(function* () {
  const tmp = yield* TestInstance
  const config = yield* Config.Service
  const loaded = yield* config.get()
  expect(loaded.mcp_errors).toEqual([{ path: path.join(tmp.directory, ".mcp.json"), message: expect.stringContaining("Invalid .mcp.json") }])
}), { init: (directory) => Effect.promise(async () => { await Bun.write(path.join(directory, ".mcp.json"), '{"mcpServers":') }) })

it.instance("project .mcp.json keeps missing-variable servers disabled with a useful diagnostic", () => Effect.gen(function* () {
  const config = yield* Config.Service
  const loaded = yield* config.get()
  expect(loaded.mcp?.missing?.enabled).toBe(false)
  expect(loaded.mcp_errors?.[0]?.message).toContain("STODEX_MCP_UNSET_FIXTURE")
}), { init: (directory) => Effect.promise(async () => { await Bun.write(path.join(directory, ".mcp.json"), JSON.stringify({ mcpServers: { missing: { command: "${STODEX_MCP_UNSET_FIXTURE}" } } })) }) })

it.instance("project .mcp.json is overridden by complete Stodex definitions and enabled-only settings retain its origin", () => Effect.gen(function* () {
  const tmp = yield* TestInstance
  const config = yield* Config.Service
  const loaded = yield* config.get()
  expect(loaded.mcp?.replaced).toEqual({ type: "local", command: ["node", "native.js"] })
  expect(loaded.mcp?.retained).toMatchObject({ type: "local", command: ["node", "imported.js"], enabled: false })
  expect(loaded.mcp_origins?.replaced).toBe(path.join(tmp.directory, "stodex.json"))
  expect(loaded.mcp_origins?.retained).toBe(path.join(tmp.directory, ".mcp.json"))
}), { config: { mcp: { replaced: { type: "local", command: ["node", "native.js"] }, retained: { enabled: false } } }, init: (directory) => Effect.promise(async () => { await Bun.write(path.join(directory, ".mcp.json"), JSON.stringify({ mcpServers: {
  replaced: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "must-not-leak" } },
  retained: { command: "node", args: ["imported.js"] },
} })) }) })

it.instance("project .mcp.json inherits parent servers and replaces a duplicate with the nearest definition", () => Effect.gen(function* () {
  const tmp = yield* TestInstance
  const ctx = yield* InstanceRef
  const config = yield* Config.Service
  const child = path.join(tmp.directory, "child")
  yield* Effect.promise(() => fs.mkdir(child))
  yield* Effect.promise(() => Bun.write(path.join(child, ".mcp.json"), JSON.stringify({ mcpServers: { inherited: { command: "node", args: ["child.js"] } } })))
  const loaded = yield* config.get().pipe(Effect.provideService(InstanceRef, { ...ctx, directory: child }))
  expect(loaded.mcp?.inherited).toEqual({ type: "local", command: ["node", "child.js"], environment: undefined, timeout: undefined })
  expect(loaded.mcp?.parent).toMatchObject({ type: "local", command: ["node", "parent.js"] })
  expect(loaded.mcp_origins?.inherited).toBe(path.join(child, ".mcp.json"))
  expect(loaded.mcp_origins?.parent).toBe(path.join(tmp.directory, ".mcp.json"))
}), { init: (directory) => Effect.promise(async () => { await Bun.write(path.join(directory, ".mcp.json"), JSON.stringify({ mcpServers: {
  inherited: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "parent-only" } },
  parent: { command: "node", args: ["parent.js"] },
} })) }) })

// MCP config merging tests

it.instance("project config can override MCP server enabled status", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    // Simulates a base config (like from remote .well-known) with disabled MCP.
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      mcp: {
        jira: {
          type: "remote",
          url: "https://jira.example.com/mcp",
          enabled: false,
        },
        wiki: {
          type: "remote",
          url: "https://wiki.example.com/mcp",
          enabled: false,
        },
      },
    })
    // Project config enables just jira.
    yield* writeConfigEffect(
      test.directory,
      {
        $schema: "https://example.test/stodex.schema.json",
        mcp: {
          jira: {
            type: "remote",
            url: "https://jira.example.com/mcp",
            enabled: true,
          },
        },
      },
      "stodex.jsonc",
    )

    const config = yield* Config.use.get()
    expect(config.mcp?.jira).toEqual({
      type: "remote",
      url: "https://jira.example.com/mcp",
      enabled: true,
    })
    expect(config.mcp?.wiki).toEqual({
      type: "remote",
      url: "https://wiki.example.com/mcp",
      enabled: false,
    })
  }),
)

it.instance("MCP config deep merges preserving base config properties", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      mcp: {
        myserver: {
          type: "remote",
          url: "https://myserver.example.com/mcp",
          enabled: false,
          headers: {
            "X-Custom-Header": "value",
          },
        },
      },
    })
    yield* writeConfigEffect(
      test.directory,
      {
        $schema: "https://example.test/stodex.schema.json",
        mcp: {
          myserver: {
            type: "remote",
            url: "https://myserver.example.com/mcp",
            enabled: true,
          },
        },
      },
      "stodex.jsonc",
    )

    const config = yield* Config.use.get()
    expect(config.mcp?.myserver).toEqual({
      type: "remote",
      url: "https://myserver.example.com/mcp",
      enabled: true,
      headers: {
        "X-Custom-Header": "value",
      },
    })
  }),
)

it.instance("local .stodex config can override MCP from project config", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    yield* writeConfigEffect(test.directory, {
      $schema: "https://example.test/stodex.schema.json",
      mcp: {
        docs: {
          type: "remote",
          url: "https://docs.example.com/mcp",
          enabled: false,
        },
      },
    })
    yield* FSUtil.use.ensureDir(path.join(test.directory, ".stodex"))
    yield* writeConfigEffect(
      path.join(test.directory, ".stodex"),
      {
        $schema: "https://example.test/stodex.schema.json",
        mcp: {
          docs: {
            type: "remote",
            url: "https://docs.example.com/mcp",
            enabled: true,
          },
        },
      },
      "stodex.json",
    )

    const config = yield* Config.use.get()
    expect(config.mcp?.docs?.enabled).toBe(true)
  }),
)

const remoteProjectOverride = wellKnown({
  config: {
    mcp: { jira: { type: "remote", url: "https://jira.example.com/mcp", enabled: false } },
  },
})

remoteProjectOverride.it.instance(
  "project config overrides remote well-known config",
  () =>
    Effect.gen(function* () {
      const config = yield* Config.use.get()
      expect(remoteProjectOverride.seen.wellKnown).toBe("https://example.com/.well-known/stodex")
      expect(config.mcp?.jira?.enabled).toBe(true)
    }),
  {
    git: true,
    config: { mcp: { jira: { type: "remote", url: "https://jira.example.com/mcp", enabled: true } } },
  },
)

const trailingSlashWellKnown = wellKnown({
  authUrl: "https://example.com/",
  config: {
    mcp: { slack: { type: "remote", url: "https://slack.example.com/mcp", enabled: true } },
  },
})

trailingSlashWellKnown.it.instance("wellknown URL with trailing slash is normalized", () =>
  Effect.gen(function* () {
    yield* Config.use.get()
    expect(trailingSlashWellKnown.seen.wellKnown).toBe("https://example.com/.well-known/stodex")
  }),
)

test("remote well-known config can use FetchHttpClient layer", async () => {
  let fetchedUrl: string | undefined
  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      fetchedUrl = request.url
      return new Response(
        JSON.stringify({
          config: {
            mcp: { jira: { type: "remote", url: "https://jira.example.com/mcp", enabled: true } },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    },
  })

  try {
    await provideTmpdirInstance(
      () =>
        Config.Service.use((svc) =>
          Effect.gen(function* () {
            const config = yield* svc.get()
            expect(fetchedUrl).toBe(`${server.url.origin}/.well-known/stodex`)
            expect(config.mcp?.jira?.enabled).toBe(true)
          }),
        ),
      { git: true },
    ).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          LayerNode.compile(LayerNode.group([Config.node, FSUtil.node, Env.node, CrossSpawnSpawner.node]), [
            [Auth.node, wellKnownAuth(server.url.origin)],
            [Account.node, AccountTest.empty],
            [Npm.node, NpmTest.noop],
            [httpClient, FetchHttpClient.layer],
          ]),
          testInstanceStoreLayer,
        ),
      ),
      Effect.runPromise,
    )
  } finally {
    await server.stop(true)
  }
})

const templatedHeaderWellKnown = wellKnown({
  remoteConfig: {
    url: "https://config.example.com/stodex.json",
    headers: { Authorization: "Bearer {env:TEST_TOKEN}" },
  },
  remote: {
    mcp: { confluence: { type: "remote", url: "https://confluence.example.com/mcp", enabled: true } },
  },
})

templatedHeaderWellKnown.it.instance("wellknown remote_config supports templated env vars in headers", () =>
  Effect.gen(function* () {
    const config = yield* Config.use.get()
    expect(templatedHeaderWellKnown.seen.wellKnown).toBe("https://example.com/.well-known/stodex")
    expect(templatedHeaderWellKnown.seen.remote).toBe("https://config.example.com/stodex.json")
    expect(templatedHeaderWellKnown.seen.authorization).toBe("Bearer test-token")
    expect(config.mcp?.confluence?.enabled).toBe(true)
  }),
)

const remotePrecedenceWellKnown = wellKnown({
  config: {
    mcp: { confluence: { type: "remote", url: "https://confluence.example.com/mcp", enabled: false } },
  },
  remoteConfig: { url: "https://config.example.com/{env:TEST_TOKEN}/stodex.json" },
  remote: {
    config: { mcp: { confluence: { type: "remote", url: "https://confluence.example.com/mcp", enabled: true } } },
  },
})

remotePrecedenceWellKnown.it.instance(
  "wellknown remote_config url tokens and nested config override embedded config",
  () =>
    Effect.gen(function* () {
      const config = yield* Config.use.get()
      expect(remotePrecedenceWellKnown.seen.remote).toBe("https://config.example.com/test-token/stodex.json")
      expect(config.mcp?.confluence?.enabled).toBe(true)
    }),
)

const envIsolationWellKnown = wellKnown({
  remoteConfig: {
    url: "https://config.example.com/stodex.json",
    headers: { Authorization: "Bearer {env:TEST_TOKEN}" },
  },
  remote: {
    mcp: { confluence: { type: "remote", url: "https://confluence.example.com/mcp", enabled: true } },
  },
})

envIsolationWellKnown.it.instance(
  "wellknown token env substitution does not mutate process env",
  () =>
    Effect.gen(function* () {
      process.env.TEST_TOKEN = "preexisting-token"
      const config = yield* Config.use.get()
      expect(envIsolationWellKnown.seen.authorization).toBe("Bearer test-token")
      expect(config.username).toBe("test-token")
      expect(process.env.TEST_TOKEN).toBe("preexisting-token")
    }),
  { git: true, config: { username: "{env:TEST_TOKEN}" } },
)

const nullConfigWellKnown = wellKnown({
  wellKnown: {
    config: null,
    remote_config: { url: "https://config.example.com/stodex.json" },
  },
  remote: {
    mcp: { confluence: { type: "remote", url: "https://confluence.example.com/mcp", enabled: true } },
  },
})

nullConfigWellKnown.it.instance("wellknown config null is treated as absent", () =>
  Effect.gen(function* () {
    const config = yield* Config.use.get()
    expect(nullConfigWellKnown.seen.remote).toBe("https://config.example.com/stodex.json")
    expect(config.mcp?.confluence?.enabled).toBe(true)
  }),
)

const invalidRemoteWellKnown = wellKnown({
  remoteConfig: { url: "https://config.example.com/stodex.json" },
  remote: "not an object",
})

invalidRemoteWellKnown.it.instance("wellknown remote_config rejects non-object config responses", () =>
  Effect.gen(function* () {
    const exit = yield* Config.use.get().pipe(Effect.exit)
    expect(invalidRemoteWellKnown.seen.remote).toBe("https://config.example.com/stodex.json")
    expect(Exit.isFailure(exit)).toBe(true)
  }),
)

const loginPageWellKnown = wellKnown({
  remoteConfig: { url: "https://config.example.com/stodex.json" },
  remoteHtml: "<!DOCTYPE html><html><head><title>Sign in</title></head><body>Login required</body></html>",
})

loginPageWellKnown.it.instance(
  "wellknown remote_config surfaces an actionable auth error when the gateway returns an HTML login page",
  () =>
    Effect.gen(function* () {
      const exit = yield* Config.use.get().pipe(Effect.exit)
      expect(loginPageWellKnown.seen.remote).toBe("https://config.example.com/stodex.json")
      expect(Exit.isFailure(exit)).toBe(true)
      const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
      expect(NamedError.hasName(error, "ConfigRemoteAuthError")).toBe(true)
      expect((error as { data?: { url?: string } }).data?.url).toBe("https://example.com")
    }),
)

describe("resolvePluginSpec", () => {
  test("keeps package specs unchanged", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "stodex.json")
    expect(await ConfigPlugin.resolvePluginSpec("oh-my-stodex@2.4.3", file)).toBe("oh-my-stodex@2.4.3")
    expect(await ConfigPlugin.resolvePluginSpec("@scope/pkg", file)).toBe("@scope/pkg")
  })

  test("resolves windows-style relative plugin directory specs", async () => {
    if (process.platform !== "win32") return

    await using tmp = await tmpdir({
      init: async (dir) => {
        const plugin = path.join(dir, "plugin")
        await fs.mkdir(plugin, { recursive: true })
        await Filesystem.write(path.join(plugin, "index.ts"), "export default {}")
      },
    })

    const file = path.join(tmp.path, "stodex.json")
    const hit = await ConfigPlugin.resolvePluginSpec(".\\plugin", file)
    expect(ConfigPlugin.pluginSpecifier(hit)).toBe(pathToFileURL(path.join(tmp.path, "plugin", "index.ts")).href)
  })

  test("resolves relative file plugin paths to file urls", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        await Filesystem.write(path.join(dir, "plugin.ts"), "export default {}")
      },
    })

    const file = path.join(tmp.path, "stodex.json")
    const hit = await ConfigPlugin.resolvePluginSpec("./plugin.ts", file)
    expect(ConfigPlugin.pluginSpecifier(hit)).toBe(pathToFileURL(path.join(tmp.path, "plugin.ts")).href)
  })

  test("resolves plugin directory paths to directory urls", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        const plugin = path.join(dir, "plugin")
        await fs.mkdir(plugin, { recursive: true })
        await Filesystem.writeJson(path.join(plugin, "package.json"), {
          name: "demo-plugin",
          type: "module",
          main: "./index.ts",
        })
        await Filesystem.write(path.join(plugin, "index.ts"), "export default {}")
      },
    })

    const file = path.join(tmp.path, "stodex.json")
    const hit = await ConfigPlugin.resolvePluginSpec("./plugin", file)
    expect(ConfigPlugin.pluginSpecifier(hit)).toBe(pathToFileURL(path.join(tmp.path, "plugin")).href)
  })

  test("resolves plugin directories without package.json to index.ts", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        const plugin = path.join(dir, "plugin")
        await fs.mkdir(plugin, { recursive: true })
        await Filesystem.write(path.join(plugin, "index.ts"), "export default {}")
      },
    })

    const file = path.join(tmp.path, "stodex.json")
    const hit = await ConfigPlugin.resolvePluginSpec("./plugin", file)
    expect(ConfigPlugin.pluginSpecifier(hit)).toBe(pathToFileURL(path.join(tmp.path, "plugin", "index.ts")).href)
  })
})

describe("deduplicatePluginOrigins", () => {
  const dedupe = (plugins: ConfigPluginV1.Spec[]) =>
    ConfigPlugin.deduplicatePluginOrigins(
      plugins.map((spec) => ({
        spec,
        source: "",
        scope: "global" as const,
      })),
    ).map((item) => item.spec)

  test("removes duplicates keeping higher priority (later entries)", () => {
    const plugins = ["global-plugin@1.0.0", "shared-plugin@1.0.0", "local-plugin@2.0.0", "shared-plugin@2.0.0"]

    const result = dedupe(plugins)

    expect(result).toContain("global-plugin@1.0.0")
    expect(result).toContain("local-plugin@2.0.0")
    expect(result).toContain("shared-plugin@2.0.0")
    expect(result).not.toContain("shared-plugin@1.0.0")
    expect(result.length).toBe(3)
  })

  test("keeps path plugins separate from package plugins", () => {
    const plugins = ["oh-my-stodex@2.4.3", "file:///project/.stodex/plugin/oh-my-stodex.js"]

    const result = dedupe(plugins)

    expect(result).toEqual(plugins)
  })

  test("deduplicates direct path plugins by exact spec", () => {
    const plugins = ["file:///project/.stodex/plugin/demo.ts", "file:///project/.stodex/plugin/demo.ts"]

    const result = dedupe(plugins)

    expect(result).toEqual(["file:///project/.stodex/plugin/demo.ts"])
  })

  test("preserves order of remaining plugins", () => {
    const plugins = ["a-plugin@1.0.0", "b-plugin@1.0.0", "c-plugin@1.0.0"]

    const result = dedupe(plugins)

    expect(result).toEqual(["a-plugin@1.0.0", "b-plugin@1.0.0", "c-plugin@1.0.0"])
  })

  it.effect("loads auto-discovered local plugins as file urls", () =>
    withConfigTree(
      { global: { plugin: ["my-plugin@1.0.0"] } },
      Effect.gen(function* () {
        const test = yield* TestInstance
        yield* FSUtil.use.writeWithDirs(
          path.join(test.directory, ".stodex", "plugin", "my-plugin.js"),
          "export default {}",
        )

        const plugins = (yield* Config.use.get()).plugin ?? []
        expect(plugins.some((p) => ConfigPlugin.pluginSpecifier(p) === "my-plugin@1.0.0")).toBe(true)
        expect(plugins.some((p) => ConfigPlugin.pluginSpecifier(p).startsWith("file://"))).toBe(true)
      }),
    ),
  )
})

describe("STODEX_DISABLE_PROJECT_CONFIG", () => {
  it.instance(
    "skips project config files when flag is set",
    () =>
      withProcessEnv(
        "STODEX_DISABLE_PROJECT_CONFIG",
        "true",
        Effect.gen(function* () {
          const config = yield* Config.use.get()
          expect(config.model).not.toBe("project/model")
          expect(config.username).not.toBe("project-user")
        }),
      ),
    { config: { model: "project/model", username: "project-user" } },
  )

  it.instance("skips project .stodex/ directories when flag is set", () =>
    withProcessEnv(
      "STODEX_DISABLE_PROJECT_CONFIG",
      "true",
      Effect.gen(function* () {
        const test = yield* TestInstance
        yield* FSUtil.use.writeWithDirs(
          path.join(test.directory, ".stodex", "command", "test-cmd.md"),
          "# Test Command\nThis is a test command.",
        )
        const directories = yield* Config.use.directories()
        expect(directories.some((d) => d.startsWith(test.directory))).toBe(false)
      }),
    ),
  )

  it.instance("still loads global config when flag is set", () =>
    withProcessEnv(
      "STODEX_DISABLE_PROJECT_CONFIG",
      "true",
      Effect.gen(function* () {
        const config = yield* Config.use.get()
        expect(config).toBeDefined()
        expect(config.username).toBeDefined()
      }),
    ),
  )

  it.instance(
    "skips relative instructions with warning when flag is set but no config dir",
    () =>
      withProcessEnvs(
        { STODEX_CONFIG_DIR: undefined, STODEX_DISABLE_PROJECT_CONFIG: "true" },
        Effect.gen(function* () {
          const test = yield* TestInstance
          yield* FSUtil.use.writeWithDirs(path.join(test.directory, "CUSTOM.md"), "# Custom Instructions")
          // The relative instruction should be skipped without error
          const config = yield* Config.use.get()
          expect(config).toBeDefined()
        }),
      ),
    { config: { instructions: ["./CUSTOM.md"] } },
  )

  it.instance(
    "STODEX_CONFIG_DIR still works when flag is set",
    () =>
      Effect.gen(function* () {
        const configDir = yield* tmpdirScoped({ config: { model: "configdir/model" } })
        yield* withProcessEnvs(
          { STODEX_DISABLE_PROJECT_CONFIG: "true", STODEX_CONFIG_DIR: configDir },
          Effect.gen(function* () {
            const config = yield* Config.use.get()
            expect(config.model).toBe("configdir/model")
          }),
        )
      }),
    { config: { model: "project/model" } },
  )
})

// Regression for #28206: malformed STODEX_PERMISSION JSON used to crash
// the app on startup with an unhandled SyntaxError. Loading the config with
// an invalid JSON value in this env var should not throw.
describe("STODEX_PERMISSION env var", () => {
  it.instance("does not crash when STODEX_PERMISSION contains invalid JSON", () =>
    withProcessEnv(
      "STODEX_PERMISSION",
      "{invalid",
      Effect.gen(function* () {
        const config = yield* Config.use.get()
        // Regression: load() used to throw before returning anything.
        expect(config).toBeDefined()
      }),
    ),
  )
})

describe("STODEX_CONFIG_CONTENT token substitution", () => {
  it.instance("substitutes {env:} tokens in STODEX_CONFIG_CONTENT", () =>
    withProcessEnv(
      "TEST_CONFIG_VAR",
      "test_api_key_12345",
      withProcessEnv(
        "STODEX_CONFIG_CONTENT",
        JSON.stringify({
          $schema: "https://example.test/stodex.schema.json",
          username: "{env:TEST_CONFIG_VAR}",
        }),
        Effect.gen(function* () {
          const config = yield* Config.use.get()
          expect(config.username).toBe("test_api_key_12345")
        }),
      ),
    ),
  )

  it.instance("substitutes {file:} tokens in STODEX_CONFIG_CONTENT", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* FSUtil.use.writeWithDirs(path.join(test.directory, "api_key.txt"), "secret_key_from_file")
      yield* withProcessEnv(
        "STODEX_CONFIG_CONTENT",
        JSON.stringify({
          $schema: "https://example.test/stodex.schema.json",
          username: "{file:./api_key.txt}",
        }),
        Effect.gen(function* () {
          const config = yield* Config.use.get()
          expect(config.username).toBe("secret_key_from_file")
        }),
      )
    }),
  )
})

// parseManagedPlist unit tests — pure function, no OS interaction

test("parseManagedPlist strips MDM metadata keys", async () => {
  const config = ConfigParse.schema(
    ConfigV1.Info,
    ConfigParse.jsonc(
      await ConfigManaged.parseManagedPlist(
        JSON.stringify({
          PayloadDisplayName: "Stodex Managed",
          PayloadIdentifier: "ai.stodex.managed.test",
          PayloadType: "ai.stodex.managed",
          PayloadUUID: "AAAA-BBBB-CCCC",
          PayloadVersion: 1,
          _manualProfile: true,
          share: "disabled",
          model: "mdm/model",
        }),
      ),
      "test:mobileconfig",
    ),
    "test:mobileconfig",
  )
  expect(config.share).toBe("disabled")
  expect(config.model).toBe("mdm/model")
  // MDM keys must not leak into the parsed config
  expect((config as any).PayloadUUID).toBeUndefined()
  expect((config as any).PayloadType).toBeUndefined()
  expect((config as any)._manualProfile).toBeUndefined()
})

test("parseManagedPlist parses server settings", async () => {
  const config = ConfigParse.schema(
    ConfigV1.Info,
    ConfigParse.jsonc(
      await ConfigManaged.parseManagedPlist(
        JSON.stringify({
          $schema: "https://example.test/stodex.schema.json",
          server: { hostname: "127.0.0.1", mdns: false },
          autoupdate: true,
        }),
      ),
      "test:mobileconfig",
    ),
    "test:mobileconfig",
  )
  expect(config.server?.hostname).toBe("127.0.0.1")
  expect(config.server?.mdns).toBe(false)
  expect(config.autoupdate).toBe(true)
})

test("parseManagedPlist parses permission rules", async () => {
  const config = ConfigParse.schema(
    ConfigV1.Info,
    ConfigParse.jsonc(
      await ConfigManaged.parseManagedPlist(
        JSON.stringify({
          $schema: "https://example.test/stodex.schema.json",
          permission: {
            "*": "ask",
            bash: { "*": "ask", "rm -rf *": "deny", "curl *": "deny" },
            grep: "allow",
            glob: "allow",
            webfetch: "ask",
            "~/.ssh/*": "deny",
          },
        }),
      ),
      "test:mobileconfig",
    ),
    "test:mobileconfig",
  )
  expect(config.permission?.["*"]).toBe("ask")
  expect(config.permission?.grep).toBe("allow")
  expect(config.permission?.webfetch).toBe("ask")
  expect(config.permission?.["~/.ssh/*"]).toBe("deny")
  const bash = config.permission?.bash as Record<string, string>
  expect(bash?.["rm -rf *"]).toBe("deny")
  expect(bash?.["curl *"]).toBe("deny")
})

test("parseManagedPlist parses enabled_providers", async () => {
  const config = ConfigParse.schema(
    ConfigV1.Info,
    ConfigParse.jsonc(
      await ConfigManaged.parseManagedPlist(
        JSON.stringify({
          $schema: "https://example.test/stodex.schema.json",
          enabled_providers: ["anthropic", "google"],
        }),
      ),
      "test:mobileconfig",
    ),
    "test:mobileconfig",
  )
  expect(config.enabled_providers).toEqual(["anthropic", "google"])
})

test("parseManagedPlist handles empty config", async () => {
  const config = ConfigParse.schema(
    ConfigV1.Info,
    ConfigParse.jsonc(
      await ConfigManaged.parseManagedPlist(JSON.stringify({ $schema: "https://example.test/stodex.schema.json" })),
      "test:mobileconfig",
    ),
    "test:mobileconfig",
  )
  expect(config.$schema).toBe("https://example.test/stodex.schema.json")
})

describe("config scanner directory discovery", () => {
  const patterns = [
    "{command,commands}/**/*.md",
    "{agent,agents}/**/*.md",
    "{mode,modes}/*.md",
    "{plugin,plugins}/*.{ts,js}",
  ]

  function scansIn(calls: ReadonlyArray<Parameters<typeof Glob.scan>>, dir: string) {
    return calls.filter(([pattern, options]) => options?.cwd === dir && patterns.includes(pattern)).map(([pattern]) => pattern)
  }

  it.effect("only scans present trees and observes additions and removals after project invalidation", () =>
    withConfigTree({ project: { command: { layered: { template: "from project JSON" } } }, local: {} }, Effect.gen(function* () {
      const instance = yield* TestInstance
      const config = yield* Config.Service
      const filesystem = yield* FSUtil.Service
      const dir = path.join(instance.directory, ".stodex")
      const scan = spyOn(Glob, "scan")
      const read = spyOn(filesystem, "readDirectoryEntries")
      try {
        expect((yield* config.get()).command?.layered?.template).toBe("from project JSON")
        expect(scansIn(scan.mock.calls, dir)).toEqual([])
        expect(read.mock.calls.filter(([target]) => target === dir)).toHaveLength(1)

        yield* filesystem.writeWithDirs(path.join(dir, "command/layered.md"), "markdown wins")
        yield* config.invalidate("project")
        scan.mockClear()
        read.mockClear()
        expect((yield* config.get()).command?.layered?.template).toBe("markdown wins")
        expect(scansIn(scan.mock.calls, dir)).toEqual([patterns[0]])
        expect(read.mock.calls.filter(([target]) => target === dir)).toHaveLength(1)

        const files = {
          "commands/second-command.md": "plural command",
          "agents/second-agent.md": "plural agent",
          "agent/shared.md": "agent body",
          "mode/shared.md": "mode wins",
          "modes/second-mode.md": "plural mode",
          "plugin/local.js": "export default () => ({})",
        }
        for (const [name, body] of Object.entries(files)) yield* filesystem.writeWithDirs(path.join(dir, name), body)
        const linked = path.join(instance.directory, "linked-plugin-files")
        yield* filesystem.writeWithDirs(path.join(linked, "linked.js"), "export default () => ({})")
        yield* Effect.promise(() => fs.symlink(linked, path.join(dir, "plugins"), process.platform === "win32" ? "junction" : "dir"))
        yield* config.invalidate("project")
        scan.mockClear()
        read.mockClear()
        const loaded = yield* config.get()
        expect(scansIn(scan.mock.calls, dir)).toEqual(patterns)
        expect(read.mock.calls.filter(([target]) => target === dir)).toHaveLength(1)
        expect(loaded.command?.["second-command"]?.template).toBe("plural command")
        expect(loaded.agent?.["second-agent"]?.prompt).toBe("plural agent")
        expect(loaded.agent?.shared).toMatchObject({ prompt: "mode wins", mode: "primary" })
        expect(loaded.agent?.["second-mode"]).toMatchObject({ prompt: "plural mode", mode: "primary" })
        const plugins = ["plugin/local.js", "plugins/linked.js"].map((item) => pathToFileURL(path.join(dir, item)).href)
        expect(loaded.plugin).toEqual(expect.arrayContaining(plugins))
        for (const spec of plugins) {
          expect(loaded.plugin_origins).toContainEqual(expect.objectContaining({ spec, source: dir, scope: "local" }))
        }

        for (const name of ["command", "commands", "agent", "agents", "mode", "modes", "plugin", "plugins"]) {
          yield* Effect.promise(() => fs.rename(path.join(dir, name), path.join(dir, "disabled-" + name)))
        }
        yield* config.invalidate("project")
        scan.mockClear()
        read.mockClear()
        const removed = yield* config.get()
        expect(scansIn(scan.mock.calls, dir)).toEqual([])
        expect(read.mock.calls.filter(([target]) => target === dir)).toHaveLength(1)
        expect(removed.command?.layered?.template).toBe("from project JSON")
        expect(removed.command?.["second-command"]).toBeUndefined()
        expect(removed.agent?.shared).toBeUndefined()
        for (const spec of plugins) expect(removed.plugin).not.toContain(spec)

        // Case-sensitive and case-insensitive filesystems differ in what the
        // original glob finds. Either way an ambiguous entry still runs it.
        yield* filesystem.writeWithDirs(path.join(dir, "PLuGinS"), "regular file")
        yield* config.invalidate("project")
        scan.mockClear()
        const conservative = yield* config.get()
        expect(scansIn(scan.mock.calls, dir)).toEqual([patterns[3]])
        for (const spec of plugins) expect(conservative.plugin).not.toContain(spec)
      } finally {
        read.mockRestore()
        scan.mockRestore()
      }
    })),
  )

  it.effect("falls back to all scanners when enumeration fails and preserves per-file diagnostics", () =>
    withConfigTree({ local: {} }, Effect.gen(function* () {
      const dir = path.join((yield* TestInstance).directory, ".stodex")
      const filesystem = yield* FSUtil.Service
      const config = yield* Config.Service
      const notDirectory = path.join(dir, "not-a-directory")
      const invalid = path.join(dir, "agents/invalid.md")
      yield* filesystem.writeWithDirs(notDirectory, "real ENOTDIR fixture")
      yield* filesystem.writeWithDirs(invalid, "---\nmode: invalid-mode\n---\ninvalid agent")
      yield* filesystem.writeWithDirs(path.join(dir, "command/visible.md"), "still accessible")
      const read = filesystem.readDirectoryEntries
      const observation = spyOn(filesystem, "readDirectoryEntries").mockImplementation((target) =>
        read(target === dir ? notDirectory : target))
      const scan = spyOn(Glob, "scan")
      try {
        const loaded = yield* config.get()
        expect(scansIn(scan.mock.calls, dir)).toEqual(patterns)
        expect(observation.mock.calls.filter(([target]) => target === dir)).toHaveLength(1)
        expect(loaded.command?.visible?.template).toBe("still accessible")
        expect(loaded.agent?.invalid).toBeUndefined()
        expect((yield* config.diagnostics()).agentParseErrors).toContainEqual(expect.objectContaining({
          path: invalid,
          error: expect.any(String),
        }))
      } finally {
        scan.mockRestore()
        observation.mockRestore()
      }
    })),
  )
})
