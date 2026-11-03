import { rm } from "node:fs/promises"
import path from "node:path"
import semver from "semver"
import pkg from "../package.json"

export async function prepareNpmPackage(dist = path.resolve(import.meta.dir, "../dist")) {
  const binaries = (
    await Promise.all(
      [...new Bun.Glob("*/package.json").scanSync({ cwd: dist })].map(async (file) => {
        const input = (await Bun.file(path.join(dist, file)).json()) as {
          name?: string
          version?: string
          os?: string[]
          cpu?: string[]
          files?: string[]
        }
        const target = input.name?.match(/^stodex-(darwin|windows|linux)-(x64|arm64)(-baseline)?(-musl)?$/)
        if (!target) return
        if (
          path.basename(path.dirname(file)) !== input.name ||
          input.os?.length !== 1 ||
          input.os[0] !== (target[1] === "windows" ? "win32" : target[1]) ||
          input.cpu?.length !== 1 ||
          input.cpu[0] !== target[2] ||
          (target[3] && target[2] !== "x64") ||
          (target[4] && target[1] !== "linux")
        )
          throw new Error(`Invalid platform package: ${file}`)
        if (!input.version || !semver.valid(input.version)) throw new Error(`Invalid platform version: ${file}`)
        if (input.files?.length !== 1 || input.files[0] !== "bin")
          throw new Error(`Platform package must include only bin files; rebuild ${input.name}`)
        const binary = Bun.file(
          path.join(dist, path.dirname(file), "bin", target[1] === "windows" ? "stodex.exe" : "stodex"),
        )
        if (!(await binary.exists()) || binary.size === 0) throw new Error(`Missing platform binary: ${input.name}`)
        return { name: input.name!, version: input.version, os: input.os[0]!, cpu: input.cpu[0]! }
      }),
    )
  ).filter((value) => value !== undefined)
  if (binaries.length === 0) throw new Error("No built platform packages found; run build first")
  const versions = new Set(binaries.map((binary) => binary.version))
  if (versions.size !== 1)
    throw new Error("Platform package versions differ; rebuild the intended targets with one version")
  const version = binaries[0]!.version
  const directory = path.join(dist, pkg.name)
  await rm(path.join(directory, "bin", "stodex.exe"), { force: true })
  await Bun.write(
    path.join(directory, "bin", "stodex.exe"),
    [
      'echo "The Stodex postinstall script has not installed the native binary." >&2',
      'echo "Run npm rebuild stodex-ai, or run node postinstall.mjs in this package." >&2',
      "exit 1",
      "",
    ].join("\n"),
  )
  await Bun.write(path.join(directory, "postinstall.mjs"), Bun.file(new URL("./postinstall.mjs", import.meta.url)))
  await Bun.write(path.join(directory, "LICENSE"), Bun.file(new URL("../../../LICENSE", import.meta.url)))
  await Bun.write(
    path.join(directory, "README.md"),
    [
      "# Stodex",
      "",
      "Install with `npm install -g stodex-ai`, then run `stodex`.",
      "",
      "The installation starts with empty user configuration. Add your own models, credentials, MCP servers, agents and plugins after installation. Configuration and session data remain in user directories and are not included in this package.",
      "",
      "Installation requires lifecycle scripts. If scripts were disabled, run `npm rebuild stodex-ai`, or run `node postinstall.mjs` inside the installed package directory.",
      "",
    ].join("\n"),
  )
  await Bun.write(
    path.join(directory, "package.json"),
    JSON.stringify(
      {
        name: pkg.name + "-ai",
        version,
        description: "AI-powered development tool",
        bin: { [pkg.name]: "./bin/stodex.exe" },
        files: ["bin/stodex.exe", "postinstall.mjs", "LICENSE", "README.md"],
        scripts: { postinstall: "node ./postinstall.mjs" },
        license: pkg.license,
        os: [...new Set(binaries.map((binary) => binary.os))].sort(),
        cpu: [...new Set(binaries.map((binary) => binary.cpu))].sort(),
        optionalDependencies: Object.fromEntries(binaries.map((binary) => [binary.name, binary.version])),
      },
      null,
      2,
    ) + "\n",
  )
  return { directory, version, binaries: Object.fromEntries(binaries.map((binary) => [binary.name, binary.version])) }
}

export function validateNpmRelease(binaries: Record<string, string>) {
  const missing = ["darwin", "linux", "windows"]
    .flatMap((os) =>
      ["arm64", "x64", "x64-baseline", ...(os === "linux" ? ["arm64-musl", "x64-musl", "x64-baseline-musl"] : [])].map(
        (target) => `stodex-${os}-${target}`,
      ),
    )
    .filter((name) => !binaries[name])
  if (missing.length) throw new Error(`Missing release platform packages: ${missing.join(", ")}`)
}

if (import.meta.main) console.log(JSON.stringify(await prepareNpmPackage(), null, 2))
