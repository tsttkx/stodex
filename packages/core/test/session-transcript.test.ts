import { describe, expect, test } from "bun:test"
import { Database } from "@stodex-ai/core/database/database"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { EventV2 } from "@stodex-ai/core/event"
import { Global } from "@stodex-ai/core/global"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionEvent } from "@stodex-ai/core/session/event"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { SessionTranscript } from "@stodex-ai/core/session/transcript"
import { DateTime, Effect } from "effect"
import { rename, rm, rmdir, stat, utimes } from "node:fs/promises"
import path from "node:path"
import { startupEnvironment } from "./fixture/startup-environment"
import { tmpdir } from "./fixture/tmpdir"

const sessionID = SessionV2.ID.make("ses_transcript_test")

const layer = (root: string) =>
  AppNodeBuilder.build(LayerNode.group([EventV2.node, SessionTranscript.node]), [
    [Database.node, Database.layerFromPath(path.join(root, "events.sqlite"))],
    [Global.node, Global.layerWith({ data: root })],
  ])

const publish = (text: string) =>
  EventV2.Service.use((events) =>
    Effect.gen(function* () {
      yield* events.publish(SessionEvent.Synthetic, {
        sessionID,
        messageID: SessionMessage.ID.create(),
        timestamp: yield* DateTime.now,
        text,
      })
    }),
  )

describe("SessionV2 hook transcript", () => {
  test("backfills once, appends live durable events, and rebuilds cleanly after restart", async () => {
    await using tmp = await tmpdir()
    const transcriptPath = await Effect.runPromise(
      Effect.gen(function* () {
        yield* publish("before path")
        const transcripts = yield* SessionTranscript.Service
        const target = yield* transcripts.path(sessionID)
        yield* publish("after path")
        expect(yield* transcripts.path(sessionID)).toBe(target)
        return target
      }).pipe(Effect.scoped, Effect.provide(layer(tmp.path))),
    )

    const first = (await Bun.file(transcriptPath).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(first).toHaveLength(2)
    expect(first.map((event) => event.data.text)).toEqual(["before path", "after path"])
    expect(first.map((event) => event.seq)).toEqual([0, 1])

    await Bun.write(transcriptPath, (await Bun.file(transcriptPath).text()) + "stale partial line\n")
    await Effect.runPromise(
      SessionTranscript.Service.use((transcripts) => transcripts.path(sessionID)).pipe(
        Effect.scoped,
        Effect.provide(layer(tmp.path)),
      ),
    )

    const rebuilt = (await Bun.file(transcriptPath).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(rebuilt).toEqual(first)
  })

  test("repairs a removed directory, same-size replacement, and external truncation before acknowledging an event", async () => {
    await using tmp = await tmpdir()
    await Effect.runPromise(Effect.gen(function* () {
      const transcripts = yield* SessionTranscript.Service
      yield* publish("first")
      const target = yield* transcripts.path(sessionID)
      const initial = yield* Effect.promise(() => Bun.file(target).text())
      yield* Effect.promise(() => rm(target))
      yield* Effect.promise(() => rmdir(path.dirname(target)))
      expect(yield* transcripts.path(sessionID)).toBe(target)
      expect(yield* Effect.promise(() => Bun.file(target).text())).toBe(initial)

      const details = yield* Effect.promise(() => stat(target))
      const replacement = path.join(path.dirname(target), "replacement")
      yield* Effect.promise(() => Bun.write(replacement, Buffer.alloc(Buffer.byteLength(initial), 120)))
      yield* Effect.promise(() => utimes(replacement, details.atime, details.mtime))
      yield* Effect.promise(() => rename(replacement, target))
      yield* publish("after replacement")
      const restored = yield* Effect.promise(() => Bun.file(target).text())
      expect(restored.startsWith(initial)).toBe(true)
      expect(restored.trimEnd().split("\n").map((row) => JSON.parse(row).data.text)).toEqual(["first", "after replacement"])

      const previous = yield* Effect.promise(() => stat(target))
      yield* Effect.promise(() => Bun.write(target, Buffer.alloc(Buffer.byteLength(restored), 120)))
      yield* Effect.promise(() => utimes(target, previous.atime, previous.mtime))
      expect(yield* transcripts.path(sessionID)).toBe(target)
      expect(yield* Effect.promise(() => Bun.file(target).text())).toBe(restored)
      yield* Effect.promise(() => Bun.write(target, "truncated"))
      expect(yield* transcripts.path(sessionID)).toBe(target)
      expect(yield* Effect.promise(() => Bun.file(target).text())).toBe(restored)
    }).pipe(Effect.scoped, Effect.provide(layer(tmp.path))))
  })

  test("paginates long history and concurrently admitted events without gaps or duplicate lines", async () => {
    await using tmp = await tmpdir()
    const target = await Effect.runPromise(Effect.gen(function* () {
      const transcripts = yield* SessionTranscript.Service
      for (let i = 0; i < 513; i++) yield* publish("历史 " + i)
      const target = yield* transcripts.path(sessionID)
      const prefix = yield* Effect.promise(() => Bun.file(target).text())
      expect(prefix.trimEnd().split("\n")).toHaveLength(513)
      yield* Effect.forEach(Array.from({ length: 8 }, (_, i) => i), (i) => publish("concurrent " + i), { concurrency: 4 })
      const text = yield* Effect.promise(() => Bun.file(target).text())
      expect(text.startsWith(prefix)).toBe(true)
      const rows = text.trimEnd().split("\n").map((row) => JSON.parse(row))
      expect(rows.map((row) => row.seq)).toEqual(Array.from({ length: 521 }, (_, i) => i))
      expect(new Set(rows.slice(513).map((row) => row.data.text))).toEqual(new Set(Array.from({ length: 8 }, (_, i) => "concurrent " + i)))
      return target
    }).pipe(Effect.scoped, Effect.provide(layer(tmp.path))))
    const original = await Bun.file(target).text()
    await Bun.write(target, "invalid previous process tail\n")
    const rebuilt = await Effect.runPromise(SessionTranscript.Service.use((transcripts) => transcripts.path(sessionID)).pipe(
      Effect.scoped, Effect.provide(layer(tmp.path)),
    ))
    expect(await Bun.file(rebuilt).text()).toBe(original)
  }, 30_000)

  test("checks caught-up files without opening them and recovers actual partial appends after errors or interruption", async () => {
    await using tmp = await tmpdir()
    const env = await startupEnvironment(tmp.path)
    const run = async (mode: string) => {
      const child = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "fixture/transcript-io.ts"), tmp.path, mode], {
        env, stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(20_000),
      })
      const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect({ code, errors }).toEqual({ code: 0, errors: "" })
      return JSON.parse(output)
    }
    const live = await run("live")
    expect(live.phases.caughtUp).toEqual({ queries: 1, mkdir: 0, open: 0, stat: 1, fstat: 0, append: 0, bytes: 0, close: 0 })
    expect(live.phases.listener).toMatchObject({ queries: 1, open: 1, close: 1, append: 1 })
    expect(live.partialFailed).toBe(true)
    expect(live.interrupted).toBe(true)
    for (const phase of [live.phases.partial, live.phases.cancelled]) {
      expect(phase).toMatchObject({ open: 1, close: 1, append: 1, bytes: 13 })
    }
    expect(live.partialBytes).toHaveLength(13)
    expect(live.interruptedBytes).toHaveLength(13)
    const texts = (data: string) => data.trimEnd().split("\n").map((row) => JSON.parse(row).data.text)
    expect(texts(live.prefix)).toEqual(["seed", "live"])
    expect(texts(live.recovered)).toEqual(["seed", "live", "partial"])
    expect(texts(live.result)).toEqual(["seed", "live", "partial", "interrupted"])
    expect(live.result.startsWith(live.recovered)).toBe(true)

    const timestamp = (await stat(live.target, { bigint: true })).mtimeNs
    const intact = await run("restart")
    expect(intact.phases.restart).toMatchObject({ queries: 1, append: 0, bytes: 0 })
    expect((await stat(live.target, { bigint: true })).mtimeNs).toBe(timestamp)
    await Bun.write(live.target, live.recovered)
    const missing = await run("restart")
    expect(missing.phases.restart).toMatchObject({ queries: 1, append: 1, bytes: Buffer.byteLength(live.result) - Buffer.byteLength(live.recovered) })
    expect(await Bun.file(live.target).text()).toBe(live.result)
    await Bun.write(live.target, live.result.replace('"text":"partial"', '"text":"changed"'))
    expect(await Bun.file(live.target).text()).not.toBe(live.result)
    await run("restart")
    expect(await Bun.file(live.target).text()).toBe(live.result)
    await Bun.write(live.target, live.result + "extraneous tail")
    expect((await run("restart")).phases.restart).toMatchObject({ queries: 1, append: 0, bytes: 0 })
    expect(await Bun.file(live.target).text()).toBe(live.result)
    await Bun.write(live.target, "obsolete mirror from a different process\n")
    const restart = await run("restart")
    expect(restart.phases.restart).toMatchObject({ queries: 1, append: 1, bytes: Buffer.byteLength(live.result) })
    expect(await Bun.file(restart.target).text()).toBe(live.result)
  }, 45_000)
})
