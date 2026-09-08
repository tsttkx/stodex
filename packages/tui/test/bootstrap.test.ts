import { expect, test } from "bun:test"
import { bootstrap } from "../src-ink/bootstrap"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"

test("core bootstrap does not wait for the command catalog", async () => {
  const commands = new Promise(() => {})
  const response = { data: [] }
  const client = {
    command: { list: () => commands },
    config: { providers: () => Promise.resolve({ data: { providers: [] } }) },
    app: { agents: () => Promise.resolve(response) },
    v2: { skill: { list: () => Promise.resolve({ data: { location: {}, data: [] } }) } },
    session: {
      list: () => Promise.resolve(response),
      status: () => Promise.resolve({ data: {} }),
    },
    permission: { list: () => Promise.resolve(response) },
    question: { list: () => Promise.resolve(response) },
  } as unknown as ReturnType<typeof createOpencodeClient>

  const load = bootstrap(client)
  const result = await Promise.race([
    load.core.then(() => "ready"),
    Bun.sleep(100).then(() => "blocked"),
  ])

  expect(result).toBe("ready")
})
