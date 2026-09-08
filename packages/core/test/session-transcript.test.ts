import { describe, expect, test } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { Global } from "@opencode-ai/core/global"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionTranscript } from "@opencode-ai/core/session/transcript"
import { DateTime, Effect } from "effect"
import path from "node:path"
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
})
