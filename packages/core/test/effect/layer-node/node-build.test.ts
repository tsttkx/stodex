import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Context, Effect, Layer, LayerMap, Option } from "effect"
import { Node } from "@opencode-ai/core/effect/app-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Location } from "@opencode-ai/core/location"
import { LocationServiceMap } from "@opencode-ai/core/location-service-map"
import type { LocationError, LocationServices } from "@opencode-ai/core/location-services"
import { Project } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { tmpdir } from "../../fixture/tmpdir"

class Value extends Context.Service<Value, { readonly value: string }>()("test/TagValue") {}
class Result extends Context.Service<Result, { readonly value: string }>()("test/TagResult") {}
class CycleA extends Context.Service<CycleA, {}>()("test/NodeBuildA") {}
class CycleB extends Context.Service<CycleB, { readonly directory: AbsolutePath }>()("test/NodeBuildB") {}

describe("node build", () => {
  test("global-only graphs do not import the session runner or location service registry", async () => {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "-e",
        `
        const { Effect } = await import("effect")
        const { AppNodeBuilder } = await import("./src/effect/app-node-builder")
        const { Global } = await import("./src/global")
        await Effect.runPromise(Global.Service.pipe(Effect.provide(AppNodeBuilder.build(Global.node))))
        const loaded = Object.keys(require.cache).map(file => file.replaceAll("\\\\", "/"))
        const unexpected = loaded.filter(file => /core\\/src\\/(?:location-services\\.ts|session\\/runner\\/)/.test(file))
        if (unexpected.length) throw new Error(unexpected.join("\\n"))
        console.log("GLOBAL_ONLY_GRAPH_OK")
      `,
      ],
      cwd: path.resolve(import.meta.dir, "../../.."),
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(15_000),
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (code !== 0) throw new Error(stderr || stdout)
    expect(stdout).toContain("GLOBAL_ONLY_GRAPH_OK")
  })

  test("does not build a location service map when the graph does not require it", async () => {
    const result = Node.makeGlobalNode({
      service: Result,
      layer: Layer.succeed(Result, Result.of({ value: "plain" })),
      deps: [],
    })
    const layer = AppNodeBuilder.build(result)
    const program = Effect.gen(function* () {
      expect(Option.isNone(yield* Effect.serviceOption(LocationServiceMap.Service))).toBe(true)
      return (yield* Result).value
    }).pipe(Effect.provide(layer))

    expect(await Effect.runPromise(program)).toBe("plain")
  })

  test("detects cycles through a replaced location service map", async () => {
    const a = Node.makeGlobalNode({
      service: CycleA,
      layer: Layer.effect(CycleA, Effect.as(LocationServiceMap.Service, CycleA.of({}))),
      deps: [LocationServiceMap.node],
    })
    const b = Node.makeGlobalNode({
      service: CycleB,
      layer: Layer.effect(
        CycleB,
        Effect.map(CycleA, () => CycleB.of({ directory: AbsolutePath.make(process.cwd()) })),
      ),
      deps: [a],
    })
    const mapLayer = Layer.effect(
      LocationServiceMap.Service,
      Effect.gen(function* () {
        const service = yield* CycleB
        return yield* LayerMap.make(
          (ref: Location.Ref) =>
            Layer.succeed(
              Location.Service,
              Location.Service.of({
                directory: ref.directory,
                workspaceID: ref.workspaceID,
                project: { id: Project.ID.global, directory: service.directory },
              }),
            ),
          { idleTimeToLive: "1 minute" },
        )
      }) as unknown as Effect.Effect<LayerMap.LayerMap<Location.Ref, LocationServices, LocationError>, never, CycleB>,
    )
    const map = Node.makeGlobalNode({ service: LocationServiceMap.Service, layer: mapLayer, deps: [b] })
    expect(() => AppNodeBuilder.build(LayerNode.group([a]), [[LocationServiceMap.node, map]])).toThrow(
      "Cycle detected in layer tree",
    )
  })

  test("builds location services introduced by a replacement dependency", async () => {
    const source = Node.makeGlobalNode({
      service: Result,
      layer: Layer.succeed(Result, Result.of({ value: "original" })),
      deps: [],
    })
    const replacement = Node.makeGlobalNode({
      service: Result,
      layer: Layer.effect(Result, Effect.as(LocationServiceMap.Service, Result.of({ value: "with locations" }))),
      deps: [LocationServiceMap.node],
    })
    expect(
      await Effect.runPromise(Result.pipe(Effect.provide(AppNodeBuilder.build(source, [[source, replacement]])))),
    ).toEqual({ value: "with locations" })
  })

  test("does not build location services removed by a replacement", async () => {
    const source = Node.makeGlobalNode({
      service: Result,
      layer: Layer.effect(Result, Effect.as(LocationServiceMap.Service, Result.of({ value: "with locations" }))),
      deps: [LocationServiceMap.node],
    })
    const replacement = Layer.succeed(Result, Result.of({ value: "plain" }))
    expect(LayerNode.hasUnbound(source, LocationServiceMap.node, [[source, replacement]])).toBe(false)
    expect(await Effect.runPromise(Result.pipe(Effect.provide(AppNodeBuilder.build(source, [[source, replacement]])))))
      .toEqual({ value: "plain" })
  })

  test("shares top-level project with location services", async () => {
    await using tmp = await tmpdir()
    let acquisitions = 0
    const projectLayer = Layer.effect(
      Project.Service,
      Effect.sync(() => {
        acquisitions++
        return Project.Service.of({
          directories: () => Effect.succeed([]),
          resolve: (directory) => Effect.succeed({ id: Project.ID.global, directory }),
          commit: () => Effect.void,
        })
      }),
    )
    const ref = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
    const layer = AppNodeBuilder.build(LayerNode.group([Project.node, LocationServiceMap.node]), [
      [Project.node, projectLayer],
    ])
    const program = Effect.gen(function* () {
      yield* Project.Service
      const locations = yield* LocationServiceMap.Service
      expect(Option.isSome(yield* Effect.serviceOption(LocationServiceMap.Service))).toBe(true)
      return yield* Location.Service.pipe(Effect.provide(locations.get(ref)))
    }).pipe(Effect.provide(layer))

    expect((await Effect.runPromise(program)).directory).toBe(ref.directory)
    expect(acquisitions).toBe(1)
  })

  test("returns a composed application layer", async () => {
    const value = Node.makeGlobalNode({
      service: Value,
      layer: Layer.succeed(Value, Value.of({ value: "value" })),
      deps: [],
    })
    const result = Node.makeGlobalNode({
      service: Result,
      layer: Layer.effect(
        Result,
        Effect.gen(function* () {
          return Result.of({ value: (yield* Value).value })
        }),
      ),
      deps: [value],
    })
    const serviceLayer = AppNodeBuilder.build(result)
    const program = Effect.gen(function* () {
      expect(Option.isNone(yield* Effect.serviceOption(LocationServiceMap.Service))).toBe(true)
      return (yield* Result).value
    }).pipe(Effect.provide(serviceLayer))

    expect(await Effect.runPromise(program)).toBe("value")
  })
})
