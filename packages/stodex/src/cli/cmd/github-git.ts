type RunGit = (args: string[]) => Promise<{ exitCode: number; stdout: Uint8Array }>

export async function installGitCredentials(run: RunGit, token: string) {
  const key = "http.https://github.com/.extraheader"
  const previous = await run(["config", "--local", "--null", "--get-all", key])
  if (previous.exitCode !== 0 && previous.exitCode !== 1) throw new Error("Could not read existing Git credentials")
  const values = previous.exitCode === 0 ? new TextDecoder().decode(previous.stdout).split("\0").slice(0, -1) : []
  const credentials = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")
  const installed = await run(["config", "--local", "--replace-all", key, `AUTHORIZATION: basic ${credentials}`])
  if (installed.exitCode !== 0) throw new Error("Could not configure Git credentials")
  return async () => {
    const removed = await run(["config", "--local", "--unset-all", key])
    if (removed.exitCode !== 0 && removed.exitCode !== 5) throw new Error("Could not remove temporary Git credentials")
    for (const value of values) {
      const restored = await run(["config", "--local", "--add", key, value])
      if (restored.exitCode !== 0) throw new Error("Could not restore Git credentials")
    }
  }
}
