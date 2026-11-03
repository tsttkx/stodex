import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir, rm } from "node:fs/promises"
import { Effect } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { FSUtil } from "../src/fs-util"
import { tmpdir } from "./fixture/tmpdir"

test("up preserves nearest-directory and target order while respecting its inclusive stop", async () => {
  await using directory = await tmpdir()
  const root = path.join(directory.path, "project")
  const child = path.join(root, "nested")
  const expected = [child, root].flatMap((folder) => ["stodex.jsonc", "stodex.json"].map((name) => path.join(folder, name)))
  await Promise.all([...expected, path.join(directory.path, "stodex.json")].map((file) => Bun.write(file, "{}")))
  const found = await Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    return yield* fs.up({ start: child, stop: root, targets: ["stodex.jsonc", "missing.json", "stodex.json"] })
  }).pipe(Effect.provide(AppNodeBuilder.build(FSUtil.node)), Effect.runPromise)
  expect(found).toEqual(expected)
})

test("up sees added and removed configuration on the same filesystem service", async () => {
  await using directory = await tmpdir()
  const child = path.join(directory.path, "nested")
  await mkdir(child)
  await Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const options = { start: child, stop: directory.path, targets: ["STODEX.md"] }
    expect(yield* fs.up(options)).toEqual([])
    const file = path.join(directory.path, "STODEX.md")
    yield* Effect.promise(() => Bun.write(file, "Instructions"))
    expect(yield* fs.up(options)).toEqual([file])
    yield* Effect.promise(() => rm(file))
    expect(yield* fs.up(options)).toEqual([])
  }).pipe(Effect.provide(AppNodeBuilder.build(FSUtil.node)), Effect.runPromise)
})
