import assert from "node:assert/strict"
import { plugin } from "bun"

// Import the real source entrypoint in a fresh process. A warm test runner can
// conceal eager dependencies that were already imported by unrelated tests.
plugin({
  name: "startup-command-boundary",
  setup(build) {
    build.onLoad({ filter: /(?:[\\/]execa[\\/]|axios|highlight\.js|@anthropic-ai[\\/]sdk[\\/](?:index|client)|src-claude[\\/]utils[\\/](?:ide|promptEditor)\.ts|core[\\/]src[\\/]session[\\/]insights)/ }, (args) => {
      throw new Error(`UI startup loaded a command-only dependency: ${args.path}`)
    })
  },
})

const entry = await import("../../src-ink/index")
assert.equal(typeof entry.run, "function")
process.stdout.write("STARTUP_IMPORT_OK\n")
process.exit(0)
