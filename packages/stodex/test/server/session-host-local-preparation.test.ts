import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

test("a bound local Session host warms only its own Location and cancels scoped preparation on shutdown", async () => {
  await using root = await tmpdir()
  const child = Bun.spawn(
    [process.execPath, "--conditions=browser", "./test/server/fixtures/session-host-local-preparation.ts", root.path],
    {
      cwd: path.resolve(import.meta.dir, "../.."),
      env: {
        ...process.env,
        STODEX_DB: path.join(root.path, "preparation.sqlite"),
        STODEX_SERVER_PASSWORD: "private-listener-test",
        STODEX_DISABLE_MODELS_FETCH: "1",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(110_000),
    },
  )
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0) throw Error(stderr + "\n" + stdout)
  expect(stdout).toContain("LOCAL_HOST_PREPARATION_CONTRACT_OK")
}, 115_000)
