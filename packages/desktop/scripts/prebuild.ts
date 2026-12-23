#!/usr/bin/env bun
import { $ } from "bun"
import { copyFile } from "node:fs/promises"
import pkg from "../package.json"

import { resolveChannel } from "./utils"

const channel = resolveChannel()
// Windows arm64 packages are built on an x64 runner.
const arch = process.env.RUST_TARGET === "aarch64-pc-windows-msvc" ? "arm64" : process.arch
await $`bun ./scripts/copy-icons.ts ${channel}`
await $`bun ./scripts/copy-metainfo.ts ${channel}`

await $`bun script/build.ts --single --skip-install --skip-embed-web-ui --desktop`
  .cwd("../stodex")
  .env({
    ...process.env,
    STODEX_DESKTOP_ARCH: arch,
    STODEX_VERSION: process.env.STODEX_VERSION || pkg.version,
    STODEX_CHANNEL: channel,
    STODEX_RELEASE: "",
  })
await copyFile(
  `../stodex/dist/stodex-${process.platform === "win32" ? "windows" : process.platform}-${arch}/bin/stodex${process.platform === "win32" ? ".exe" : ""}`,
  `resources/stodex-cli${process.platform === "win32" ? ".exe" : ""}`,
)
