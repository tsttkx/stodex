import { expect, test } from "bun:test"
import path from "node:path"
import { stat, utimes } from "node:fs/promises"
import { MemoryDreamLock } from "../../src/memory/dream-lock"
import { tmpdir } from "../fixture/fixture"

test("concurrent dream admission has one owner", async () => {
  await using tmp = await tmpdir()
  const root = path.join(tmp.path, "memory")
  const acquired = await Promise.all(Array.from({ length: 12 }, () => MemoryDreamLock.tryAcquire(root)))
  expect(acquired.filter((prior) => prior !== null)).toHaveLength(1)
})

test("dream admission is exclusive across live processes", async () => {
  await using tmp = await tmpdir()
  const children = Array.from({ length: 4 }, (_, index) =>
    Bun.spawn([process.execPath, path.join(import.meta.dir, "../fixtures/dream-lock.ts"), tmp.path, String(index)], {
      stdout: "pipe",
      stderr: "pipe",
    }),
  )
  const output = children.map(async (child) => ({
    code: await child.exited,
    stdout: await new Response(child.stdout).text(),
    stderr: await new Response(child.stderr).text(),
  }))
  try {
    const ready = performance.now()
    while (
      !(await Promise.all(children.map((_, index) => Bun.file(path.join(tmp.path, `ready-${index}`)).exists()))).every(
        Boolean,
      )
    ) {
      if (performance.now() - ready > 15_000) throw new Error("Dream lock processes did not become ready")
      await Bun.sleep(10)
    }
    await Bun.write(path.join(tmp.path, "start"), "start")
    const started = performance.now()
    while (
      !(
        await Promise.all(children.map((_, index) => Bun.file(path.join(tmp.path, `result-${index}.json`)).exists()))
      ).every(Boolean)
    ) {
      if (performance.now() - started > 10_000) throw new Error("Dream lock processes did not finish admission")
      await Bun.sleep(10)
    }
    const results = await Promise.all(
      children.map((_, index) => Bun.file(path.join(tmp.path, `result-${index}.json`)).json()),
    )
    expect(results.filter((result) => result.prior !== null)).toHaveLength(1)
  } finally {
    await Bun.write(path.join(tmp.path, "release"), "release")
    await Bun.write(path.join(tmp.path, "start"), "start")
    for (const child of children) if (child.exitCode === null) child.kill()
    await Promise.all(output)
  }
})

test("rollback restores the previous cooldown and permits a fresh claim", async () => {
  await using tmp = await tmpdir()
  await MemoryDreamLock.record(tmp.path)
  const marker = path.join(tmp.path, ".consolidate-lock")
  const previous = new Date(Date.now() - 2 * 60 * 60 * 1000)
  await utimes(marker, previous, previous)
  const prior = await MemoryDreamLock.tryAcquire(tmp.path)
  expect(prior).not.toBeNull()
  expect(await MemoryDreamLock.tryAcquire(tmp.path)).toBeNull()
  await MemoryDreamLock.rollback(tmp.path, prior!)
  expect((await stat(marker)).mtimeMs).toBeCloseTo(previous.getTime(), 0)
  expect(await MemoryDreamLock.tryAcquire(tmp.path)).not.toBeNull()
})

test("rollback of a first claim removes its marker and memory roots stay independent", async () => {
  await using first = await tmpdir()
  await using second = await tmpdir()
  expect(await Promise.all([MemoryDreamLock.tryAcquire(first.path), MemoryDreamLock.tryAcquire(second.path)])).toEqual([
    0, 0,
  ])
  await MemoryDreamLock.rollback(first.path, 0)
  expect(await Bun.file(path.join(first.path, ".consolidate-lock")).exists()).toBe(false)
  expect(await MemoryDreamLock.tryAcquire(first.path)).toBe(0)
  expect(await MemoryDreamLock.tryAcquire(second.path)).toBeNull()
})
