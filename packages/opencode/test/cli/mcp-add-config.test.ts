import { expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { parse } from "jsonc-parser"
import { cliIt } from "../lib/cli-process"

cliIt.live(
  "MCP add updates the effective JSONC configuration",
  ({ home, opencode }) =>
    Effect.gen(function* () {
      const json = path.join(home, ".config", "stodex", "stodex.json")
      const jsonc = path.join(home, ".config", "stodex", "stodex.jsonc")
      const before = '{"username":"keep-lower-source"}'
      yield* Effect.promise(() => Bun.write(json, before))
      yield* Effect.promise(() =>
        Bun.write(
          jsonc,
          '{\n // keep this comment\n "mcp": { "fixture": { "type": "remote", "url": "http://127.0.0.1:1/old", "enabled": false } }\n}',
        ),
      )
      const result = yield* opencode.spawn(["mcp", "add", "fixture", "--url", "http://127.0.0.1:1/new"], {
        timeoutMs: 60_000,
      })
      opencode.expectExit(result, 0)
      const saved = yield* Effect.promise(() => Bun.file(jsonc).text())
      expect(parse(saved).mcp.fixture.url).toBe("http://127.0.0.1:1/new")
      expect(saved).toContain("// keep this comment")
      expect(yield* Effect.promise(() => Bun.file(json).text())).toBe(before)
    }),
  90_000,
)
