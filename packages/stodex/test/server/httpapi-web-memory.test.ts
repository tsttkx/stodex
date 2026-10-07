import { afterEach, expect } from "bun:test"
import path from "node:path"
import { mkdir, symlink, unlink } from "node:fs/promises"
import { Effect, Layer, Schema } from "effect"
import { WebMemory } from "@stodex-ai/schema/web-memory"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Database } from "@stodex-ai/core/database/database"
import { SessionTable, SessionInputTable, SessionMessageTable } from "@stodex-ai/core/session/sql"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { Global } from "@stodex-ai/core/global"
import { Session } from "@/session/session"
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
    AppNodeBuilder.build(
      LayerNode.group([InstanceStore.node, Project.node, Session.node, Database.node, CrossSpawnSpawner.node]),
      [[InstanceStore.bootstrapNode, Layer.succeed(InstanceBootstrap.Service, { run: Effect.void })]],
    ),
  ),
)
afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})
const fileURL = (file: string) => `/web/memory/file?path=${encodeURIComponent(file)}`
const folderURL = (file: string) => `/web/memory/folder?path=${encodeURIComponent(file)}`
const save = (directory: string, file: string, content: string, expectedContent = "", expectedExists = false) =>
  requestInDirectory("/web/memory/file", directory, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: file, content, expectedContent, expectedExists }),
  })

it.live(
  "User memory is an explicit approved global file and unrelated global paths remain blocked",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ config: { enabled_providers: [], autoMemoryEnabled: false } })
      const global = Global.make()
      const file = path.join(global.config, "STODEX.md")
      const existed = yield* Effect.promise(() => Bun.file(file).exists())
      const previous = existed ? yield* Effect.promise(() => Bun.file(file).text()) : ""
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          existed ? Bun.write(file, previous).then(() => undefined) : unlink(file).catch(() => undefined),
        ),
      )
      const response = yield* save(directory, file, "User instructions from authorized editor", previous, existed)
      expect(response.status).toBe(200)
      yield* response.text
      const read = yield* requestInDirectory(fileURL(file), directory)
      expect(Schema.decodeUnknownSync(WebMemory.Content)(yield* read.json).content).toBe(
        "User instructions from authorized editor",
      )
      const unrelated = yield* requestInDirectory(fileURL(path.join(global.config, "stodex.json")), directory)
      expect(unrelated.status).toBe(400)
      yield* unrelated.text
    }),
  30_000,
)

it.live(
  "Memory lists the actual CLI sources without creating sessions or memory files",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ config: { enabled_providers: [], autoMemoryEnabled: false } })
      const db = yield* Database.Service
      const before = yield* db.db.select().from(SessionTable).all().pipe(Effect.orDie)
      const response = yield* requestInDirectory("/web/memory", directory)
      expect(response.status).toBe(200)
      const data = Schema.decodeUnknownSync(WebMemory.Panel)(yield* response.json)
      expect(data.files).toContainEqual(
        expect.objectContaining({ path: path.join(directory, "STODEX.md"), type: "Project", exists: false }),
      )
      expect(data.files.some((item) => item.type === "User")).toBe(true)
      expect(data.folders).toEqual([])
      expect(data.autoMemoryEnabled).toBe(false)
      expect(data.files.every((item) => !("content" in item))).toBe(true)
      expect(yield* Effect.promise(() => Bun.file(path.join(directory, "STODEX.md")).exists())).toBe(false)
      expect(yield* db.db.select().from(SessionTable).all().pipe(Effect.orDie)).toEqual(before)
      expect(yield* db.db.select().from(SessionInputTable).all().pipe(Effect.orDie)).toEqual([])
      expect(yield* db.db.select().from(SessionMessageTable).all().pipe(Effect.orDie)).toEqual([])
    }),
  30_000,
)

it.live(
  "Memory creates only recognized new STODEX.md and protects existence/content conflicts",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ config: { enabled_providers: [], autoMemoryEnabled: false } })
      const file = path.join(directory, "STODEX.md")
      const missing = yield* requestInDirectory(fileURL(file), directory)
      expect(Schema.decodeUnknownSync(WebMemory.Content)(yield* missing.json)).toEqual({
        path: file,
        exists: false,
        content: "",
      })
      const created = yield* save(directory, file, "# 项目记忆\r\nKeep exact newlines\r\n")
      expect(created.status).toBe(200)
      yield* created.text
      const staleMissing = yield* save(directory, file, "overwrite newly created")
      expect(staleMissing.status).toBe(409)
      yield* staleMissing.text
      const edited = yield* save(directory, file, "updated\n", "# 项目记忆\r\nKeep exact newlines\r\n", true)
      expect(edited.status).toBe(200)
      yield* edited.text
      const conflict = yield* save(directory, file, "stale edit", "old", true)
      expect(conflict.status).toBe(409)
      yield* conflict.text
      const binary = yield* save(directory, file, "invalid\0text", "updated\n", true)
      expect(binary.status).toBe(400)
      yield* binary.text
      expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("updated\n")
      const arbitrary = yield* save(directory, path.join(directory, "unrecognized.md"), "must not create")
      expect(arbitrary.status).toBe(400)
      yield* arbitrary.text
      expect(yield* Effect.promise(() => Bun.file(path.join(directory, "unrecognized.md")).exists())).toBe(false)
    }),
  30_000,
)

it.live(
  "Memory reads full auto-memory and browses only approved roots without arbitrary creation",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({
        config: {
          enabled_providers: [],
          autoMemoryEnabled: true,
          agent: { notes: { mode: "subagent", memory: "project" } },
        },
      })
      const response = yield* requestInDirectory("/web/memory", directory)
      const data = Schema.decodeUnknownSync(WebMemory.Panel)(yield* response.json)
      const root = data.folders.find((item) => item.scope === "auto")!.path
      expect(data.folders.some((item) => item.label === "notes" && item.scope === "project")).toBe(true)
      const file = path.join(root, "MEMORY.md")
      const content = Array.from({ length: 310 }, (_, index) => `entry ${index}: keep full editable text`).join("\n")
      yield* Effect.promise(() => Bun.write(file, content))
      yield* Effect.addFinalizer(() => Effect.promise(() => unlink(file)))
      const read = yield* requestInDirectory(fileURL(file), directory)
      expect(read.status).toBe(200)
      expect(Schema.decodeUnknownSync(WebMemory.Content)(yield* read.json).content).toBe(content)
      const browse = yield* requestInDirectory(folderURL(root), directory)
      expect(Schema.decodeUnknownSync(WebMemory.Listing)(yield* browse.json).entries).toContainEqual({
        name: "MEMORY.md",
        path: file,
        type: "file",
      })
      const parent = yield* requestInDirectory(folderURL(path.dirname(root)), directory)
      expect(parent.status).toBe(400)
      yield* parent.text
      const absent = yield* save(directory, path.join(root, "new-topic.md"), "unsupported arbitrary creation")
      expect(absent.status).toBe(400)
      yield* absent.text
      const internal = path.join(root, ".consolidate-lock")
      yield* Effect.promise(() => Bun.write(internal, "internal state"))
      yield* Effect.addFinalizer(() => Effect.promise(() => unlink(internal)))
      const hidden = yield* requestInDirectory(fileURL(internal), directory)
      expect(hidden.status).toBe(400)
      yield* hidden.text
      const hiddenWrite = yield* save(directory, internal, "must not change", "internal state", true)
      expect(hiddenWrite.status).toBe(400)
      yield* hiddenWrite.text
      expect(yield* Effect.promise(() => Bun.file(internal).text())).toBe("internal state")
      const other = yield* tmpdirScoped({ config: { enabled_providers: [], autoMemoryEnabled: false } })
      const foreign = yield* requestInDirectory(fileURL(path.join(directory, "STODEX.md")), other)
      expect(foreign.status).toBe(400)
      yield* foreign.text
    }),
  30_000,
)

it.live(
  "Memory rejects a junction in an ancestor of the agent memory root",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({
        config: {
          enabled_providers: [],
          autoMemoryEnabled: true,
          agent: { notes: { mode: "subagent", memory: "project" } },
        },
      })
      const external = yield* tmpdirScoped()
      const linkPath = path.join(directory, ".stodex", "agent-memory")
      yield* Effect.promise(async () => {
        await mkdir(path.dirname(linkPath), { recursive: true })
        await Bun.write(path.join(external, "notes", "private.md"), "outside agent memory")
        await symlink(external, linkPath, process.platform === "win32" ? "junction" : "dir")
      })
      yield* Effect.addFinalizer(() => Effect.promise(() => unlink(linkPath)))
      const read = yield* requestInDirectory(fileURL(path.join(linkPath, "notes", "private.md")), directory)
      expect(read.status).toBe(400)
      yield* read.text
      const write = yield* save(
        directory,
        path.join(linkPath, "notes", "private.md"),
        "unsafe",
        "outside agent memory",
        true,
      )
      expect(write.status).toBe(400)
      yield* write.text
      expect(yield* Effect.promise(() => Bun.file(path.join(external, "notes", "private.md")).text())).toBe(
        "outside agent memory",
      )
    }),
  30_000,
)

it.live(
  "Memory concurrent saves preserve exactly one winner and reject stale content",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ config: { enabled_providers: [], autoMemoryEnabled: false } })
      const file = path.join(directory, "STODEX.md")
      yield* Effect.promise(() => Bun.write(file, "initial"))
      const results = yield* Effect.all(
        [save(directory, file, "first", "initial", true), save(directory, file, "second", "initial", true)],
        { concurrency: "unbounded" },
      )
      expect(results.map((item) => item.status).sort()).toEqual([200, 409])
      yield* Effect.all(results.map((item) => item.text))
      expect(["first", "second"]).toContain(yield* Effect.promise(() => Bun.file(file).text()))
    }),
  30_000,
)

it.live(
  "Memory blocks directory links inside recognized roots and preserves external targets",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({
        config: {
          enabled_providers: [],
          autoMemoryEnabled: true,
          agent: { notes: { mode: "subagent", memory: "project" } },
        },
      })
      const external = yield* tmpdirScoped()
      const folder = path.join(directory, ".stodex", "agent-memory", "notes")
      const child = path.join(folder, "linked")
      const sentinel = path.join(external, "private.md")
      yield* Effect.promise(async () => {
        await mkdir(folder, { recursive: true })
        await Bun.write(sentinel, "keep external")
        await symlink(external, child, process.platform === "win32" ? "junction" : "dir")
      })
      yield* Effect.addFinalizer(() => Effect.promise(() => unlink(child)))
      const browse = yield* requestInDirectory(folderURL(child), directory)
      expect(browse.status).toBe(400)
      yield* browse.text
      const read = yield* requestInDirectory(fileURL(path.join(child, "private.md")), directory)
      expect(read.status).toBe(400)
      yield* read.text
      const write = yield* save(directory, path.join(child, "private.md"), "unsafe", "keep external", true)
      expect(write.status).toBe(400)
      yield* write.text
      expect(yield* Effect.promise(() => Bun.file(sentinel).text())).toBe("keep external")
    }),
  30_000,
)

it.live(
  "Memory exposes environment-forced auto-memory truth and its lock without changing config",
  () =>
    Effect.gen(function* () {
      const old = process.env.STODEX_DISABLE_AUTO_MEMORY
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (old === undefined) delete process.env.STODEX_DISABLE_AUTO_MEMORY
          else process.env.STODEX_DISABLE_AUTO_MEMORY = old
        }),
      )
      const directory = yield* tmpdirScoped({ config: { enabled_providers: [], autoMemoryEnabled: false } })
      process.env.STODEX_DISABLE_AUTO_MEMORY = "false"
      const enabled = yield* requestInDirectory("/web/memory", directory)
      const on = Schema.decodeUnknownSync(WebMemory.Panel)(yield* enabled.json)
      expect(on.autoMemoryEnabled).toBe(true)
      expect(on.autoMemoryLocked).toBe(true)
      expect(on.folders.length).toBeGreaterThan(0)
      process.env.STODEX_DISABLE_AUTO_MEMORY = "true"
      const disabled = yield* requestInDirectory("/web/memory", directory)
      const off = Schema.decodeUnknownSync(WebMemory.Panel)(yield* disabled.json)
      expect(off.autoMemoryEnabled).toBe(false)
      expect(off.autoMemoryLocked).toBe(true)
      expect(off.folders).toEqual([])
    }),
  30_000,
)
