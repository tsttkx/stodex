import { expect, test } from "bun:test"
import path from "node:path"
import { isSearchOrReadBashCommand, isSearchOrReadPowerShellCommand } from "../src-claude/stodex/presentation-classification"

test("history classifies shell tools without loading API error and execution dependencies", async () => {
  // A fresh process catches imports hidden by the renderer tests' warm module cache.
  const child = Bun.spawn([
    process.execPath, "--conditions=browser", "-e", `
      const { isSearchOrReadBashCommand, isSearchOrReadPowerShellCommand } = await import("./src-claude/stodex/presentation-classification.ts")
      const bash = isSearchOrReadBashCommand("cat README.md && rg needle src")
      const powershell = isSearchOrReadPowerShellCommand("gc README.md | Select-String needle")
      console.log(JSON.stringify({ bash, powershell, modules: Object.keys(require.cache).map(path => path.replaceAll("\\\\", "/")) }))
    `,
  ], { cwd: path.resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" })
  const [output, error, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ])
  expect(error).toBe("")
  expect(code).toBe(0)
  const result = JSON.parse(output) as {
    bash: { isSearch: boolean; isRead: boolean; isList: boolean }
    powershell: { isSearch: boolean; isRead: boolean }
    modules: string[]
  }
  expect(result.bash).toEqual({ isSearch: true, isRead: true, isList: false })
  expect(result.powershell).toEqual({ isSearch: true, isRead: true })
  expect(result.modules.filter(file =>
    file.includes("/services/api/errors.") || file.includes("/tools/BashTool/BashTool.") ||
    file.includes("/core/src/session/runner/") || file.includes("/src-ccb/"),
  )).toEqual([])
})

test("Bash history keeps Claude's compound command, quote, redirection, and heredoc classification", () => {
  expect(isSearchOrReadBashCommand("cat 'a; b' | head -n 5")).toEqual({ isRead: true, isSearch: false, isList: false })
  expect(isSearchOrReadBashCommand("echo start; rg needle src && ls")).toEqual({ isRead: false, isSearch: true, isList: true })
  expect(isSearchOrReadBashCommand("cat README.md > output.txt")).toEqual({ isRead: true, isSearch: false, isList: false })
  expect(isSearchOrReadBashCommand("cat <<'EOF'\ntext; not a command\nEOF")).toEqual({ isRead: true, isSearch: false, isList: false })
  for (const command of ["", "echo only", "cat file; python script.py", "git status"]) {
    expect(isSearchOrReadBashCommand(command)).toEqual({ isRead: false, isSearch: false, isList: false })
  }
})

test("PowerShell history preserves aliases and keeps unknown or mutating commands visible", () => {
  expect(isSearchOrReadPowerShellCommand("GC file | SELECT-STRING needle")).toEqual({ isRead: true, isSearch: true })
  expect(isSearchOrReadPowerShellCommand("ls")).toEqual({ isRead: true, isSearch: true })
  for (const command of ["", "write-host only", "gc file; rm file", "constructor", "__proto__"]) {
    expect(isSearchOrReadPowerShellCommand(command)).toEqual({ isRead: false, isSearch: false })
  }
})
