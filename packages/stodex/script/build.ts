#!/usr/bin/env bun

import { $ } from "bun"
import path from "path"
import { fileURLToPath } from "url"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const dir = path.resolve(__dirname, "..")

process.chdir(dir)

const generated = await import("./generate.ts")

import { Script } from "@stodex-ai/script"
import pkg from "../package.json"

const singleFlag = process.argv.includes("--single")
const baselineFlag = process.argv.includes("--baseline")
const skipInstall = process.argv.includes("--skip-install")
const sourcemapsFlag = process.argv.includes("--sourcemaps")
const skipEmbedWebUi = process.argv.includes("--skip-embed-web-ui")
const desktopFlag = process.argv.includes("--desktop")
const targetArch = desktopFlag && process.env.STODEX_DESKTOP_ARCH === "arm64" ? "arm64" : process.arch

const createEmbeddedWebUIBundle = async () => {
  console.log(`Building Web UI to embed in the binary`)
  const appDir = path.join(import.meta.dirname, "../../app")
  const dist = path.join(appDir, "dist")
  await $`STODEX_CHANNEL=${Script.channel} bun run --cwd ${appDir} build`
  const files = (await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: dist })))
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !file.endsWith(".map"))
    .sort()
  const imports = files.map((file, i) => {
    const spec = path.relative(dir, path.join(dist, file)).replaceAll("\\", "/")
    return `import file_${i} from ${JSON.stringify(spec.startsWith(".") ? spec : `./${spec}`)} with { type: "file" };`
  })
  const entries = files.map((file, i) => `  ${JSON.stringify(file)}: file_${i},`)
  return [
    `// Import all files as file_$i with type: "file"`,
    ...imports,
    `// Export with original mappings`,
    `export default {`,
    ...entries,
    `}`,
  ].join("\n")
}

const embeddedFileMap = skipEmbedWebUi ? null : await createEmbeddedWebUIBundle()

const allTargets: {
  os: string
  arch: "arm64" | "x64"
  abi?: "musl"
  avx2?: false
}[] = [
  {
    os: "linux",
    arch: "arm64",
  },
  {
    os: "linux",
    arch: "x64",
  },
  {
    os: "linux",
    arch: "x64",
    avx2: false,
  },
  {
    os: "linux",
    arch: "arm64",
    abi: "musl",
  },
  {
    os: "linux",
    arch: "x64",
    abi: "musl",
  },
  {
    os: "linux",
    arch: "x64",
    abi: "musl",
    avx2: false,
  },
  {
    os: "darwin",
    arch: "arm64",
  },
  {
    os: "darwin",
    arch: "x64",
  },
  {
    os: "darwin",
    arch: "x64",
    avx2: false,
  },
  {
    os: "win32",
    arch: "arm64",
  },
  {
    os: "win32",
    arch: "x64",
  },
  {
    os: "win32",
    arch: "x64",
    avx2: false,
  },
]

const targets = singleFlag
  ? allTargets.filter((item) => {
      if (item.os !== process.platform || item.arch !== targetArch) {
        return false
      }

      // When building for the current platform, prefer a single native binary by default.
      // Baseline binaries require additional Bun artifacts and can be flaky to download.
      if (item.avx2 === false) {
        return baselineFlag
      }

      // also skip abi-specific builds for the same reason
      if (item.abi !== undefined) {
        return false
      }

      return true
    })
  : allTargets.filter((item) => item.os === "darwin" || item.os === "win32")

const binaries: Record<string, string> = {}
if (!skipInstall) {
  await $`bun install --os="*" --cpu="*" @parcel/watcher@${pkg.dependencies["@parcel/watcher"]}`
  await $`bun install --os="*" --cpu="*" @ff-labs/fff-bun@${pkg.dependencies["@ff-labs/fff-bun"]}`
}
for (const item of targets) {
  const name = [
    pkg.name,
    // changing to win32 flags npm for some reason
    item.os === "win32" ? "windows" : item.os,
    item.arch,
    item.avx2 === false ? "baseline" : undefined,
    item.abi === undefined ? undefined : item.abi,
  ]
    .filter(Boolean)
    .join("-")
  console.log(`building ${name}`)
  // Session-host executables also live in dist and may still be running.
  // Replace only this target and its archives, preserving other runtime artifacts.
  await $`rm -rf dist/${name}`
  await $`rm -f dist/${name}.zip dist/${name}.tar.gz`
  await $`mkdir -p dist/${name}/bin`

  const workerPath = "./src/cli/tui/worker.ts"

  const result = await Bun.build({
    conditions: ["bun", "node"],
    tsconfig: "./tsconfig.json",
    // Playwright loads its optional BiDi mapper only for BiDi sessions. Its
    // Chromium API remains bundled; that unpublished optional mapper does not.
    external: ["node-gyp", "chromium-bidi"],
    format: "esm",
    minify: true,
    sourcemap: sourcemapsFlag ? "linked" : "none",
    // Shared chunks keep cold CLI and Session host launches from parsing every
    // command and worker. Global setup and the migration registry stay
    // synchronous: Bun 1.3.14 mislinks shared async modules' __promiseAll helper.
    splitting: true,
    // The pinned platform-node patch preserves PTY upgrades under Bun bytecode.
    bytecode: item.os === "win32",
    naming: { entry: "[name].[ext]" },
    compile: {
      autoloadBunfig: false,
      autoloadDotenv: false,
      autoloadTsconfig: true,
      autoloadPackageJson: true,
      target: name.replace(pkg.name, "bun") as any,
      outfile: `dist/${name}/bin/stodex`,
      execArgv: [
        ...(item.os === "win32" ? ["--smol"] : []),
        `--user-agent=stodex/${Script.version}`,
        "--use-system-ca",
        "--",
      ],
      windows: {},
    },
    files: embeddedFileMap ? { "stodex-web-ui.gen.ts": embeddedFileMap } : {},
    entrypoints: [
      desktopFlag ? "./src/desktop/entry.ts" : "./src/index.ts",
      ...(desktopFlag ? [] : [workerPath]),
      "./src/workbench/search-worker.ts",
      "../workflow-engine/src/engine/script-worker.ts",
      "../workflow-engine/src/engine/python-worker.ts",
      "../codemode/src/interpreter/program-worker.ts",
      ...(embeddedFileMap ? ["stodex-web-ui.gen.ts"] : []),
    ],
    define: {
      STODEX_BUNDLED_CLI: "true",
      "process.env.USER_TYPE": JSON.stringify("external"),
      "process.env.CLAUDE_CODE_VERIFY_PLAN": JSON.stringify("false"),
      FFF_LIBC: JSON.stringify(item.abi === "musl" ? "musl" : "gnu"),
      STODEX_VERSION: `'${Script.version}'`,
      STODEX_MODELS_DEV: generated.modelsData,
      STODEX_WORKER_PATH: JSON.stringify("./worker.ts"),
      STODEX_SCRIPT_WORKER_PATH: JSON.stringify("./script-worker.ts"),
      STODEX_SEARCH_WORKER_PATH: JSON.stringify("./search-worker.ts"),
      STODEX_PYTHON_WORKER_PATH: JSON.stringify("./python-worker.ts"),
      STODEX_CODEMODE_WORKER_PATH: JSON.stringify("./program-worker.ts"),
      STODEX_CHANNEL: `'${Script.channel}'`,
      STODEX_LIBC: item.os === "linux" ? `'${item.abi ?? "glibc"}'` : "",
    },
  })

  if (!result.success) throw new AggregateError(result.logs, `Build failed for ${name}`)

  // Smoke test: only run if binary is for current platform
  if (item.os === process.platform && item.arch === process.arch && !item.abi) {
    const binaryPath = `dist/${name}/bin/stodex`
    console.log(`Running smoke test: ${binaryPath} --version`)
    try {
      const versionOutput = await $`${binaryPath} --version`.text()
      console.log(`Smoke test passed: ${versionOutput.trim()}`)
      // --version bypasses the CLI import graph and cannot detect broken bundles.
      if (!desktopFlag) {
        await $`${binaryPath} serve --help`.quiet()
        console.log(`Smoke test passed: ${binaryPath} serve --help`)
      }
      if (desktopFlag) {
        await $`${binaryPath} session-host --help`.quiet()
        console.log(`Smoke test passed: ${binaryPath} session-host --help`)
      }
    } catch (e) {
      console.error(`Smoke test failed for ${name}:`, e)
      process.exit(1)
    }
  }

  await $`rm -rf ./dist/${name}/bin/tui`
  await Bun.file(`dist/${name}/package.json`).write(
    JSON.stringify(
      {
        name,
        version: Script.version,
        files: ["bin"],
        preferUnplugged: true,
        os: [item.os],
        cpu: [item.arch],
        ...(item.abi ? { libc: [item.abi] } : {}),
      },
      null,
      2,
    ),
  )
  binaries[name] = Script.version
}

if (Script.release) {
  for (const key of Object.keys(binaries)) {
    if (key.includes("linux")) {
      await $`tar -czf ../../${key}.tar.gz *`.cwd(`dist/${key}/bin`)
    } else {
      await $`zip -r ../../${key}.zip *`.cwd(`dist/${key}/bin`)
    }
  }
  await $`gh release upload v${Script.version} ${Object.keys(binaries).map((key) => `./dist/${key}.${key.includes("linux") ? "tar.gz" : "zip"}`)} --clobber --repo ${process.env.GH_REPO}`
}

export { binaries }
