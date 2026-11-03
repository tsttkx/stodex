import { $ } from "bun"
import { rm } from "node:fs/promises"
import path from "node:path"
import { parseArgs } from "node:util"
import semver from "semver"

type Manifest = {
  name: string
  exports: Record<string, unknown>
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  [key: string]: unknown
}

export async function preparePackage(input: { source: string; version: string; build?: string; pack?: boolean }) {
  if (!semver.valid(input.version)) throw new Error(`Invalid package version: ${input.version}`)
  const source = path.resolve(input.source)
  const root = path.resolve(import.meta.dir, "../../..")
  const pkg = (await Bun.file(path.join(source, "package.json")).json()) as Manifest
  if (pkg.name !== "@stodex-ai/sdk" && pkg.name !== "@stodex-ai/plugin")
    throw new Error(`Unsupported support package: ${pkg.name}`)
  const catalog = (await Bun.file(path.join(root, "package.json")).json()).workspaces.catalog as Record<string, string>
  const exports = transformExports(pkg.exports)
  const dependencies = Object.fromEntries(
    (["dependencies", "optionalDependencies", "peerDependencies"] as const).flatMap((section) => {
      if (!pkg[section]) return []
      return [
        [
          section,
          Object.fromEntries(
            Object.entries(pkg[section] ?? {}).map(([name, value]) => {
              const version = value.startsWith("workspace:")
                ? name === "@stodex-ai/sdk" || name === "@stodex-ai/plugin"
                  ? input.version
                  : undefined
                : value === "catalog:"
                  ? catalog[name]
                  : value
              if (!version || !semver.validRange(version)) throw new Error(`Unresolved dependency ${name}: ${value}`)
              if (value === "catalog:" && !semver.valid(version))
                throw new Error(`Catalog dependency must have an exact version: ${name}`)
              return [name, version]
            }),
          ),
        ],
      ]
    }),
  )
  if (input.build) await $`bun run ${input.build}`.cwd(source)
  const dist = path.join(source, "dist")
  const files = [...new Bun.Glob("**/*").scanSync({ cwd: dist, onlyFiles: true, dot: true })].filter(
    (file) => !/^npm(?:[/\\]|$)/.test(file) && !file.endsWith(".tgz"),
  )
  if (!files.length) throw new Error(`No compiled files found for ${pkg.name}; run its build command first`)
  await validateExports(exports, dist)
  for (const file of new Bun.Glob("**/*.ts").scanSync({ cwd: path.join(source, "src"), onlyFiles: true })) {
    if (file.endsWith(".d.ts")) continue
    const emitted = file.slice(0, -3)
    for (const extension of [".js", ".d.ts"]) {
      if (!(await Bun.file(path.join(dist, emitted + extension)).exists()))
        throw new Error(`Missing compiled output for ${pkg.name}: ${emitted}${extension}`)
    }
  }
  const directory = path.join(dist, "npm")
  if (path.dirname(directory) !== dist) throw new Error(`Unexpected package directory: ${directory}`)
  await rm(directory, { recursive: true, force: true })
  for (const file of files) await Bun.write(path.join(directory, "dist", file), Bun.file(path.join(dist, file)))
  await Bun.write(path.join(directory, "LICENSE"), Bun.file(path.join(root, "LICENSE")))
  await Bun.write(
    path.join(directory, "package.json"),
    JSON.stringify(
      {
        ...Object.fromEntries(
          Object.entries(pkg).filter(
            ([key]) =>
              ![
                "$schema",
                "scripts",
                "devDependencies",
                "private",
                "dependencies",
                "optionalDependencies",
                "peerDependencies",
              ].includes(key),
          ),
        ),
        version: input.version,
        exports,
        files: ["dist", "LICENSE"],
        ...dependencies,
      },
      null,
      2,
    ) + "\n",
  )
  const packed = input.pack
    ? (JSON.parse(await $`npm pack --ignore-scripts --json --pack-destination ${dist}`.cwd(directory).text()) as {
        filename: string
      }[])
    : undefined
  return {
    name: pkg.name,
    version: input.version,
    directory,
    tarball: packed?.[0] ? path.join(dist, packed[0].filename) : undefined,
  }
}

function transformExports(exports: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(exports).map(([key, value]) => {
      if (typeof value === "string") {
        if (!value.startsWith("./src/") || !value.endsWith(".ts") || value.includes("..", 2) || value.includes("*"))
          throw new Error(`Unsupported export target: ${value}`)
        const file = value.replace("./src/", "./dist/").slice(0, -3)
        return [key, { types: file + ".d.ts", import: file + ".js" }]
      }
      if (typeof value === "object" && value !== null && !Array.isArray(value))
        return [key, transformExports(value as Record<string, unknown>)]
      throw new Error(`Unsupported export: ${key}`)
    }),
  )
}

async function validateExports(exports: Record<string, unknown>, dist: string): Promise<void> {
  for (const value of Object.values(exports)) {
    if (typeof value !== "string") {
      await validateExports(value as Record<string, unknown>, dist)
      continue
    }
    const file = Bun.file(path.join(dist, value.slice("./dist/".length)))
    if (!(await file.exists()) || file.size === 0) throw new Error(`Missing compiled export: ${value}`)
  }
}

export function prepareOptions(version: string) {
  const args = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    allowPositionals: false,
    options: {
      version: { type: "string" },
      pack: { type: "boolean" },
      "skip-build": { type: "boolean" },
    },
  })
  return {
    version: args.values.version ?? process.env.STODEX_VERSION ?? version,
    pack: args.values.pack ?? false,
    build: !args.values["skip-build"],
  }
}
