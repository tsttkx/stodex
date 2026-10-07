import { afterEach, expect } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { Effect, Layer, Schema } from "effect"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { Database } from "@stodex-ai/core/database/database"
import { SessionTable, SessionInputTable } from "@stodex-ai/core/session/sql"
import { WebHooks } from "@stodex-ai/schema/web-hooks"
import { InstanceStore } from "@/project/instance-store"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { Project } from "@/project/project"
import { testEffect } from "../lib/effect"
import { disposeAllInstances, tmpdirScoped } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { httpApiLayer, requestInDirectory } from "./httpapi-layer"

const it = testEffect(
  Layer.mergeAll(
    httpApiLayer,
    AppNodeBuilder.build(LayerNode.group([InstanceStore.node, Project.node, Database.node, CrossSpawnSpawner.node]), [
      [InstanceStore.bootstrapNode, Layer.succeed(InstanceBootstrap.Service, { run: Effect.void })],
    ]),
  ),
)

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

it.live(
  "Web hooks reads V2 configured definitions and actual paths without running hooks or creating sessions",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ config: { enabled_providers: [] } })
      const source = path.join(directory, ".stodex", "stodex.json")
      const marker = path.join(directory, "hook-must-not-run.txt")
      yield* Effect.promise(() => mkdir(path.dirname(source), { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          source,
          JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  matcher: "read",
                  hooks: [
                    { type: "command", command: `echo unexpected > "${marker}"`, timeout: 10 },
                    { type: "http", url: "https://hooks.example.test/must-not-request" },
                    { type: "prompt", prompt: "must-not-invoke-model" },
                    { type: "agent", prompt: "must-not-start-agent" },
                  ],
                },
              ],
            },
          }),
        ),
      )
      const database = yield* Database.Service
      const before = yield* database.db.select().from(SessionTable).all().pipe(Effect.orDie)
      const response = yield* requestInDirectory("/web/hooks", directory)
      expect(response.status).toBe(200)
      const result = Schema.decodeUnknownSync(Schema.toCodecJson(WebHooks.Result))(yield* response.json)
      expect(result.disabled).toBe(false)
      const hooks = result.hooks.filter((hook) => hook.path === source)
      expect(hooks).toHaveLength(4)
      expect(hooks.map((hook) => hook.config.type)).toEqual(["command", "http", "prompt", "agent"])
      expect(
        hooks.every((hook) => hook.event === "PreToolUse" && hook.matcher === "read" && hook.source === "file"),
      ).toBe(true)
      expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      expect(yield* database.db.select().from(SessionTable).all().pipe(Effect.orDie)).toEqual(before)
      expect(yield* database.db.select().from(SessionInputTable).all().pipe(Effect.orDie)).toHaveLength(0)
    }),
  30_000,
)

it.live(
  "Web hooks keeps directory ownership and reports disableAllHooks without losing configured definitions",
  () =>
    Effect.gen(function* () {
      const directories = yield* Effect.all([
        tmpdirScoped({ config: { enabled_providers: [] } }),
        tmpdirScoped({ config: { enabled_providers: [] } }),
      ])
      for (const [index, directory] of directories.entries()) {
        yield* Effect.promise(() => mkdir(path.join(directory, ".stodex"), { recursive: true }))
        yield* Effect.promise(() =>
          Bun.write(
            path.join(directory, ".stodex", "stodex.json"),
            JSON.stringify({
              disableAllHooks: index === 0,
              hooks: { Stop: [{ hooks: [{ type: "prompt", prompt: `project-${index}` }] }] },
            }),
          ),
        )
      }
      for (const [index, directory] of directories.entries()) {
        const response = yield* requestInDirectory("/web/hooks", directory)
        expect(response.status).toBe(200)
        const result = Schema.decodeUnknownSync(Schema.toCodecJson(WebHooks.Result))(yield* response.json)
        expect(result.disabled).toBe(index === 0)
        expect(
          result.hooks.some((hook) => hook.config.type === "prompt" && hook.config.prompt === `project-${index}`),
        ).toBe(true)
        expect(
          result.hooks.some((hook) => hook.config.type === "prompt" && hook.config.prompt === `project-${1 - index}`),
        ).toBe(false)
      }
    }),
  30_000,
)
