import { afterEach, expect } from "bun:test"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { AgentV2 } from "@stodex-ai/core/agent"
import { Location } from "@stodex-ai/core/location"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { Global } from "@stodex-ai/core/global"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { disposeAllInstances, tmpdir, tmpdirScoped } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { testEffect } from "../lib/effect"
import { httpApiLayer, requestInDirectory } from "./httpapi-layer"

const it = testEffect(Layer.unwrap(Effect.gen(function* () {
  // Both the listener's Core services and legacy handlers must see the same
  // settings home. Installing it inside the test is too late for Global.layer.
  const directory = yield* Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (temporary) => Effect.promise(() => temporary[Symbol.asyncDispose]()),
  )
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const previous = process.env.STODEX_CONFIG_DIR
      process.env.STODEX_CONFIG_DIR = directory.path
      return previous
    }),
    (previous) => Effect.sync(() => {
      if (previous !== undefined) {
        process.env.STODEX_CONFIG_DIR = previous
        return
      }
      delete process.env.STODEX_CONFIG_DIR
    }),
  )
  return httpApiLayer
})))

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

for (const source of ["userSettings", "projectSettings", "localSettings", "ordinary"] as const) {
  for (const extension of ["json", "jsonc"]) {
    for (const blocked of [false, true]) {
      it.live(`${source} ${extension} ${blocked ? "blocks" : "allows"} permission changes through ConfigChange`, () =>
        Effect.gen(function* () {
          const directory = yield* tmpdirScoped()
          const marker = path.join(directory, "hook-input.json")
          const file = path.join(
            source === "userSettings"
              ? Global.make().config
              : source === "localSettings" || source === "ordinary"
                ? path.join(directory, ".stodex")
                : directory,
            `stodex.${extension}`,
          )
          const matcher = {
            userSettings: "user_settings",
            projectSettings: "project_settings",
            localSettings: "local_settings",
            ordinary: "local_settings",
          }[source]
          const before = JSON.stringify({
            formatter: false,
            lsp: false,
            permission: { bash: "deny" },
            hooks: {
              ConfigChange: [
                {
                  matcher,
                  hooks: [
                    { type: "command", command: `"${process.execPath.replaceAll("\\", "/")}" ./config-change.cjs` },
                  ],
                },
              ],
            },
          })
          yield* Effect.promise(() => Bun.write(path.join(directory, "stodex.json"), before))
          yield* Effect.promise(() => Bun.write(file, before))
          yield* Effect.promise(() =>
            Bun.write(
              path.join(directory, "config-change.cjs"),
              `const fs = require("node:fs"); fs.writeFileSync("hook-input.json", fs.readFileSync(0, "utf8")); process.exit(${blocked ? 2 : 0});`,
            ),
          )

          const response = yield* requestInDirectory(
            source === "ordinary" ? "/config" : `/config/permission-source/${source}`,
            directory,
            {
              method: source === "ordinary" ? "PATCH" : "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                permission: { bash: "allow" },
                ...(source === "ordinary" ? { permission_mode: "default" } : { permissionMode: "default" }),
              }),
            },
          )
          yield* response.text
          expect(response.status).toBe(blocked ? 500 : 200)
          expect(yield* Effect.promise(() => Bun.file(marker).json())).toMatchObject({
            hook_event_name: "ConfigChange",
            source: matcher,
            file_path: file,
          })
          if (blocked) {
            expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(before)
            return
          }
          expect(yield* Effect.promise(() => Bun.file(file).json())).toMatchObject({
            permission: { bash: "allow" },
            permission_mode: "default",
          })
        }),
      )
    }
  }
}

it.live("an empty first-run template does not intercept migrated user permission settings", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const file = path.join(Global.make().config, "stodex.json")
    const template = path.join(Global.make().config, "stodex.jsonc")
    yield* Effect.promise(() => Bun.write(template, "{}"))
    yield* Effect.promise(() => Bun.write(file, JSON.stringify({ permission: { bash: "deny" }, theme: "dark" })))
    const endpoint = "/config/permission-source/userSettings"
    const before = yield* requestInDirectory(endpoint, directory)
    expect(before.status).toBe(200)
    expect(yield* before.json).toMatchObject({ permission: { bash: "deny" } })
    const changed = yield* requestInDirectory(endpoint, directory, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ permission: { bash: "ask" } }),
    })
    expect(changed.status).toBe(200)
    yield* changed.text
    expect(yield* Effect.promise(() => Bun.file(template).text())).toBe("{}")
    expect(yield* Effect.promise(() => Bun.file(file).json())).toMatchObject({ permission: { bash: "ask" }, theme: "dark" })
  }),
)

it.live("user permission changes refresh other loaded locations without disposing them", () =>
  Effect.gen(function* () {
    const first = yield* tmpdirScoped()
    const second = yield* tmpdirScoped()
    const overridden = yield* tmpdirScoped()
    const directories = [first, second, overridden]
    const disposed: string[] = []
    const onEvent = (event: GlobalEvent) => {
      if (event.payload.type === "server.instance.disposed" && event.directory && directories.includes(event.directory))
        disposed.push(event.directory)
    }
    GlobalBus.on("event", onEvent)
    yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", onEvent)))
    yield* Effect.promise(() =>
      Bun.write(path.join(Global.make().config, "stodex.json"), JSON.stringify({ permission: { bash: "allow" } })),
    )
    for (const directory of directories) {
      yield* Effect.promise(() =>
        Bun.write(
          path.join(directory, "stodex.json"),
          JSON.stringify({
            formatter: false,
            lsp: false,
            ...(directory === overridden ? { permission: { bash: "deny" } } : {}),
          }),
        ),
      )
      const response = yield* requestInDirectory("/api/agent", directory)
      expect(response.status).toBe(200)
      const agents = Schema.decodeUnknownSync(Location.response(Schema.Array(AgentV2.Info)))(yield* response.json)
      expect(
        PermissionV2.evaluate("bash", "echo fixture", agents.data.find((agent) => agent.id === "build")!.permissions)
          .effect,
      ).toBe(directory === overridden ? "deny" : "allow")
    }
    const changed = yield* requestInDirectory("/config/permission-source/userSettings", first, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ permission: { bash: "deny" } }),
    })
    yield* changed.text
    expect(changed.status).toBe(200)
    for (const directory of directories) {
      const response = yield* requestInDirectory("/api/agent", directory)
      expect(response.status).toBe(200)
      const agents = Schema.decodeUnknownSync(Location.response(Schema.Array(AgentV2.Info)))(yield* response.json)
      expect(
        PermissionV2.evaluate("bash", "echo fixture", agents.data.find((agent) => agent.id === "build")!.permissions)
          .effect,
      ).toBe("deny")
    }
    expect(disposed).toEqual([])
  }),
)

for (const source of ["projectSettings", "localSettings"]) {
  it.live(`refreshes loaded V2 permissions for ${source} without disposing the running instance`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const disposed: string[] = []
      const onEvent = (event: GlobalEvent) => {
        if (event.payload.type === "server.instance.disposed" && event.directory === directory) disposed.push(directory)
      }
      GlobalBus.on("event", onEvent)
      yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", onEvent)))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(directory, "stodex.json"),
          JSON.stringify({ formatter: false, lsp: false, permission: { bash: "deny" } }),
        ),
      )
      const before = yield* requestInDirectory("/api/agent", directory)
      expect(before.status).toBe(200)
      const decode = Schema.decodeUnknownSync(Location.response(Schema.Array(AgentV2.Info)))
      const initial = decode(yield* before.json).data.find((agent) => agent.id === "build")!
      expect(PermissionV2.evaluate("bash", "echo fixture", initial.permissions).effect).toBe("deny")
      const response = yield* requestInDirectory(`/config/permission-source/${source}`, directory, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ permission: { bash: "allow" } }),
      })
      yield* response.text
      expect(response.status).toBe(200)
      const after = yield* requestInDirectory("/api/agent", directory)
      expect(after.status).toBe(200)
      const updated = decode(yield* after.json).data.find((agent) => agent.id === "build")!
      expect(PermissionV2.evaluate("bash", "echo fixture", updated.permissions).effect).toBe("allow")
      expect(disposed).toEqual([])
    }),
  )
}
