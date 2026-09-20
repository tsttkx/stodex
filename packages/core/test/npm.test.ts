import fs from "fs/promises"
import path from "path"
import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Global } from "@opencode-ai/core/global"
import { Npm } from "@opencode-ai/core/npm"
import { tmpdir } from "./fixture/tmpdir"

const win = process.platform === "win32"

const writePackage = (dir: string, pkg: Record<string, unknown>) =>
  Bun.write(
    path.join(dir, "package.json"),
    JSON.stringify({
      version: "1.0.0",
      ...pkg,
    }),
  )

const npmLayer = (cache: string) =>
  AppNodeBuilder.build(Npm.node, [[Global.node, Global.layerWith({ cache, state: path.join(cache, "state") })]])

describe("Npm.sanitize", () => {
  test("keeps normal scoped package specs unchanged", () => {
    expect(Npm.sanitize("@opencode/acme")).toBe("@opencode/acme")
    expect(Npm.sanitize("@opencode/acme@1.0.0")).toBe("@opencode/acme@1.0.0")
    expect(Npm.sanitize("prettier")).toBe("prettier")
  })

  test("handles git https specs", () => {
    const spec = "acme@git+https://github.com/opencode/acme.git"
    const expected = win ? "acme@git+https_//github.com/opencode/acme.git" : spec
    expect(Npm.sanitize(spec)).toBe(expected)
  })
})

describe("Npm.add", () => {
  test("reifies when package cache directory exists without the package installed", async () => {
    await using tmp = await tmpdir()
    await fs.mkdir(path.join(tmp.path, "fixture-provider"))
    await writePackage(path.join(tmp.path, "fixture-provider"), {
      name: "fixture-provider",
      main: "index.js",
    })
    await Bun.write(path.join(tmp.path, "fixture-provider", "index.js"), "export const fixture = true\n")

    const spec = `fixture-provider@file:${path.join(tmp.path, "fixture-provider")}`
    await fs.mkdir(path.join(tmp.path, "cache", "packages", Npm.sanitize(spec)), { recursive: true })

    const entry = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      return yield* npm.add(spec)
    }).pipe(Effect.scoped, Effect.provide(npmLayer(path.join(tmp.path, "cache"))), Effect.runPromise)

    expect(entry.entrypoint).toBeDefined()
  })
})

describe("Npm.install", () => {
  test.each(["manifest", "explicit add"])(
    "updates changed dependency specs from %s",
    async (source) => {
      await using tmp = await tmpdir()
      for (const version of ["1.0.0", "2.0.0"]) {
        await writePackage(path.join(tmp.path, version), { name: "fixture-dependency", version })
      }
      await writePackage(tmp.path, {
        name: "fixture",
        dependencies: { "fixture-dependency": "file:./1.0.0" },
      })
      await Npm.install(tmp.path)
      expect(
        (await Bun.file(path.join(tmp.path, "node_modules", "fixture-dependency", "package.json")).json()).version,
      ).toBe("1.0.0")
      if (source === "manifest") {
        await writePackage(tmp.path, {
          name: "fixture",
          dependencies: { "fixture-dependency": "file:./2.0.0" },
        })
      }
      await Npm.install(
        tmp.path,
        source === "explicit add" ? { add: [{ name: "fixture-dependency", version: "file:./2.0.0" }] } : undefined,
      )
      expect(
        (await Bun.file(path.join(tmp.path, "node_modules", "fixture-dependency", "package.json")).json()).version,
      ).toBe("2.0.0")
    },
    30000,
  )

  test("removes dependencies deleted from the manifest", async () => {
    await using tmp = await tmpdir()
    await writePackage(path.join(tmp.path, "dependency"), { name: "fixture-dependency" })
    await writePackage(tmp.path, { name: "fixture", dependencies: { "fixture-dependency": "file:./dependency" } })
    await Npm.install(tmp.path)
    await writePackage(tmp.path, { name: "fixture" })
    await Npm.install(tmp.path)
    expect(await Bun.file(path.join(tmp.path, "node_modules", "fixture-dependency", "package.json")).exists()).toBe(
      false,
    )
  }, 30000)

  test("unchanged explicit dependency does not reinstall", async () => {
    await using tmp = await tmpdir()
    await writePackage(path.join(tmp.path, "dependency"), { name: "fixture-dependency" })
    await writePackage(tmp.path, { name: "fixture" })
    const options = { add: [{ name: "fixture-dependency", version: "file:./dependency" }] }
    await Npm.install(tmp.path, options)
    const lockfile = path.join(tmp.path, "package-lock.json")
    const timestamp = new Date("2026-01-01T00:00:00Z")
    await fs.utimes(lockfile, timestamp, timestamp)
    await Npm.install(tmp.path, options)
    expect((await fs.stat(lockfile)).mtimeMs).toBe(timestamp.getTime())
  }, 30000)

  test("respects omit from project .npmrc", async () => {
    await using tmp = await tmpdir()

    await writePackage(tmp.path, {
      name: "fixture",
      dependencies: {
        "prod-pkg": "file:./prod-pkg",
      },
      devDependencies: {
        "dev-pkg": "file:./dev-pkg",
      },
    })
    await Bun.write(path.join(tmp.path, ".npmrc"), "omit=dev\n")
    await fs.mkdir(path.join(tmp.path, "prod-pkg"))
    await fs.mkdir(path.join(tmp.path, "dev-pkg"))
    await writePackage(path.join(tmp.path, "prod-pkg"), { name: "prod-pkg" })
    await writePackage(path.join(tmp.path, "dev-pkg"), { name: "dev-pkg" })

    await Npm.install(tmp.path)

    await expect(fs.stat(path.join(tmp.path, "node_modules", "prod-pkg"))).resolves.toBeDefined()
    await expect(fs.stat(path.join(tmp.path, "node_modules", "dev-pkg"))).rejects.toThrow()
  })
})
