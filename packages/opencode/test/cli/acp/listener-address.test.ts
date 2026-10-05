import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { cliIt } from "../../lib/cli-process"
import { createAcpClient } from "./acp-test-client"
import { initialize, newSession } from "./helpers"

describe("ACP listener addresses", () => {
  for (const hostname of ["::1", "127.0.0.1"]) {
    cliIt.live(
      `creates a real session through ${hostname}`,
      ({ opencode, home }) =>
        Effect.gen(function* () {
          const handle = yield* opencode.acp({ extraArgs: ["--hostname", hostname, "--port", "0"] })
          const client = createAcpClient(handle)
          yield* initialize(client)
          const session = yield* newSession(client, home)
          expect(session.sessionId).toStartWith("ses_")
          expect(session.configOptions?.some((option) => option.id === "model")).toBe(true)
        }),
      60_000,
    )
  }
})
