import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { cliIt } from "../lib/cli-process"

cliIt.live(
  "stats --days excludes historical usage inside a recently updated session",
  ({ home, opencode }) =>
    Effect.gen(function* () {
      const now = Date.now()
      const sessionID = "ses_stats_window"
      const messages = [
        { name: "old", created: now - 3 * 86_400_000, cost: 90, input: 900 },
        { name: "recent", created: now - 60_000, cost: 2, input: 100 },
      ].map((entry) => ({
        info: {
          id: `msg_stats_${entry.name}`,
          sessionID,
          role: "assistant",
          parentID: "msg_stats_parent",
          modelID: entry.name,
          providerID: "test",
          agent: "general",
          mode: "general",
          path: { cwd: home, root: home },
          time: { created: entry.created, completed: entry.created + 1 },
          cost: entry.cost,
          tokens: { input: entry.input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [],
      }))
      const file = path.join(home, "stats.json")
      yield* Effect.promise(() =>
        Bun.write(
          file,
          JSON.stringify({
            info: {
              id: sessionID,
              slug: "stats-window",
              projectID: "global",
              directory: home,
              title: "recently updated old session",
              version: "test",
              time: { created: now - 3 * 86_400_000, updated: now },
              cost: 92,
              tokens: { input: 1000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            messages,
          }),
        ),
      )
      opencode.expectExit(yield* opencode.spawn(["import", file]), 0, "import stats fixture")
      const recent = yield* opencode.spawn(["stats", "--days", "1", "--models"])
      opencode.expectExit(recent, 0, "stats --days 1")
      expect(recent.stdout).toMatch(/Total Cost\s+\$2\.00/)
      expect(recent.stdout).toMatch(/Messages\s+1 /)
      expect(recent.stdout).toMatch(/Input\s+100 /)
      expect(recent.stdout).toContain("test/recent")
      expect(recent.stdout).not.toContain("test/old")
      const all = yield* opencode.spawn(["stats", "--models"])
      opencode.expectExit(all, 0, "stats all time")
      expect(all.stdout).toMatch(/Total Cost\s+\$92\.00/)
      expect(all.stdout).toMatch(/Messages\s+2 /)
      expect(all.stdout).toContain("test/old")
      expect(all.stdout).toContain("test/recent")
    }),
  90_000,
)
