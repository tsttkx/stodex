import { readFileSync } from "node:fs"
import path from "node:path"
import { ParentStartupState } from "./parent-startup-state"

const state = JSON.stringify(path.join(import.meta.dir, "parent-startup-state.ts"))
Bun.plugin({ name: "real-cli-before-spawn-boundary", setup(build) {
  build.onLoad({ filter: /[\\/]node_modules[\\/]effect[\\/]/ }, args => {
    if (!ParentStartupState.spawned) throw new Error("EFFECT_BEFORE_REAL_CLI_HOST_SPAWN: " + args.path)
    return { loader: args.path.endsWith(".ts") ? "ts" : "js", contents: readFileSync(args.path, "utf8") }
  })
  build.onLoad({ filter: /[\\/]cli[\\/]session-host-control\.ts$/ }, args => {
    const before = 'child.once("spawn", () => options.onSpawn?.({ sessionID, hostID }))'
    const source = readFileSync(args.path, "utf8")
    if (source.split(before).length !== 2) throw new Error("Real host spawn boundary changed")
    return { loader: "ts", contents: `import { ParentStartupState } from ${state};\n` + source.replace(before,
      'child.once("spawn", () => { ParentStartupState.spawn(); options.onSpawn?.({ sessionID, hostID }) })') }
  })
  build.onLoad({ filter: /[\\/]stodex[\\/]src[\\/]config[\\/]tui\.ts$/ }, args => {
    ParentStartupState.configuration()
    return { loader: "ts", contents: readFileSync(args.path, "utf8") }
  })
  // Keep the real CLI, host, configuration, SDK and runtime; the terminal render
  // is replaced so this process-level regression does not require a ConPTY.
  build.onLoad({ filter: /[\\/]cli[\\/]tui[\\/]preload\.ts$/ }, () => ({ loader: "ts", contents: `
    import { ParentStartupState } from ${state};
    export async function preload() { ParentStartupState.preload(); }
  ` }))
  build.onLoad({ filter: /[\\/]cli[\\/]tui[\\/]layer\.ts$/ }, () => ({ loader: "ts", contents: `
    import { Effect } from "effect";
    import { ParentStartupState } from ${state};
    export function run(input) { return Effect.promise(() => ParentStartupState.render(input)); }
  ` }))
} })

await import("../../../src/cli")
