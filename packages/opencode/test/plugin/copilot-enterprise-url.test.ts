import { expect, test } from "bun:test"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { CopilotAuthPlugin } from "../../src/plugin/github-copilot/copilot"

const input = {
  client: createOpencodeClient({ baseUrl: "http://127.0.0.1:1" }),
  project: { id: "copilot-enterprise-fixture", worktree: import.meta.dir, time: { created: 0 } },
  directory: import.meta.dir,
  worktree: import.meta.dir,
  experimental_workspace: {
    register() {
      throw new Error("Unexpected workspace registration")
    },
  },
  serverUrl: new URL("http://127.0.0.1:1"),
  $: Bun.$,
}

for (const value of [
  "https://company.ghe.com/login",
  "company.ghe.com/path",
  "https://company.ghe.com/?redirect=somewhere",
  "https://company.ghe.com/#fragment",
  "https://name:password@company.ghe.com",
  "ftp://company.ghe.com",
]) {
  test(`Copilot rejects an enterprise endpoint that is not a domain: ${value}`, async () => {
    const hooks = await CopilotAuthPlugin(input)
    const method = hooks.auth!.methods[0]
    if (method.type !== "oauth") throw new Error("Missing OAuth method")
    const prompt = method.prompts!.find((prompt) => prompt.key === "enterpriseUrl")!
    if (prompt.type !== "text") throw new Error("Missing enterprise prompt")
    expect(prompt.validate!(value)).toBeString()
  })
}

for (const value of [
  "company.ghe.com",
  "https://company.ghe.com/",
  "HTTPS://Company.GHE.com",
  "http://company.ghe.com:8443/",
]) {
  test(`Copilot accepts an enterprise domain: ${value}`, async () => {
    const hooks = await CopilotAuthPlugin(input)
    const method = hooks.auth!.methods[0]
    if (method.type !== "oauth") throw new Error("Missing OAuth method")
    const prompt = method.prompts!.find((prompt) => prompt.key === "enterpriseUrl")!
    if (prompt.type !== "text") throw new Error("Missing enterprise prompt")
    expect(prompt.validate!(value)).toBeUndefined()
  })
}
