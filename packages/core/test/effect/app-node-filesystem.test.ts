import { expect, test } from "bun:test"
import { Effect, FileSystem, Path } from "effect"
import { LayerNodeFileSystem } from "../../src/effect/app-node-filesystem"
import { LayerNodePlatform } from "../../src/effect/app-node-platform"
import { LayerNode } from "../../src/effect/layer-node"
import { tmpdir } from "../fixture/tmpdir"

test("filesystem leaf and platform exports share nodes and provide the real filesystem and path services", async () => {
  expect(LayerNodePlatform.filesystem).toBe(LayerNodeFileSystem.filesystem)
  expect(LayerNodePlatform.path).toBe(LayerNodeFileSystem.path)
  await using dir = await tmpdir()
  await Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(dir.path, "node-identity.txt")
    yield* fs.writeFileString(file, "shared filesystem")
    expect(yield* fs.readFileString(file)).toBe("shared filesystem")
    expect(path.basename(file)).toBe("node-identity.txt")
    expect(yield* fs.exists(file)).toBe(true)
  }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([
    LayerNodeFileSystem.filesystem, LayerNodeFileSystem.path,
    LayerNodePlatform.filesystem, LayerNodePlatform.path,
  ])))))
})
