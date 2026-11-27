import { expect, test } from "bun:test"
import { mkdir, mkdtemp, lstat, readFile, realpath, rename, symlink, writeFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { personalMaterialsRoot } from "@stodex-ai/core/personal-materials"
import { cancelMaterialsMove, moveMaterials, pendingMaterialsMove, planMaterialsMove, scheduleMaterialsMove } from "./material-storage"

test("moves only personal materials, retains file references and can move again", async () => {
  const root = await mkdtemp(join(tmpdir(), "stodex-materials-"))
  try {
    const data = join(root, "profile")
    const destinations = [join(root, "first"), join(root, "second")]
    for (const dir of [data, ...destinations]) await mkdir(dir)
    await writeFile(join(data, "stodex.db"), "sessions")
    for (const area of ["library", "workbench"]) {
      await mkdir(join(data, area, ".stodex", "workspace"), { recursive: true })
      await writeFile(join(data, area, ".stodex", "workspace", "test"), area)
    }
    await scheduleMaterialsMove(data, destinations[0])
    expect((await pendingMaterialsMove(data))?.target).toBe(join(destinations[0], "Stodex Materials"))
    await cancelMaterialsMove(data)
    expect(await pendingMaterialsMove(data)).toBeUndefined()
    for (const parent of destinations) {
      const move = await planMaterialsMove(data, parent)
      await Promise.all([moveMaterials(data, move), moveMaterials(data, move)])
      expect(personalMaterialsRoot(data)).toBe(move.target)
      for (const area of ["library", "workbench"]) {
        expect(await realpath(join(data, area))).toBe(await realpath(join(move.target, area)))
        expect(await readFile(join(data, area, ".stodex", "workspace", "test"), "utf8")).toBe(area)
        expect(await lstat(join(move.source, "." + area + "-" + move.id)).catch(() => undefined)).toBeUndefined()
      }
      expect(await readFile(join(data, "stodex.db"), "utf8")).toBe("sessions")
      await expect(planMaterialsMove(data, parent)).rejects.toThrow("already contains")
    }
    const active = personalMaterialsRoot(data)
    await rename(active, active + "-offline")
    expect(() => personalMaterialsRoot(data)).toThrow()
    await rename(active + "-offline", active)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("rejects nested destinations and linked contents before switching the active location", async () => {
  const root = await mkdtemp(join(tmpdir(), "stodex-materials-"))
  try {
    const data = join(root, "data")
    const area = join(data, "library")
    const parent = join(root, "new")
    await mkdir(area, { recursive: true })
    await mkdir(parent)
    await expect(planMaterialsMove(data, area)).rejects.toThrow("outside")
    await symlink(parent, join(area, "link"), process.platform === "win32" ? "junction" : "dir")
    const move = await planMaterialsMove(data, parent)
    await expect(moveMaterials(data, move)).rejects.toThrow("Unsupported")
    expect(personalMaterialsRoot(data)).toBe(data)
    expect((await lstat(join(area, "link"))).isSymbolicLink()).toBe(true)
  } finally { await rm(root, { recursive: true, force: true }) }
})
