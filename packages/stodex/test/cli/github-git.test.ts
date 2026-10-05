import { expect, test } from "bun:test"
import path from "node:path"
import { installGitCredentials } from "../../src/cli/cmd/github-git"
import { tmpdir } from "../fixture/fixture"

test.each([[], ["original"], ["first header", "second\nheader", ""]].map((headers) => ({ headers })))(
  "restores the exact original Git credential headers: $headers", async ({ headers }) => {
    await using directory = await tmpdir({ git: true })
    const globalConfig = path.join(directory.path, "global-config")
    await Bun.write(globalConfig, '[user]\nname = Existing User\nemail = existing@example.test\n')
    const run = async (args: string[]) => {
      const child = Bun.spawn(["git", "-C", directory.path, ...args], {
        env: { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" },
        stdout: "pipe", stderr: "pipe",
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited,
      ])
      return { stdout: new Uint8Array(stdout), stderr, exitCode }
    }
    const key = "http.https://github.com/.extraheader"
    for (const value of headers) expect((await run(["config", "--local", "--add", key, value])).exitCode).toBe(0)
    const before = await run(["config", "--local", "--null", "--get-all", key])
    const restore = await installGitCredentials(run, "fixture-token")
    expect(new TextDecoder().decode((await run(["config", "--local", "--get-all", key])).stdout)).toBe(
      `AUTHORIZATION: basic ${Buffer.from("x-access-token:fixture-token").toString("base64")}\n`,
    )
    await restore()
    const after = await run(["config", "--local", "--null", "--get-all", key])
    expect(after.stdout).toEqual(before.stdout)
    expect(after.exitCode).toBe(before.exitCode)
    expect(await Bun.file(globalConfig).text()).toBe('[user]\nname = Existing User\nemail = existing@example.test\n')
  }, 30_000,
)
