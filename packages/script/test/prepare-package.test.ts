import { expect, test } from "bun:test"
import { $ } from "bun"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { preparePackage } from "../src/prepare-package"

async function fixture(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(path.join(tmpdir(), "stodex-support-package-"))
  try {
    await run(directory)
  } finally {
    if (
      path.dirname(directory) !== path.resolve(tmpdir()) ||
      !path.basename(directory).startsWith("stodex-support-package-")
    )
      throw new Error(`Unexpected fixture directory: ${directory}`)
    await rm(directory, { recursive: true, force: true })
  }
}

async function writePackage(directory: string, fields: Record<string, unknown> = {}) {
  await Bun.write(
    path.join(directory, "package.json"),
    JSON.stringify({
      name: "@stodex-ai/plugin",
      version: "0.0.1",
      type: "module",
      exports: { ".": "./src/index.ts", "./nested": { node: "./src/nested.ts", default: "./src/nested.ts" } },
      scripts: { postinstall: "throw-if-run", build: "throw-if-run" },
      devDependencies: { typescript: "catalog:" },
      ...fields,
    }),
  )
  await Bun.write(path.join(directory, "src", "index.ts"), 'export { value } from "./nested.js"\n')
  await Bun.write(path.join(directory, "src", "nested.ts"), "export const value = 42\n")
  await Bun.write(path.join(directory, "dist", "index.js"), 'export { value } from "./nested.js"\n')
  await Bun.write(path.join(directory, "dist", "index.d.ts"), 'export { value } from "./nested.js"\n')
  await Bun.write(path.join(directory, "dist", "nested.js"), "export const value = 42\n")
  await Bun.write(path.join(directory, "dist", "nested.d.ts"), "export declare const value = 42\n")
}

test("support preparation preserves source manifests, declarations and conditional exports", () =>
  fixture(async (directory) => {
    await writePackage(directory, {
      dependencies: {
        "@stodex-ai/sdk": "workspace:*",
        effect: "catalog:",
        zod: "catalog:",
        "@ai-sdk/provider": "3.0.8",
      },
    })
    const original = await Bun.file(path.join(directory, "package.json")).text()
    const prepared = await preparePackage({ source: directory, version: "1.17.15" })
    const pkg = await Bun.file(path.join(prepared.directory, "package.json")).json()
    expect(pkg.version).toBe("1.17.15")
    expect(pkg.dependencies).toEqual({
      "@stodex-ai/sdk": "1.17.15",
      effect: "4.0.0-beta.83",
      zod: "4.1.8",
      "@ai-sdk/provider": "3.0.8",
    })
    expect(pkg.exports).toEqual({
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
      "./nested": {
        node: { types: "./dist/nested.d.ts", import: "./dist/nested.js" },
        default: { types: "./dist/nested.d.ts", import: "./dist/nested.js" },
      },
    })
    expect(Object.keys(pkg.exports["."])).toEqual(["types", "import"])
    expect(pkg.scripts).toBeUndefined()
    expect(pkg.devDependencies).toBeUndefined()
    expect(await Bun.file(path.join(directory, "package.json")).text()).toBe(original)
    expect(await Bun.file(path.join(prepared.directory, "dist", "nested.d.ts")).text()).toBe(
      "export declare const value = 42\n",
    )
    expect(await Bun.file(path.join(prepared.directory, "LICENSE")).exists()).toBe(true)
  }))

test("support preparation is repeatable without nesting previous artifacts", () =>
  fixture(async (directory) => {
    await writePackage(directory)
    const first = await preparePackage({ source: directory, version: "1.17.15" })
    await Bun.write(path.join(first.directory, "dist", "stale.js"), "stale")
    await Bun.write(path.join(directory, "dist", "previous.tgz"), "old package")
    const prepared = await preparePackage({ source: directory, version: "1.17.16" })
    expect(await Bun.file(path.join(prepared.directory, "dist", "stale.js")).exists()).toBe(false)
    expect(await Bun.file(path.join(prepared.directory, "dist", "previous.tgz")).exists()).toBe(false)
    expect(await Bun.file(path.join(prepared.directory, "dist", "npm", "package.json")).exists()).toBe(false)
    expect((await Bun.file(path.join(prepared.directory, "package.json")).json()).version).toBe("1.17.16")
  }))

test("missing declarations fail before replacing the prepared package", () =>
  fixture(async (directory) => {
    await writePackage(directory)
    const prepared = await preparePackage({ source: directory, version: "1.17.15" })
    await rm(path.join(directory, "dist", "nested.d.ts"))
    await expect(preparePackage({ source: directory, version: "1.17.16" })).rejects.toThrow("Missing compiled export")
    expect((await Bun.file(path.join(prepared.directory, "package.json")).json()).version).toBe("1.17.15")
  }))

for (const dependencies of [{ unknown: "workspace:*" }, { unknown: "catalog:" }, { dependency: "file:../source" }]) {
  test(`unresolved support dependencies fail: ${JSON.stringify(dependencies)}`, () =>
    fixture(async (directory) => {
      await writePackage(directory, { dependencies })
      await expect(preparePackage({ source: directory, version: "1.17.15" })).rejects.toThrow("Unresolved dependency")
      expect(await Bun.file(path.join(directory, "dist", "npm", "package.json")).exists()).toBe(false)
    }))
}

test(
  "packed support artifacts install and import without source or workspace links",
  () =>
    fixture(async (directory) => {
      const source = path.join(directory, "source")
      await writePackage(source)
      const original = await Bun.file(path.join(source, "package.json")).text()
      const prepared = await preparePackage({ source, version: "1.17.15", pack: true })
      expect(prepared.tarball).toBeDefined()
      const consumer = path.join(directory, "consumer")
      await mkdir(consumer)
      await Bun.write(
        path.join(consumer, "package.json"),
        JSON.stringify({ name: "consumer", private: true, type: "module" }),
      )
      await $`npm install --ignore-scripts --no-package-lock --no-audit --no-fund --offline ${prepared.tarball!}`
        .cwd(consumer)
        .quiet()
      const output =
        await $`node --input-type=module -e ${'import { value } from "@stodex-ai/plugin"; const nested = await import("@stodex-ai/plugin/nested"); console.log(value + nested.value)'}`
          .cwd(consumer)
          .text()
      expect(output.trim()).toBe("84")
      expect(await Bun.file(path.join(source, "package.json")).text()).toBe(original)
      expect(
        await Bun.file(path.join(consumer, "node_modules", "@stodex-ai", "plugin", "src", "index.ts")).exists(),
      ).toBe(false)
      expect(
        await Bun.file(path.join(consumer, "node_modules", "@stodex-ai", "plugin", "dist", "index.d.ts")).exists(),
      ).toBe(true)
    }),
  30_000,
)
