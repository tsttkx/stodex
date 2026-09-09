import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { ProjectV2 } from "@opencode-ai/core/project"
import { AbsolutePath, RelativePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionStore } from "@opencode-ai/core/session/store"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, SessionProjector.node, SessionStore.node, SessionV2.node]),
    [
      [
        ProjectV2.node,
        Layer.succeed(
          ProjectV2.Service,
          ProjectV2.Service.of({
            resolve: () => Effect.succeed({ id: ProjectV2.ID.global, directory: AbsolutePath.make("/project") }),
            directories: () => Effect.succeed([]),
            commit: () => Effect.void,
          }),
        ),
      ],
      [SessionExecution.node, SessionExecution.noopLayer],
    ],
  ),
)

it.effect("filters project sessions by the exact stored subpath", () =>
  Effect.gen(function* () {
    const sessions = yield* SessionV2.Service
    const paths = ["", "alpha", "alpha/child", "alpha2", "beta", "a_%", "abx"]
    const created = yield* Effect.forEach(paths, (subpath) =>
      sessions.create({
        location: { directory: AbsolutePath.make(`/project${subpath ? `/${subpath}` : ""}`) },
      }),
    )
    for (const [index, subpath] of paths.entries()) {
      const listed = yield* sessions.list({ project: ProjectV2.ID.global, subpath: RelativePath.make(subpath) })
      expect(listed.map((session) => session.id)).toEqual([created[index]!.id])
    }
    expect(yield* sessions.list({ project: ProjectV2.ID.global })).toHaveLength(paths.length)
    expect(
      yield* sessions.list({ project: ProjectV2.ID.make("missing-project"), subpath: RelativePath.make("alpha") }),
    ).toEqual([])
    if (process.platform === "win32") {
      expect(
        (yield* sessions.list({ project: ProjectV2.ID.global, subpath: RelativePath.make("alpha\\child") })).map(
          (session) => session.id,
        ),
      ).toEqual([created[2]!.id])
    }
  }),
)

it.effect("applies subpath filtering before pagination and search", () =>
  Effect.gen(function* () {
    const sessions = yield* SessionV2.Service
    yield* Effect.forEach(["alpha", "beta", "alpha", "beta", "alpha"], (subpath, index) =>
      sessions.create({
        title: `Task ${index}`,
        location: { directory: AbsolutePath.make(`/project/${subpath}`) },
      }),
    )
    const input = { project: ProjectV2.ID.global, subpath: RelativePath.make("alpha"), order: "asc" as const }
    const all = yield* sessions.list(input)
    const first = yield* sessions.list({ ...input, limit: 2 })
    expect(first.map((session) => session.id)).toEqual(all.slice(0, 2).map((session) => session.id))
    const second = yield* sessions.list({
      ...input,
      limit: 2,
      anchor: {
        id: first[1]!.id,
        time: first[1]!.time.created.epochMilliseconds,
        direction: "next",
      },
    })
    expect([...first, ...second].map((session) => session.id)).toEqual(all.map((session) => session.id))
    expect((yield* sessions.list({ ...input, search: "Task 4" })).map((session) => session.title)).toEqual(["Task 4"])
    expect(yield* sessions.list({ ...input, search: "Task 1" })).toEqual([])
  }),
)
