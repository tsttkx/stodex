import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readlink, realpath, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const scripts = path.resolve(import.meta.dir, "../../../nix/scripts")

async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "stodex-nix-dependencies-"))
  try {
    await run(root)
  } finally {
    if (path.dirname(root) !== path.resolve(tmpdir()) || !path.basename(root).startsWith("stodex-nix-dependencies-"))
      throw new Error(`Unexpected fixture path: ${root}`)
    await rm(root, { recursive: true, force: true })
  }
}

async function execute(root: string, name: string) {
  const result = Bun.spawn([process.execPath, path.join(scripts, name)], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stdout, stderr] = await Promise.all([
    result.exited,
    new Response(result.stdout).text(),
    new Response(result.stderr).text(),
  ])
  expect({ code, stderr }, stdout).toEqual({ code: 0, stderr: "" })
}

describe.skipIf(process.platform === "win32")("Nix isolated dependency normalization", () => {
  for (const name of ["compiler", "@scope/compiler"]) {
    for (const linked of [false, true]) {
      test(`keeps ${linked ? "linked" : "direct"} executable ${name}`, () =>
        fixture(async (root) => {
          const modules = path.join(root, "node_modules/.bun/consumer@1.0.0/node_modules")
          const dependency = path.join(root, "node_modules/.bun", `${name.replace("/", "+")}@1.0.0/node_modules`, name)
          const location = linked ? dependency : path.join(modules, name)
          await Bun.write(
            path.join(location, "package.json"),
            JSON.stringify({ name, version: "1.0.0", bin: "cli.js" }),
          )
          await Bun.write(path.join(location, "cli.js"), "console.log('fixture compiler')\n")
          if (linked) {
            await mkdir(path.dirname(path.join(modules, name)), { recursive: true })
            await symlink(dependency, path.join(modules, name), "dir")
          }
          await Bun.write(path.join(modules, "no-bin/package.json"), JSON.stringify({ name: "no-bin" }))
          await Bun.write(path.join(modules, ".bin/stale"), "obsolete")
          await execute(root, "normalize-bun-binaries.ts")
          const binary = path.join(modules, ".bin/compiler")
          expect(await Bun.file(binary).text()).toBe("console.log('fixture compiler')\n")
          expect(await realpath(binary)).toBe(await realpath(path.join(location, "cli.js")))
          expect(path.isAbsolute(await readlink(binary))).toBe(false)
          expect(await Bun.file(path.join(modules, ".bin/stale")).exists()).toBe(false)
          await execute(root, "normalize-bun-binaries.ts")
          expect(await Bun.file(binary).text()).toBe("console.log('fixture compiler')\n")
        }))
    }
  }

  for (const suffix of ["", "+8d20cdf0f84c1c40", "_react@18.2.0", "_8d20cdf0f84c1c40"]) {
    test(`selects highest semantic version with store suffix ${suffix || "none"}`, () =>
      fixture(async (root) => {
        for (const version of ["2.0.0", "10.0.0"]) {
          await Bun.write(
            path.join(root, `node_modules/.bun/compiler@${version}${suffix}/node_modules/compiler/package.json`),
            JSON.stringify({ name: "compiler", version }),
          )
        }
        await execute(root, "canonicalize-node-modules.ts")
        const selected = await Bun.file(path.join(root, "node_modules/.bun/node_modules/compiler/package.json")).json()
        expect(selected.version).toBe("10.0.0")
      }))
  }

  test("keeps named commands and skips missing binaries and broken dependency links", () =>
    fixture(async (root) => {
      const modules = path.join(root, "node_modules/.bun/consumer@1.0.0/node_modules")
      await Bun.write(
        path.join(modules, "tools/package.json"),
        JSON.stringify({ name: "tools", bin: { first: "cli.js", second: "cli.js", missing: "missing.js" } }),
      )
      await Bun.write(path.join(modules, "tools/cli.js"), "console.log('both commands')\n")
      await symlink(path.join(root, "absent"), path.join(modules, "broken"), "dir")
      await execute(root, "normalize-bun-binaries.ts")
      expect(await Bun.file(path.join(modules, ".bin/first")).text()).toBe("console.log('both commands')\n")
      expect(await Bun.file(path.join(modules, ".bin/second")).text()).toBe("console.log('both commands')\n")
      expect(await Bun.file(path.join(modules, ".bin/missing")).exists()).toBe(false)
    }))

  test("resolves scoped canonical dependencies with peer suffixes and rebuilds deterministically", () =>
    fixture(async (root) => {
      for (const version of ["2.0.0", "10.0.0"]) {
        await Bun.write(
          path.join(
            root,
            `node_modules/.bun/@scope+compiler@${version}_react@18.2.0/node_modules/@scope/compiler/package.json`,
          ),
          JSON.stringify({ name: "@scope/compiler", version }),
        )
      }
      await execute(root, "canonicalize-node-modules.ts")
      const selected = path.join(root, "node_modules/.bun/node_modules/@scope/compiler")
      expect((await Bun.file(path.join(selected, "package.json")).json()).version).toBe("10.0.0")
      const target = await readlink(selected)
      expect(path.isAbsolute(target)).toBe(false)
      await execute(root, "canonicalize-node-modules.ts")
      expect(await readlink(selected)).toBe(target)
    }))
})
