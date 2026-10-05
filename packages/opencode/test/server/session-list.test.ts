import { afterEach, describe, expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Session as SessionNs } from "@/session/session"
import { disposeAllInstances, provideInstance, TestInstance } from "../fixture/fixture"
import { mkdir } from "fs/promises"
import path from "path"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { eq } from "drizzle-orm"
import { testEffect } from "../lib/effect"
import { RuntimeFlags } from "@/effect/runtime-flags"

const layer = (experimentalWorkspaces: boolean) =>
  AppNodeBuilder.build(LayerNode.group([Database.node, SessionNs.node, SessionProjector.node]), [
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalWorkspaces })],
  ])
const it = testEffect(layer(false))
const itWorkspaces = testEffect(layer(true))

const withSession = (input?: Parameters<SessionNs.Interface["create"]>[0]) =>
  Effect.acquireRelease(SessionNs.use.create(input), (created) =>
    SessionNs.Service.use((session) => session.remove(created.id).pipe(Effect.ignore)),
  )

afterEach(async () => {
  await disposeAllInstances()
})

describe("session.children", () => {
  it.instance("lightweight metadata keeps only string query sources without inventing fork context", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const parent = yield* withSession({ title: "parent" })
      for (const forkTranscript of [null, {}, { querySource: null }, { querySource: 42 }, { querySource: false }, { querySource: [] }, { querySource: {} }]) {
        const child = yield* withSession({ parentID: parent.id, metadata: { keep: "tag", forkTranscript } })
        expect((yield* session.children(parent.id, { includeForkTranscript: false })).find(entry => entry.id === child.id)?.metadata).toEqual({ keep: "tag" })
        expect((yield* session.list({ includeForkTranscript: false })).find(entry => entry.id === child.id)?.metadata).toEqual({ keep: "tag" })
        expect((yield* session.get(child.id)).metadata).toEqual({ keep: "tag", forkTranscript })
      }
      for (const querySource of ["", "agent:builtin:explore", "internal:\"quoted\"\\source"]) {
        const child = yield* withSession({ parentID: parent.id, metadata: {
          keep: "tag", forkTranscript: { querySource, messages: ["inherited content"], systemPrompt: "system context" },
        } })
        const expected = { keep: "tag", forkTranscript: { querySource } }
        expect((yield* session.children(parent.id, { includeForkTranscript: false })).find(entry => entry.id === child.id)?.metadata).toEqual(expected)
        expect((yield* session.list({ includeForkTranscript: false })).find(entry => entry.id === child.id)?.metadata).toEqual(expected)
      }
    }),
  )

  it.instance("lightweight children omit fork history while preserving metadata and full reads", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const parent = yield* withSession({ title: "parent" })
      const metadata = {
        permissionMode: "auto",
        claudeTag: "keep-tag",
        staticWorkflow: { executionID: "keep-run" },
        forkTranscript: { querySource: "agent:builtin:general", systemPrompt: "system context", messages: [{ text: "history ".repeat(40_000) }] },
      }
      const child = yield* withSession({ parentID: parent.id, title: "large fork", metadata })
      const empty = yield* withSession({ parentID: parent.id, title: "no metadata" })
      const unrelated = yield* withSession({ title: "unrelated", metadata })
      const compact = yield* session.children(parent.id, { includeForkTranscript: false })
      expect(compact.map(entry => entry.id).toSorted()).toEqual([child.id, empty.id].toSorted())
      expect(compact.find(entry => entry.id === unrelated.id)).toBeUndefined()
      expect(compact.find(entry => entry.id === child.id)?.metadata).toEqual({
        permissionMode: "auto",
        claudeTag: "keep-tag",
        staticWorkflow: { executionID: "keep-run" },
        forkTranscript: { querySource: "agent:builtin:general" },
      })
      expect(compact.find(entry => entry.id === empty.id)?.metadata).toEqual(empty.metadata)
      expect(JSON.stringify(compact).length).toBeLessThan(2_000)
      expect((yield* session.get(child.id)).metadata).toEqual(metadata)
      expect((yield* session.children(parent.id)).find(entry => entry.id === child.id)?.metadata).toEqual(metadata)
      expect((yield* session.children(parent.id, { includeForkTranscript: true })).find(entry => entry.id === child.id)?.metadata).toEqual(metadata)
    }),
  )
})

describe("session.list", () => {
  for (const name of ["dir%", "dir_", "dir!"]) {
    it.instance(`treats special characters in the path prefix literally: ${name}`, () =>
      Effect.gen(function* () {
        const session = yield* SessionNs.Service
        const database = yield* Database.Service
        const current = yield* withSession({ title: "current" })
        const child = yield* withSession({ title: "child" })
        const sibling = yield* withSession({ title: "sibling" })
        yield* database.db.update(SessionTable).set({ path: name }).where(eq(SessionTable.id, current.id))
        yield* database.db
          .update(SessionTable)
          .set({ path: `${name}/child` })
          .where(eq(SessionTable.id, child.id))
        yield* database.db.update(SessionTable).set({ path: "dirX/child" }).where(eq(SessionTable.id, sibling.id))
        const ids = (yield* session.list({ path: name })).map((item) => item.id)
        expect(ids).toContain(current.id)
        expect(ids).toContain(child.id)
        expect(ids).not.toContain(sibling.id)
      }),
    )
  }

  it.instance("lightweight lists omit fork history without changing the stored session", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const metadata = {
        permissionMode: "auto",
        claudeTag: "keep-tag",
        staticWorkflow: { executionID: "keep-run" },
        forkTranscript: { querySource: "agent:builtin:general", systemPrompt: "system context", messages: [{ text: "history ".repeat(40_000) }] },
      }
      const child = yield* withSession({ title: "large fork", metadata })
      const empty = yield* withSession({ title: "no metadata" })
      const compact = yield* session.list({ includeForkTranscript: false })
      const summary = compact.find((entry) => entry.id === child.id)
      expect(summary?.metadata).toEqual({
        permissionMode: "auto",
        claudeTag: "keep-tag",
        staticWorkflow: { executionID: "keep-run" },
        forkTranscript: { querySource: "agent:builtin:general" },
      })
      expect(compact.find((entry) => entry.id === empty.id)?.metadata).toEqual(empty.metadata)
      expect(JSON.stringify(summary).length).toBeLessThan(2_000)
      expect((yield* session.get(child.id)).metadata).toEqual(metadata)
      expect((yield* session.list()).find((entry) => entry.id === child.id)?.metadata).toEqual(metadata)
      expect((yield* session.list({ includeForkTranscript: true })).find((entry) => entry.id === child.id)?.metadata).toEqual(metadata)
    }),
  )

  it.instance(
    "does not filter by directory when directory is omitted",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        yield* Effect.promise(() => mkdir(path.join(test.directory, "packages", "opencode"), { recursive: true }))
        yield* Effect.promise(() => mkdir(path.join(test.directory, "packages", "app"), { recursive: true }))

        const root = yield* withSession({ title: "root" })
        const parent = yield* withSession({ title: "parent" }).pipe(
          provideInstance(path.join(test.directory, "packages")),
        )
        const current = yield* withSession({ title: "current" }).pipe(
          provideInstance(path.join(test.directory, "packages", "opencode")),
        )
        const sibling = yield* withSession({ title: "sibling" }).pipe(
          provideInstance(path.join(test.directory, "packages", "app")),
        )

        const ids = (yield* SessionNs.use.list()).map((session) => session.id)
        expect(ids).toContain(root.id)
        expect(ids).toContain(parent.id)
        expect(ids).toContain(current.id)
        expect(ids).toContain(sibling.id)
      }),
    { git: true },
  )

  it.instance(
    "filters by directory when directory is provided",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        yield* Effect.promise(() => mkdir(path.join(test.directory, "packages", "opencode"), { recursive: true }))
        yield* Effect.promise(() => mkdir(path.join(test.directory, "packages", "app"), { recursive: true }))

        const root = yield* withSession({ title: "root" })
        const parent = yield* withSession({ title: "parent" }).pipe(
          provideInstance(path.join(test.directory, "packages")),
        )
        const current = yield* withSession({ title: "current" }).pipe(
          provideInstance(path.join(test.directory, "packages", "opencode")),
        )
        const sibling = yield* withSession({ title: "sibling" }).pipe(
          provideInstance(path.join(test.directory, "packages", "app")),
        )

        const ids = (yield* SessionNs.Service.use((session) =>
          session.list({ directory: path.join(test.directory, "packages", "opencode") }),
        )).map((session) => session.id)
        expect(ids).not.toContain(root.id)
        expect(ids).not.toContain(parent.id)
        expect(ids).toContain(current.id)
        expect(ids).not.toContain(sibling.id)
      }),
    { git: true },
  )

  itWorkspaces.instance(
    "filters by directory when experimental workspaces are enabled",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        yield* Effect.promise(() => mkdir(path.join(test.directory, "packages", "opencode"), { recursive: true }))
        yield* Effect.promise(() => mkdir(path.join(test.directory, "packages", "app"), { recursive: true }))

        const current = yield* withSession({ title: "current" }).pipe(
          provideInstance(path.join(test.directory, "packages", "opencode")),
        )
        const sibling = yield* withSession({ title: "sibling" }).pipe(
          provideInstance(path.join(test.directory, "packages", "app")),
        )

        const ids = (yield* SessionNs.Service.use((session) =>
          session.list({ directory: path.join(test.directory, "packages", "opencode") }),
        )).map((session) => session.id)
        expect(ids).toContain(current.id)
        expect(ids).not.toContain(sibling.id)
      }),
    { git: true },
  )

  it.instance(
    "matches a session regardless of directory separator on Windows",
    () =>
      Effect.gen(function* () {
        if (process.platform !== "win32") return
        const test = yield* TestInstance
        const dir = path.join(test.directory, "packages", "opencode")
        yield* Effect.promise(() => mkdir(dir, { recursive: true }))

        const created = yield* withSession({ title: "separator" }).pipe(provideInstance(dir))

        // A forward-slash query (e.g. from the SDK/HTTP layer) must still find it —
        // this is the regression: backslash-stored vs forward-slash-queried.
        const forwardIDs = (yield* SessionNs.Service.use((session) =>
          session.list({ directory: dir.replaceAll("\\", "/") }),
        )).map((session) => session.id)
        expect(forwardIDs).toContain(created.id)

        // The native form must keep matching too.
        const nativeIDs = (yield* SessionNs.Service.use((session) => session.list({ directory: dir }))).map(
          (session) => session.id,
        )
        expect(nativeIDs).toContain(created.id)
      }),
    { git: true },
  )

  it.instance(
    "filters by path and ignores directory when path is provided",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        yield* Effect.promise(() =>
          mkdir(path.join(test.directory, "packages", "opencode", "src", "deep"), { recursive: true }),
        )
        yield* Effect.promise(() => mkdir(path.join(test.directory, "packages", "app"), { recursive: true }))

        const parent = yield* withSession({ title: "parent" }).pipe(
          provideInstance(path.join(test.directory, "packages", "opencode")),
        )
        const current = yield* withSession({ title: "current" }).pipe(
          provideInstance(path.join(test.directory, "packages", "opencode", "src")),
        )
        const deeper = yield* withSession({ title: "deeper" }).pipe(
          provideInstance(path.join(test.directory, "packages", "opencode", "src", "deep")),
        )
        const sibling = yield* withSession({ title: "sibling" }).pipe(
          provideInstance(path.join(test.directory, "packages", "app")),
        )

        const pathIDs = (yield* SessionNs.Service.use((session) =>
          session.list({
            directory: path.join(test.directory, "packages", "app"),
            path: "packages/opencode/src",
          }),
        )).map((session) => session.id)
        expect(pathIDs).not.toContain(parent.id)
        expect(pathIDs).toContain(current.id)
        expect(pathIDs).toContain(deeper.id)
        expect(pathIDs).not.toContain(sibling.id)

        if (process.platform === "win32") {
          const windowsPathIDs = (yield* SessionNs.Service.use((session) =>
            session.list({ path: "packages\\opencode\\src" }),
          )).map((session) => session.id)
          expect(windowsPathIDs).toContain(current.id)
          expect(windowsPathIDs).toContain(deeper.id)
        }
      }),
    { git: true },
  )

  it.instance(
    "filters an empty root path by directory across global projects",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const currentDir = path.join(test.directory, "current")
        const siblingDir = path.join(test.directory, "sibling")
        yield* Effect.promise(() => mkdir(currentDir, { recursive: true }))
        yield* Effect.promise(() => mkdir(siblingDir, { recursive: true }))

        const current = yield* withSession({ title: "current-root" }).pipe(provideInstance(currentDir))
        const legacy = yield* withSession({ title: "legacy-root" }).pipe(provideInstance(currentDir))
        const sibling = yield* withSession({ title: "sibling-root" }).pipe(provideInstance(siblingDir))

        const { db } = yield* Database.Service
        yield* db
          .update(SessionTable)
          .set({ path: "current" })
          .where(eq(SessionTable.id, legacy.id))
          .run()
          .pipe(Effect.orDie)

        const ids = (
          yield* SessionNs.Service.use((session) => session.list({ directory: currentDir, path: "" })).pipe(
            provideInstance(currentDir),
          )
        ).map((session) => session.id)
        expect(ids).toContain(current.id)
        expect(ids).toContain(legacy.id)
        expect(ids).not.toContain(sibling.id)
      }),
    { git: false },
  )

  it.instance(
    "falls back to directory when filtering legacy sessions without path",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        yield* Effect.promise(() =>
          mkdir(path.join(test.directory, "packages", "opencode", "src"), { recursive: true }),
        )
        yield* Effect.promise(() => mkdir(path.join(test.directory, "packages", "app"), { recursive: true }))

        const current = yield* withSession({ title: "legacy-current" }).pipe(
          provideInstance(path.join(test.directory, "packages", "opencode", "src")),
        )
        const sibling = yield* withSession({ title: "legacy-sibling" }).pipe(
          provideInstance(path.join(test.directory, "packages", "app")),
        )

        const { db } = yield* Database.Service
        yield* db
          .update(SessionTable)
          .set({ path: null })
          .where(eq(SessionTable.id, current.id))
          .run()
          .pipe(Effect.orDie)
        yield* db
          .update(SessionTable)
          .set({ path: null })
          .where(eq(SessionTable.id, sibling.id))
          .run()
          .pipe(Effect.orDie)

        const pathIDs = (yield* SessionNs.Service.use((session) =>
          session.list({
            directory: path.join(test.directory, "packages", "opencode", "src"),
            path: "packages/opencode/src",
          }),
        )).map((session) => session.id)
        expect(pathIDs).toContain(current.id)
        expect(pathIDs).not.toContain(sibling.id)
      }),
    { git: true },
  )

  it.instance(
    "filters root sessions",
    () =>
      Effect.gen(function* () {
        const root = yield* withSession({ title: "root-session" })
        const child = yield* withSession({ title: "child-session", parentID: root.id })

        const sessions = yield* SessionNs.use.list({ roots: true })
        const ids = sessions.map((session) => session.id)

        expect(ids).toContain(root.id)
        expect(ids).not.toContain(child.id)
      }),
    { git: true },
  )

  it.instance(
    "filters by start time",
    () =>
      Effect.gen(function* () {
        yield* withSession({ title: "new-session" })
        const sessions = yield* SessionNs.Service.use((session) => session.list({ start: Date.now() + 86400000 }))
        expect(sessions.length).toBe(0)
      }),
    { git: true },
  )

  it.instance(
    "filters by search term",
    () =>
      Effect.gen(function* () {
        yield* withSession({ title: "unique-search-term-abc" })
        yield* withSession({ title: "other-session-xyz" })

        const sessions = yield* SessionNs.use.list({ search: "unique-search" })
        const titles = sessions.map((session) => session.title)

        expect(titles).toContain("unique-search-term-abc")
        expect(titles).not.toContain("other-session-xyz")
      }),
    { git: true },
  )

  it.instance(
    "respects limit parameter",
    () =>
      Effect.gen(function* () {
        yield* withSession({ title: "session-1" })
        yield* withSession({ title: "session-2" })
        yield* withSession({ title: "session-3" })

        const sessions = yield* SessionNs.use.list({ limit: 2 })
        expect(sessions.length).toBe(2)
      }),
    { git: true },
  )

  it.instance(
    "includes metadata in listed sessions",
    () =>
      Effect.gen(function* () {
        const meta = { source: "sdk", trace: { id: "abc" } }
        const created = yield* withSession({ title: "meta-session", metadata: meta })

        const listed = (yield* SessionNs.Service.use((session) => session.list({ search: "meta-session" }))).find(
          (item) => item.id === created.id,
        )

        expect(listed?.metadata).toEqual(meta)
      }),
    { git: true },
  )
})
