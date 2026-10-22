import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionHost } from "../../src/cli/session-host"
import { tmpdir } from "../fixture/fixture"
import { isolatedEnv } from "../lib/cli-process"

test("startup timeout reports its own attempt without rendering previous host logs", async () => {
  await using temp = await tmpdir()
  const sessionID = SessionSchema.ID.create()
  const root = path.join(temp.path, "agent-hosts")
  await mkdir(root)
  const log = path.join(root, `${sessionID}.log`)
  await Bun.write(log, 'previous launch: listener-ready\nold diagnostic must not appear in the session picker\n')
  const manager = SessionHost.manager({
    stateDirectory: temp.path,
    env: isolatedEnv(temp.path, "{}"),
    readyTimeout: 1,
  })
  const error = await Effect.runPromise(
    manager.ensure({ sessionID, directory: temp.path }).pipe(Effect.flip),
  )
  expect(error.message).toContain("Session host did not become ready")
  expect(error.message).toContain(log)
  expect(error.message).not.toMatch(/[\r\n]/)
  expect(error.message).not.toContain("listener-ready")
  expect(error.message).not.toContain("old diagnostic")
  const lines = (await Bun.file(log).text()).trim().split(/\r?\n/)
  const launch = JSON.parse(lines.find((line) => line.startsWith('{"event":"session-host-launch"'))!)
  expect(error.message).toContain(launch.hostID)
  expect(launch).toMatchObject({
    event: "session-host-launch",
    hostID: expect.any(String),
    startedAt: expect.any(String),
    entry: expect.any(String),
  })
}, 30_000)
