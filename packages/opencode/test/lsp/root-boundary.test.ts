import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { CSharp, Typescript, JDTLS } from "../../src/lsp/server"
import { Filesystem } from "../../src/util/filesystem"
import { tmpdir, withTestInstance } from "../fixture/fixture"

for (const spelling of ["trailing-separator", "dot-segment", ...(process.platform === "win32" ? ["case"] : [])]) {
  test(`upward file search honors an equivalent stop path: ${spelling}`, async () => {
    await using tmp = await tmpdir()
    const directory = path.join(tmp.path, "Project")
    const nested = path.join(directory, "src")
    await mkdir(nested, { recursive: true })
    await Bun.write(path.join(tmp.path, "outside.marker"), "outside")
    await Bun.write(path.join(directory, "inside.marker"), "inside")
    const stop =
      spelling === "case"
        ? directory.toLowerCase()
        : spelling === "dot-segment"
          ? `${directory}${path.sep}.`
          : directory + path.sep
    expect(await Filesystem.findUp(["inside.marker", "outside.marker"], nested, stop)).toEqual([
      path.join(directory, "inside.marker"),
    ])
    expect(
      await Array.fromAsync(Filesystem.up({ targets: ["inside.marker", "outside.marker"], start: nested, stop })),
    ).toEqual([path.join(directory, "inside.marker")])
    expect(await Filesystem.globUp("*.marker", nested, stop)).toEqual([path.join(directory, "inside.marker")])
  })

  test(`LSP root discovery does not adopt a project above its boundary: ${spelling}`, async () => {
    await using tmp = await tmpdir()
    const directory = path.join(tmp.path, "Project")
    await mkdir(path.join(directory, "src"), { recursive: true })
    await Bun.write(path.join(tmp.path, "outside.sln"), "outside")
    await Bun.write(path.join(tmp.path, "package-lock.json"), "{}")
    await Bun.write(path.join(tmp.path, "pom.xml"), "<project />")
    const stop =
      spelling === "case"
        ? directory.toLowerCase()
        : spelling === "dot-segment"
          ? `${directory}${path.sep}.`
          : directory + path.sep
    await withTestInstance({
      directory,
      fn: async (ctx) => {
        const bounded = { ...ctx, directory: stop }
        expect(await CSharp.root(path.join(directory, "src", "Program.cs"), bounded)).toBe(stop)
        expect(await Typescript.root(path.join(directory, "src", "index.ts"), bounded)).toBe(stop)
        expect(await JDTLS.root(path.join(directory, "src", "Main.java"), bounded)).toBeUndefined()
      },
    })
  })
}

test("upward file search does not inspect a start outside the requested boundary", async () => {
  await using tmp = await tmpdir()
  const stop = path.join(tmp.path, "project")
  const start = path.join(tmp.path, "project-sibling")
  await mkdir(stop)
  await mkdir(start)
  await Bun.write(path.join(start, "outside.marker"), "outside")
  expect(await Filesystem.findUp("outside.marker", start, stop)).toEqual([])
  expect(await Array.fromAsync(Filesystem.up({ targets: ["outside.marker"], start, stop }))).toEqual([])
  expect(await Filesystem.globUp("*.marker", start, stop)).toEqual([])
})
