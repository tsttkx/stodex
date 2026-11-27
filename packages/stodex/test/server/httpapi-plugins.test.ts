import { afterEach, expect } from "bun:test"
import path from "node:path"
import { rm } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { Effect, Fiber, Layer, type Config } from "effect"
import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { HttpRouter, type HttpServer, type HttpServerResponse } from "effect/unstable/http"
import { layerWebSocketConstructorGlobal } from "effect/unstable/socket/Socket"
import { ConfigParse } from "@/config/parse"
import { Global } from "@stodex-ai/core/global"
import { publishPersonalPlugin, type PublishInput } from "@stodex-ai/core/plugin/marketplace"
import { disposeAllInstances, tmpdirScoped } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { testEffect } from "../lib/effect"
import { requestInDirectory } from "./httpapi-layer"
import { waitGlobalBusEvent } from "./global-bus"
import { HttpApiApp } from "@/server/routes/instance/httpapi/server"
import { disposeMiddleware } from "@/server/routes/instance/httpapi/lifecycle"

// Include the production after-response lifecycle; the shared HTTP fixture only
// mounts routes and cannot observe instance invalidation after a config write.
// Router registration captures route-local services. The served request effect
// has precisely asHttpEffect's request/scope requirements; opaque route marker
// types must not escape into the Node server layer through middleware inference.
function testNodeServerFixture(
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, unknown>,
): ReturnType<HttpRouter.HttpRouter["asHttpEffect"]> {
  return disposeMiddleware(effect)
}
const servedRoutes: Layer.Layer<never, Config.ConfigError, HttpServer.HttpServer> = HttpRouter.serve(
  HttpApiApp.routes,
  {
    disableListenLog: true,
    disableLogger: true,
    middleware: testNodeServerFixture,
  },
)
const it = testEffect(
  servedRoutes.pipe(
    Layer.provide(layerWebSocketConstructorGlobal),
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provideMerge(NodeServices.layer),
  ),
)
const post = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
})

const isolateGlobalConfig = Effect.gen(function* () {
  // test/preload.ts assigns an isolated XDG_CONFIG_HOME before these imports.
  for (const name of ["stodex.json", "stodex.jsonc", "tui.json", "tui.jsonc"]) {
    const file = path.join(Global.make().config, name)
    const previous = yield* Effect.promise(async () =>
      (await Bun.file(file).exists()) ? Bun.file(file).text() : undefined,
    )
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await (previous === undefined ? rm(file, { force: true }) : Bun.write(file, previous))
      }),
    )
    yield* Effect.promise(() => rm(file, { force: true }))
  }
})

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

it.live("resource settings persist in the selected project and activate in the runtime", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const other = yield* tmpdirScoped()
    const scope = "project"
    const create = (resource: object) => Effect.gen(function* () {
      const response = yield* requestInDirectory("/plugin/resources", directory, post({scope, resources:[resource]}))
      const saved = yield* response.json
      expect({status:response.status,saved}).toMatchObject({status:200,saved:{files:[expect.any(String)]}})
    })
    const skillsPage = "/api/skill?location%5Bdirectory%5D=" + encodeURIComponent(directory)
    expect((yield* requestInDirectory(skillsPage, directory)).status).toBe(200)
    yield* create({kind:"skill",name:"meeting-notes",description:"Read meeting notes",content:"Return the agenda."})
    const visibleSkills = yield* requestInDirectory(skillsPage, directory)
    expect(yield* visibleSkills.json).toMatchObject({data:expect.arrayContaining([expect.objectContaining({name:"meeting-notes"})])})
    const skill = yield* requestInDirectory("/skill",directory)
    expect(yield* skill.json).toContainEqual(expect.objectContaining({name:"meeting-notes"}))
    const template = "Summarize $ARGUMENTS"
    yield* create({kind:"command",name:"agenda",description:"Agenda",content:template})
    const commands = yield* requestInDirectory("/command",directory)
    expect(yield* commands.json).toContainEqual(expect.objectContaining({name:"agenda",template}))
    const duplicate = yield* requestInDirectory("/plugin/resources",directory,post({scope,resources:[{kind:"command",name:"agenda",description:"",content:"Replacement"}]}))
    expect(duplicate.status).toBe(400)
    const imported = "---\ndescription: Saved summary\n---\nWrite $ARGUMENTS"
    yield* create({kind:"command-markdown", name:"imported",content:imported})
    expect(yield* (yield* requestInDirectory("/command",directory)).json).toContainEqual(expect.objectContaining({name:"imported",description:"Saved summary",template:"Write $ARGUMENTS"}))
    yield* create({kind:"mcp",name:"qa-local",config:{type:"local",command:["node"],enabled:false}})
    expect(yield* (yield* requestInDirectory("/mcp",directory)).json).toMatchObject({"qa-local":{status:"disabled"}})
    const origins = yield* requestInDirectory("/plugin/resources/origins",directory)
    expect(yield* origins.json).toEqual(expect.arrayContaining([expect.objectContaining({kind:"command",name:"agenda",scope}),expect.objectContaining({kind:"mcp",name:"qa-local",scope})]))
    const elsewhere = yield* requestInDirectory("/command",other)
    expect(yield* elsewhere.json).not.toContainEqual(expect.objectContaining({name:"agenda"}))
    yield* Effect.promise(() => Bun.write(path.join(directory,"block.cjs"), 'process.stdin.resume();process.stdin.on("end",()=>process.exit(2))'))
    yield* create({kind:"hook",event:"ConfigChange",matcher:"local_settings",config:{type:"command",command:'"'+process.execPath.replaceAll("\\","/")+'" ./block.cjs'}})
    const hooks = yield* requestInDirectory("/web/hooks",directory)
    expect(yield* hooks.json).toMatchObject({hooks:expect.arrayContaining([expect.objectContaining({event:"ConfigChange",matcher:"local_settings"})])})
    const blocked = yield* requestInDirectory("/plugin/resources",directory,post({scope,resources:[{kind:"command",name:"blocked",description:"",content:"Should not be written"}]}))
    expect(yield* blocked.json).toMatchObject({message:expect.stringContaining("ConfigChange blocked")})
    expect(yield* Effect.promise(()=>Bun.file(path.join(directory,".stodex","commands","blocked.md")).exists())).toBe(false)
  }),120_000)

it.live("chat-authored resources are visible in the personal catalog, run only in installed scopes and survive uninstall", () =>
  Effect.gen(function* () {
    yield* isolateGlobalConfig
    const directory = yield* tmpdirScoped()
    const other = yield* tmpdirScoped()
    const id = "qa-" + crypto.randomUUID()
    const base = { id, name: "发行助手", description: "核对发布记录" }
    const skill = { kind: "skill" as const, name: "check", description: "检查记录", content: "核对版本和日期" }
    const prompt = { kind: "prompt" as const, name: "brief", description: "输出简报", content: "整理简报 $ARGUMENTS" }
    const agent = { kind: "agent" as const, name: "review", description: "审阅记录", content: "标记缺失的来源" }
    const publish = (input: PublishInput) => publishPersonalPlugin(Global.make().data, directory, input)
    const first = yield* Effect.promise(() => publish({ ...base, resources: [skill] }))
    expect(first.changed).toBe(true)
    yield* Effect.promise(async () => {
      expect((await publish({ ...base, resources: [skill] })).changed).toBe(false)
      await expect(publish({ ...base, resources: [{ ...skill, content: "conflict" }] })).rejects.toThrow("already exists")
      await expect(publish({ ...base, id: "../escape", resources: [skill] })).rejects.toThrow()
      await expect(publish({ ...base, resources: [skill, skill] })).rejects.toThrow("Duplicate")
      await Promise.all([publish({ ...base, resources: [prompt] }), publish({ ...base, resources: [agent] })])
      await expect(publish({ ...base, expectedRevision: first.revision, resources: [skill] })).rejects.toThrow("changed")
    })
    const catalog = yield* requestInDirectory("/plugin", other)
    expect(yield* catalog.json).toMatchObject({ personal: expect.arrayContaining([expect.objectContaining({ name: base.name, spec: first.spec })]) })
    const details = yield* requestInDirectory("/plugin/details?folder=" + encodeURIComponent(first.spec), directory)
    expect(yield* details.json).toMatchObject({ contributions: {
      skills: [{ name: id + ":check" }], prompts: [{ name: id + ":brief" }], agents: [{ name: id + ":review" }],
    } })
    const runtime = (target: string, enabled: boolean) => Effect.gen(function* () {
      for (const [endpoint, suffix] of [["/skill", "check"], ["/command", "brief"], ["/agent", "review"]]) {
        const response = yield* requestInDirectory(endpoint!, target)
        expect(response.status).toBe(200)
        const rows = (yield* response.json) as { name: string; template?: string; content?: string; mode?: string; prompt?: string }[]
        const row = rows.find((item) => item.name === id + ":" + suffix)
        if (!enabled) expect(row).toBeUndefined()
        if (enabled && suffix === "brief") expect(row?.template).toBe(prompt.content)
        if (enabled && suffix === "review") expect(row).toMatchObject({ mode: "subagent", prompt: agent.content })
        if (enabled && suffix === "check") expect(row).toBeDefined()
      }
      const skillIndex = yield* requestInDirectory("/api/skill?location%5Bdirectory%5D=" + encodeURIComponent(target), target)
      expect(skillIndex.status).toBe(200)
      const skills = (yield* skillIndex.json) as { data: { name: string }[] }
      expect(skills.data.some((item) => item.name === id + ":check")).toBe(enabled)
    })
    yield* runtime(directory, false)
    yield* runtime(other, false)
    for (const scope of ["project", "global"]) {
      const disposed = () => waitGlobalBusEvent({ predicate: (event) => event.directory === directory && event.payload.type === "server.instance.disposed", message: "plugin runtime did not refresh" }).pipe(Effect.forkScoped({ startImmediately: true }))
      const installing = yield* disposed()
      const install = yield* requestInDirectory("/plugin/install", directory, post({ spec: first.spec, scope }))
      expect(install.status).toBe(200)
      const receipt = (yield* install.json) as { items: { file: string; mode: string }[] }
      expect(receipt.items[0]?.mode).toBe("add")
      yield* Fiber.join(installing)
      const cfg = yield* requestInDirectory("/config", directory)
      const loaded = (yield* cfg.json) as { plugin?: string[]; command?: Record<string, unknown>; skills?: { paths: string[] } }
      const actual = yield* requestInDirectory("/plugin", directory)
      const snapshot = (yield* actual.json) as { directory: string; entries: { source: string }[]; errors: string[] }
      expect({ scope, directory: snapshot.directory, config: receipt.items[0]?.file, entries: snapshot.entries, loaded: loaded.plugin }).toMatchObject({
        scope, directory, entries: expect.arrayContaining([expect.objectContaining({ source: receipt.items[0]?.file })]), loaded: expect.arrayContaining([first.spec]),
      })
      expect(loaded.command?.[id + ":brief"]).toMatchObject({ template: prompt.content })
      expect(loaded.skills?.paths.some((folder) => folder.includes("pkg-" + id))).toBe(true)
      yield* runtime(directory, true)
      yield* runtime(other, scope === "global")
      for (const enabled of [false, true]) {
        const source = receipt.items[0]!.file
        const toggling = yield* disposed()
        const response = yield* requestInDirectory("/plugin/toggle", directory, post({ spec: first.spec, source, enabled }))
        expect(yield* response.json).toEqual({ changed: true })
        yield* runtime(directory, enabled)
        yield* runtime(other, scope === "global" && enabled)
        yield* Fiber.join(toggling)
        const repeated = yield* requestInDirectory("/plugin/toggle", directory, post({ spec: first.spec, source, enabled }))
        expect(yield* repeated.json).toEqual({ changed: false })
      }
      if (scope === "project") {
        yield* Effect.promise(() => publish({ ...base, resources: [{ ...prompt, name: "extra" }] }))
        const commands = yield* requestInDirectory("/command", directory)
        expect(yield* commands.json).toContainEqual(expect.objectContaining({ name: id + ":extra" }))
      }
      const removing = yield* disposed()
      const uninstall = yield* requestInDirectory("/plugin/uninstall", directory, post({ spec: first.spec, source: receipt.items[0]!.file }))
      expect(yield* uninstall.json).toEqual({ changed: true })
      yield* Fiber.join(removing)
      yield* runtime(directory, false)
      yield* runtime(other, false)
    }
    const after = yield* requestInDirectory("/plugin", directory)
    const item = ((yield* after.json) as { personal: { id: string; revision: string }[] }).personal.find((row) => row.id === id)!
    expect((yield* requestInDirectory("/plugin/unlist", directory, post({ id, revision: first.revision }))).status).toBe(400)
    expect((yield* requestInDirectory("/plugin/unlist", directory, post({ id, revision: item.revision }))).status).toBe(200)
    const hidden = yield* requestInDirectory("/plugin", other)
    expect(((yield* hidden.json) as { personal: { id: string }[] }).personal.some((row) => row.id === id)).toBe(false)
  }), 120_000)

it.live("publishing a local code plugin lists it before installation and only an installed location executes it", () =>
  Effect.gen(function* () {
    yield* isolateGlobalConfig
    const directory = yield* tmpdirScoped()
    const other = yield* tmpdirScoped()
    const id = "qa-code-" + crypto.randomUUID()
    const source = path.join(directory, "notes")
    const marker = path.join(directory, "plugin-started.txt")
    const toolIDs = () => requestInDirectory("/experimental/tool/ids", directory).pipe(Effect.flatMap((response) => response.json))
    yield* Effect.promise(() => Promise.all([
      Bun.write(path.join(source, "package.json"), JSON.stringify({ name: id, type: "module", exports: { "./server": "./index.js" } })),
      Bun.write(path.join(source, "index.js"), `
import { writeFile } from "node:fs/promises"
import path from "node:path"
export const activate = async ({ directory }) => {
  await writeFile(path.join(directory, "plugin-started.txt"), "activated")
  return { tool: { check_notes: { description: "Check notes", args: {}, execute: async () => "Notes checked" } } }
}
`),
    ]))
    const publish = (target: string) => publishPersonalPlugin(Global.make().data, directory, {
      id, name: "会议记录", description: "本地代码插件", source: target,
    })
    yield* Effect.promise(async () => {
      await expect(publish(other)).rejects.toThrow("current project")
      await expect(publish(directory)).rejects.toThrow()
    })
    const item = yield* Effect.promise(() => publish("./notes"))
    expect(item.spec).toBe(pathToFileURL(source).href)
    const catalog = yield* requestInDirectory("/plugin", other)
    expect(yield* catalog.json).toMatchObject({ personal: expect.arrayContaining([expect.objectContaining({ id, spec: item.spec })]) })
    expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
    expect(yield* toolIDs()).not.toContain("check_notes")
    const disposed = () => waitGlobalBusEvent({
      predicate: (event) => event.directory === directory && event.payload.type === "server.instance.disposed",
      message: "code plugin config did not reload",
    }).pipe(Effect.forkScoped({ startImmediately: true }))
    const installing = yield* disposed()
    const receipt = yield* requestInDirectory("/plugin/install", directory, post({ spec: item.spec, scope: "project" }))
    expect(receipt.status).toBe(200)
    const installed = (yield* receipt.json) as { items: { file: string }[] }
    yield* Fiber.join(installing)
    const enabled = yield* requestInDirectory("/plugin", directory)
    expect(yield* enabled.json).toMatchObject({ errors: [] })
    expect(yield* toolIDs()).toContain("check_notes")
    expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("activated")
    expect(yield* Effect.promise(() => Bun.file(path.join(other, "plugin-started.txt")).exists())).toBe(false)
    const removing = yield* disposed()
    const removed = yield* requestInDirectory("/plugin/uninstall", directory, post({ spec: item.spec, source: installed.items[0]!.file }))
    expect(yield* removed.json).toEqual({ changed: true })
    yield* Fiber.join(removing)
    yield* Effect.promise(() => rm(marker))
    const disabled = yield* requestInDirectory("/plugin", directory)
    expect(yield* disabled.json).toMatchObject({ entries: [], errors: [] })
    expect(yield* toolIDs()).not.toContain("check_notes")
    expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
  }), 60_000)

it.live("plugin details read the selected folder as data in the current instance", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const folder = yield* tmpdirScoped()
    yield* Effect.promise(() => Promise.all([
      Bun.write(path.join(folder, "package.json"), JSON.stringify({ author: "Example", version: "1.2.3" })),
      Bun.write(path.join(folder, "stodex.jsonc"), '{ "mcp": { "notes": { "enabled": true } }, "plugin": ["./absent.js"], }'),
      Bun.write(path.join(folder, "commands", "check.md"), "---\ndescription: Review notes\n---\n"),
      Bun.write(path.join(folder, "agents", "main.md"), "---\nmode: primary\n---\n"),
    ]))
    const url = "/plugin/details?folder=" + encodeURIComponent(folder)
    const response = yield* requestInDirectory(url, directory)
    expect(response.status).toBe(200)
    expect(yield* response.json).toEqual({
      publisher: "Example", version: "1.2.3", contributions: {
        mcp: [{ name: "notes" }], skills: [], commands: [{ name: "check", description: "Review notes" }], agents: [],
      },
    })
    yield* Effect.promise(() => Bun.write(path.join(folder, "package.json"), "{"))
    expect((yield* requestInDirectory(url, directory)).status).toBe(400)
    expect((yield* requestInDirectory("/plugin/details?folder=relative", directory)).status).toBe(400)
  }),
)

it.live(
  "global plugin installation succeeds before disposal and invalidates every loaded project",
  () =>
    Effect.gen(function* () {
      yield* isolateGlobalConfig
      const directory = yield* tmpdirScoped()
      const second = yield* tmpdirScoped()
      const packageDir = path.join(directory, "fixture-global-plugin")
      yield* Effect.promise(() =>
        Bun.write(
          path.join(packageDir, "package.json"),
          JSON.stringify({ name: "isolated-global-plugin", exports: { "./server": "./index.js" } }),
        ),
      )
      yield* Effect.promise(() =>
        Bun.write(path.join(packageDir, "index.js"), "export const fixture = async () => ({})"),
      )
      for (const target of [directory, second]) {
        yield* Effect.promise(() =>
          Bun.write(path.join(target, "stodex.json"), JSON.stringify({ formatter: false, lsp: false })),
        )
        const response = yield* requestInDirectory("/plugin", target)
        expect(response.status).toBe(200)
        yield* response.text
      }
      const disposed = yield* Effect.forEach([directory, second], (target) =>
        waitGlobalBusEvent({
          predicate: (event) => event.payload.type === "server.instance.disposed" && event.directory === target,
          message: `Timed out waiting for plugin invalidation in ${target}`,
        }).pipe(Effect.forkScoped({ startImmediately: true })),
      )
      const response = yield* requestInDirectory(
        "/plugin/install",
        directory,
        post({ spec: "./fixture-global-plugin", scope: "global" }),
      )
      expect(response.status).toBe(200)
      const installed = (yield* response.json) as {
        directory: string
        items: { file: string; kind: string; mode: string }[]
      }
      expect(installed).toMatchObject({
        directory: Global.make().config,
        items: [{ mode: "add", kind: "server" }],
      })
      expect([
        path.join(Global.make().config, "stodex.json"),
        path.join(Global.make().config, "stodex.jsonc"),
      ]).toContain(installed.items[0]!.file)
      // The HTTP client can receive the body while the server is still disposing the loaded instances.
      yield* Effect.forEach(disposed, (event) => Fiber.join(event), { discard: true })
      // Opening the home folder as a project must not turn its user configuration into project settings.
      const source = installed.items[0]!.file
      const spec = pathToFileURL(packageDir).href
      const home = path.dirname(Global.make().config)
      for (const target of [second, home]) {
        const refreshed = yield* requestInDirectory("/plugin", target)
        expect(refreshed.status).toBe(200)
        expect(yield* refreshed.json).toMatchObject({
          entries: expect.arrayContaining([expect.objectContaining({ spec, scope: "global", source })]),
        })
      }
      // Change direction without waiting for background teardown. Projects reopened during the
      // first pass must also observe the final configuration.
      for (const enabled of [false, true, false]) {
        const result = yield* requestInDirectory("/plugin/toggle", home, post({ spec, source, enabled }))
        expect(yield* result.json).toEqual({ changed: true })
        const config = yield* requestInDirectory("/config", second)
        const current = (yield* config.json) as { plugin?: unknown[] }
        expect(current.plugin?.includes(spec) ?? false).toBe(enabled)
      }
      const skillPage = (target: string) => requestInDirectory(
        "/api/skill?location%5Bdirectory%5D=" + encodeURIComponent(target), target)
      for (const target of [directory, second]) expect((yield* skillPage(target)).status).toBe(200)
      const skillFolder = path.join(directory, "shared-skill")
      yield* Effect.promise(() => Bun.write(path.join(skillFolder,"SKILL.md"),
        "---\nname: shared-meeting-notes\ndescription: Take meeting notes\n---\nReturn the agenda.\n"))
      const imported = yield* requestInDirectory("/plugin/resources", directory, post({
        scope: "global", resources: [{ kind: "skill-directory", directory: skillFolder }],
      }))
      expect(imported.status).toBe(200)
      for (const target of [directory, second]) {
        const visible = yield* skillPage(target)
        expect(yield* visible.json).toMatchObject({data:expect.arrayContaining([expect.objectContaining({name:"shared-meeting-notes"})])})
      }
    }),
  30_000,
)

it.live(
  "plugin installer resolves relative paths in the selected project and preserves CLI duplicate behavior",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const packageDir = path.join(directory, "fixture-plugin")
      yield* Effect.promise(() =>
        Bun.write(path.join(directory, "stodex.json"), JSON.stringify({ formatter: false, lsp: false })),
      )
      yield* Effect.promise(() =>
        Bun.write(
          path.join(packageDir, "package.json"),
          JSON.stringify({ name: "web-local-fixture", exports: { "./server": "./index.js", "./tui": "./tui.js" } }),
        ),
      )
      yield* Effect.promise(() =>
        Bun.write(path.join(packageDir, "index.js"), "export const fixture = async () => ({})"),
      )
      yield* Effect.promise(() => Bun.write(path.join(packageDir, "tui.js"), "export const fixture = async () => ({})"))
      const response = yield* requestInDirectory(
        "/plugin/install",
        directory,
        post({ spec: "./fixture-plugin", scope: "project" }),
      )
      expect(response.status).toBe(200)
      expect(yield* response.json).toMatchObject({
        directory: path.join(directory, ".stodex"),
        items: [
          { kind: "server", mode: "add" },
          { kind: "tui", mode: "add" },
        ],
      })
      const spec = pathToFileURL(packageDir).href
      for (const name of ["stodex", "tui"]) {
        const file = path.join(directory, ".stodex", `${name}.json`)
        expect(ConfigParse.jsonc(yield* Effect.promise(() => Bun.file(file).text()), file)).toMatchObject({
          plugin: [spec],
        })
      }
      const duplicate = yield* requestInDirectory(
        "/plugin/install",
        directory,
        post({ spec: "./fixture-plugin", scope: "project" }),
      )
      expect(duplicate.status).toBe(200)
      expect(yield* duplicate.json).toMatchObject({ items: [{ mode: "noop" }, { mode: "noop" }] })
      const listed = yield* requestInDirectory("/plugin", directory)
      expect(listed.status).toBe(200)
      expect(yield* listed.json).toMatchObject({
        entries: expect.arrayContaining([
          expect.objectContaining({
            spec,
            source: path.join(directory, ".stodex", "stodex.json"),
            scope: "project",
            kind: "server",
            editable: true,
          }),
          expect.objectContaining({
            spec,
            source: path.join(directory, ".stodex", "tui.json"),
            scope: "project",
            kind: "tui",
            editable: true,
          }),
        ]),
      })
    }),
  30_000,
)

it.live(
  "uninstall changes only the exact source, retaining tuples, mode, other fields and JSONC comments",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const plugin = path.join(directory, "safe.js")
      yield* Effect.promise(() => Bun.write(plugin, "export const fixture = async () => ({})"))
      const spec = pathToFileURL(plugin).href
      const root = path.join(directory, "stodex.json")
      const local = path.join(directory, ".stodex", "stodex.jsonc")
      const tui = path.join(directory, ".stodex", "tui.jsonc")
      const before = JSON.stringify({ plugin: [[spec, { retained: true }]], formatter: false, lsp: false })
      yield* Effect.promise(() => Bun.write(root, before))
      yield* Effect.promise(() =>
        Bun.write(
          local,
          `{// retain this comment\n"plugin":[${JSON.stringify(spec)}],"permission_mode":"plan","permission":{"bash":"deny"}}`,
        ),
      )
      yield* Effect.promise(() => Bun.write(tui, JSON.stringify({ plugin: [[spec, { custom: "tui" }]] })))
      const response = yield* requestInDirectory("/plugin/uninstall", directory, post({ spec, source: local }))
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({ changed: true })
      expect(yield* Effect.promise(() => Bun.file(root).text())).toBe(before)
      expect(yield* Effect.promise(() => Bun.file(tui).json())).toEqual({ plugin: [[spec, { custom: "tui" }]] })
      const text = yield* Effect.promise(() => Bun.file(local).text())
      expect(text).toContain("// retain this comment")
      expect(ConfigParse.jsonc(text, local)).toEqual({
        plugin: [],
        permission_mode: "plan",
        permission: { bash: "deny" },
      })
    }),
  30_000,
)

it.live(
  "uninstall rejects files outside configured sources and auto-discovered plugins",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const discovered = path.join(directory, ".stodex", "plugins", "safe.js")
      const arbitrary = path.join(directory, "do-not-change.json")
      yield* Effect.promise(() =>
        Bun.write(path.join(directory, "stodex.json"), JSON.stringify({ formatter: false, lsp: false })),
      )
      yield* Effect.promise(() => Bun.write(discovered, "export const fixture = async () => ({})"))
      const before = JSON.stringify({ plugin: [pathToFileURL(discovered).href] })
      yield* Effect.promise(() => Bun.write(arbitrary, before))
      const listed = yield* requestInDirectory("/plugin", directory)
      expect(listed.status).toBe(200)
      expect(yield* listed.json).toMatchObject({
        entries: expect.arrayContaining([
          expect.objectContaining({ spec: pathToFileURL(discovered).href, editable: false }),
        ]),
      })
      for (const source of [arbitrary, path.join(directory, ".stodex")]) {
        const response = yield* requestInDirectory(
          "/plugin/uninstall",
          directory,
          post({ spec: pathToFileURL(discovered).href, source }),
        )
        expect(response.status).toBe(400)
        expect(yield* response.json).toMatchObject({
          message: "Plugin is no longer configured in this editable source",
        })
      }
      expect(yield* Effect.promise(() => Bun.file(arbitrary).text())).toBe(before)
      expect(yield* Effect.promise(() => Bun.file(discovered).exists())).toBe(true)
    }),
  30_000,
)

it.live(
  "invalid local plugin manifests report errors without adding configuration",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        Bun.write(path.join(directory, "stodex.json"), JSON.stringify({ formatter: false, lsp: false })),
      )
      yield* Effect.promise(() =>
        Bun.write(path.join(directory, "empty-plugin", "package.json"), JSON.stringify({ name: "no-entrypoints" })),
      )
      const response = yield* requestInDirectory(
        "/plugin/install",
        directory,
        post({ spec: "./empty-plugin", scope: "project" }),
      )
      expect(response.status).toBe(400)
      expect(yield* response.json).toMatchObject({
        message: expect.stringContaining("No supported plugin entrypoints"),
      })
      expect(yield* Effect.promise(() => Bun.file(path.join(directory, ".stodex", "stodex.jsonc")).exists())).toBe(
        false,
      )
    }),
  30_000,
)

it.live(
  "ConfigChange blocks exact project plugin removal without changing the file",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const plugin = path.join(directory, "safe.js")
      yield* Effect.promise(() => Bun.write(plugin, "export const fixture = async () => ({})"))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(directory, "block.cjs"),
          'process.stdin.resume(); process.stdin.on("end", () => process.exit(2))',
        ),
      )
      const source = path.join(directory, "stodex.json")
      const before = JSON.stringify({
        formatter: false,
        lsp: false,
        plugin: [pathToFileURL(plugin).href],
        hooks: {
          ConfigChange: [
            {
              matcher: "project_settings",
              hooks: [{ type: "command", command: `"${process.execPath.replaceAll("\\", "/")}" ./block.cjs` }],
            },
          ],
        },
      })
      yield* Effect.promise(() => Bun.write(source, before))
      const response = yield* requestInDirectory(
        "/plugin/uninstall",
        directory,
        post({ source, spec: pathToFileURL(plugin).href }),
      )
      expect(response.status).toBe(400)
      expect(yield* response.json).toMatchObject({ message: expect.stringContaining("ConfigChange blocked") })
      expect(yield* Effect.promise(() => Bun.file(source).text())).toBe(before)
    }),
  30_000,
)
