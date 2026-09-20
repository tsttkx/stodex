import { cp, mkdir, readdir } from "node:fs/promises"
import path from "node:path"

import { RUST_TARGET } from "./utils"

if (!RUST_TARGET) throw new Error("RUST_TARGET not defined")

const source = path.join(process.cwd(), "dist")
const destination = path.join(source, "bundles")

await mkdir(destination, { recursive: true })
await Promise.all(
  (await readdir(source))
    .filter((name) => name !== "bundles")
    .map((name) => cp(path.join(source, name), path.join(destination, name), { recursive: true })),
)
