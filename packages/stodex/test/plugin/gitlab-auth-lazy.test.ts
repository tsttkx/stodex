import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

test.each(["loaders", "success", "cancel", "wrong-state", "missing-code", "token-error", "timeout", "invalid-url"])(
  "GitLab lazy OAuth boundary preserves %s behavior with real local HTTP",
  async (scenario) => {
    await using temp = await tmpdir()
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures", "gitlab-auth-lazy.mjs"), scenario], {
      cwd: temp.path,
      env: {
        SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: process.env.PATH,
        HOME: temp.path, USERPROFILE: temp.path, TEMP: temp.path, TMP: temp.path,
        XDG_DATA_HOME: path.join(temp.path, "data"),
        GITLAB_OAUTH_CLIENT_ID: "local-client",
      },
      stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(12_000),
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    expect(stdout).toContain("GITLAB_OAUTH_BOUNDARY_OK " + scenario)
  },
  15_000,
)
