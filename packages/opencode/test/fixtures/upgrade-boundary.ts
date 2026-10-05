import { mock } from "bun:test"

const scenario = process.argv[2]!
const calls: unknown[] = []
const cancelled = Symbol("cancel")
class UpgradeFailedError extends Error {
  stderr = "fixture installer failure"
}
mock.module("@opencode-ai/core/installation/version", () => ({
  InstallationVersion: "2.0.1",
  InstallationChannel: "latest",
}))
const { getReleaseType } = await import("../../src/installation")
mock.module("../../src/installation", () => ({
  Installation: {
    method: async () => (scenario === "manual-cancel" || scenario.startsWith("manual-unknown-") ? "unknown" : "npm"),
    latest: async (method?: string) => {
      calls.push(["latest", method])
      return scenario === "auto-older" ? "2.0.0" : scenario === "auto-invalid" ? "invalid" : "2.0.2"
    },
    upgrade: async (method: string, target: string) => {
      calls.push(["upgrade", method, target])
      if (scenario === "manual-failure") throw new UpgradeFailedError("fixture upgrade failed")
      if (scenario === "manual-unexpected-failure") throw new Error("fixture unexpected failure")
    },
    getReleaseType,
    Event: { UpdateAvailable: { type: "update.available" }, Updated: { type: "updated" } },
    UpgradeFailedError,
  },
}))
mock.module("../../src/cli/ui", () => ({ UI: { empty() {}, println() {}, logo: () => "" } }))
mock.module("@clack/prompts", () => ({
  intro() {},
  outro() {},
  log: { info() {}, error() {}, warn() {} },
  spinner: () => ({ start() {}, stop() {} }),
  select: async (input: { message: string }) => {
    if (input.message === "Select installation method") return scenario === "manual-unknown-accept" ? "pnpm" : cancelled
    return scenario.startsWith("manual-unknown-") ? true : cancelled
  },
  isCancel: (value: unknown) => value === cancelled,
}))
mock.module("../../src/config/config", () => ({ Config: { Service: { use() {} } } }))
mock.module("../../src/effect/app-runtime", () => ({ AppRuntime: { runPromise: async () => ({ autoupdate: true }) } }))
mock.module("@opencode-ai/core/flag/flag", () => ({
  Flag: { OPENCODE_DISABLE_AUTOUPDATE: false, OPENCODE_ALWAYS_NOTIFY_UPDATE: false },
}))
mock.module("../../src/bus/global", () => ({
  GlobalBus: {
    emit: (...args: unknown[]) => {
      calls.push(["event", ...args])
    },
  },
}))

if (scenario.startsWith("manual")) {
  const { UpgradeCommand } = await import("../../src/cli/cmd/upgrade")
  await UpgradeCommand.handler(scenario === "manual-method" ? { method: "yarn" } : {})
} else {
  const { upgrade } = await import("../../src/cli/upgrade")
  await upgrade()
}
console.log(JSON.stringify(calls))
