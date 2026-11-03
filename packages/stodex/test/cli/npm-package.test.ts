import { expect, test } from "bun:test"
import path from "node:path"
import { prepareNpmPackage, validateNpmRelease } from "../../script/prepare-npm"
import { tmpdir } from "../fixture/fixture"

async function platform(directory: string, name = "stodex-windows-x64", version = "1.2.3") {
  const windows = name.includes("windows")
  await Bun.write(
    path.join(directory, name, "package.json"),
    JSON.stringify({
      name,
      version,
      os: [windows ? "win32" : name.includes("linux") ? "linux" : "darwin"],
      cpu: [name.includes("arm64") ? "arm64" : "x64"],
      files: ["bin"],
    }),
  )
  await Bun.write(path.join(directory, name, "bin", windows ? "stodex.exe" : "stodex"), "native-fixture")
}

test("npm preparation keeps configuration empty and excludes its previous wrapper", async () => {
  await using temp = await tmpdir()
  await platform(temp.path)
  await platform(temp.path, "stodex-darwin-arm64")
  await Bun.write(path.join(temp.path, "worker", "package.json"), JSON.stringify({ name: "worker", version: "stale" }))
  const prepared = await prepareNpmPackage(temp.path)
  expect((await prepareNpmPackage(temp.path)).binaries).toEqual(prepared.binaries)
  expect(prepared.binaries).toEqual({ "stodex-darwin-arm64": "1.2.3", "stodex-windows-x64": "1.2.3" })
  const manifest = await Bun.file(path.join(prepared.directory, "package.json")).json()
  expect(manifest.name).toBe("stodex-ai")
  expect(manifest.optionalDependencies[manifest.name]).toBeUndefined()
  expect(manifest.bin.stodex).toBe("./bin/stodex.exe")
  expect(manifest.files).toEqual(["bin/stodex.exe", "postinstall.mjs", "LICENSE", "README.md"])
  expect(
    [...new Bun.Glob("**/*").scanSync({ cwd: prepared.directory, onlyFiles: true })]
      .map((file) => file.replaceAll(path.sep, "/"))
      .sort(),
  ).toEqual(["LICENSE", "README.md", "bin/stodex.exe", "package.json", "postinstall.mjs"])
})

test("npm preparation rejects mixed versions and missing native binaries", async () => {
  await using temp = await tmpdir()
  await platform(temp.path)
  await platform(temp.path, "stodex-darwin-arm64", "1.2.4")
  await expect(prepareNpmPackage(temp.path)).rejects.toThrow("versions differ")
  await Bun.write(path.join(temp.path, "stodex-darwin-arm64", "bin", "stodex"), "")
  await expect(prepareNpmPackage(temp.path)).rejects.toThrow("Missing platform binary")
})

test("npm preparation rejects mismatched platform metadata and non-bin package contents", async () => {
  await using temp = await tmpdir()
  await platform(temp.path)
  const file = Bun.file(path.join(temp.path, "stodex-windows-x64", "package.json"))
  const manifest = await file.json()
  await file.write(JSON.stringify({ ...manifest, cpu: ["arm64"] }))
  await expect(prepareNpmPackage(temp.path)).rejects.toThrow("Invalid platform package")
  await file.write(JSON.stringify({ ...manifest, files: ["bin", "settings.json"] }))
  await expect(prepareNpmPackage(temp.path)).rejects.toThrow("include only bin files")
})

test("npm preparation rejects an empty distribution", async () => {
  await using temp = await tmpdir()
  await expect(prepareNpmPackage(temp.path)).rejects.toThrow("No built platform packages")
})

test("single-platform local packages declare only the built platform and reject release", async () => {
  await using temp = await tmpdir()
  await platform(temp.path)
  const prepared = await prepareNpmPackage(temp.path)
  const manifest = await Bun.file(path.join(prepared.directory, "package.json")).json()
  expect(manifest.os).toEqual(["win32"])
  expect(manifest.cpu).toEqual(["x64"])
  expect(() => validateNpmRelease(prepared.binaries)).toThrow("Missing release platform packages")
  expect(() => validateNpmRelease(prepared.binaries)).toThrow("stodex-darwin-arm64")
})

test("npm release requires every target in the complete twelve-package distribution", async () => {
  await using temp = await tmpdir()
  const names = [
    "stodex-darwin-arm64",
    "stodex-darwin-x64",
    "stodex-darwin-x64-baseline",
    "stodex-linux-arm64",
    "stodex-linux-x64",
    "stodex-linux-x64-baseline",
    "stodex-linux-arm64-musl",
    "stodex-linux-x64-musl",
    "stodex-linux-x64-baseline-musl",
    "stodex-windows-arm64",
    "stodex-windows-x64",
    "stodex-windows-x64-baseline",
  ]
  await Promise.all(names.map((name) => platform(temp.path, name)))
  const prepared = await prepareNpmPackage(temp.path)
  const manifest = await Bun.file(path.join(prepared.directory, "package.json")).json()
  expect(Object.keys(prepared.binaries)).toHaveLength(12)
  expect(manifest.os).toEqual(["darwin", "linux", "win32"])
  expect(manifest.cpu).toEqual(["arm64", "x64"])
  expect(() => validateNpmRelease(prepared.binaries)).not.toThrow()
  for (const missing of names) {
    const incomplete = Object.fromEntries(Object.entries(prepared.binaries).filter(([name]) => name !== missing))
    expect(() => validateNpmRelease(incomplete)).toThrow(missing)
  }
})
