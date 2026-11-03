export * as ConfigUserFile from "./user-file"

import path from "node:path"
import { Effect } from "effect"
import type { FSUtil } from "../fs-util"

/** Both config loaders merge JSON first and JSONC second. An empty first-run
 * template has no overrides and must not take ownership of imported settings. */
export function select(fs: FSUtil.Interface, directory: string, fallback: "stodex.json" | "stodex.jsonc") {
  return Effect.gen(function* () {
    const json = path.join(directory, "stodex.json")
    const jsonc = path.join(directory, "stodex.jsonc")
    const [plain, preferred] = yield* Effect.all([fs.existsSafe(json), fs.existsSafe(jsonc)], { concurrency: 2 })
    if (!preferred) return plain ? json : path.join(directory, fallback)
    if (!plain) return jsonc
    const content = yield* fs.readFileStringSafe(jsonc).pipe(Effect.orElseSucceed(() => undefined))
    return content?.trim() === "{}" ? json : jsonc
  })
}
