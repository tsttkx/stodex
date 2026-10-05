import { describe, expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Shell } from "@opencode-ai/core/shell"
import { trackedCommand } from "@opencode-ai/core/session/cwd-command"
import { tmpdir } from "./fixture/tmpdir"

const bash = Shell.gitbash() ?? Bun.which("bash")
const powershell = Bun.which("pwsh") ?? Bun.which("powershell")

describe.skipIf(!bash)("Bash command transport", () => {
  for (const [name, command, expected] of [
    ["quoted variable", "printf '%s' '$STODEX_SHELL_REVIEW'", "$STODEX_SHELL_REVIEW"],
    ["quoted command substitution", "printf '%s' '$(printf expanded)'", "$(printf expanded)"],
    ["quoted backticks", "printf '%s' '`printf expanded`'", "`printf expanded`"],
    ["multiline command", "printf first\nprintf second", "firstsecond"],
    ["literal newline", "printf '%s' 'first\nsecond'", "first\nsecond"],
    ["backslashes", String.raw`printf '%s' 'one\two'`, String.raw`one\two`],
    ["heredoc", "cat <<'END'\n$STODEX_SHELL_REVIEW\nEND", "$STODEX_SHELL_REVIEW\n"],
    ["runtime variable", "STODEX_SHELL_REVIEW=inside; printf '%s' \"$STODEX_SHELL_REVIEW\"", "inside"],
    ["positional argument count", "printf '%s' \"$#\"", "1"],
    ["unused positional argument", "printf '%s' \"$2\"", ""],
  ] as const) {
    for (const tracking of [false, true])
      test(`preserves ${name}${tracking ? " with directory tracking" : ""}`, async () => {
        await using tmp = await tmpdir()
        const file = path.join(tmp.path, "cwd.txt")
        const prepared = tracking ? trackedCommand(bash!, command, file) : command
        const child = Bun.spawn([bash!, "--noprofile", "--norc", ...Shell.args(bash!, prepared, tmp.path)], {
          cwd: tmp.path,
          env: {
            ...process.env,
            HOME: tmp.path,
            BASH_ENV: path.join(tmp.path, "no-env"),
            STODEX_SHELL_REVIEW: "outside",
          },
          stdout: "pipe",
          stderr: "pipe",
        })
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])
        expect({ stdout, stderr, code }).toEqual({ stdout: expected, stderr: "", code: 0 })
        if (tracking) expect(path.resolve(FSUtil.windowsPath((await Bun.file(file).text()).trim()))).toBe(tmp.path)
      })
  }

  test("records a changed directory when a later command fails and preserves its exit code", async () => {
    await using tmp = await tmpdir()
    await mkdir(path.join(tmp.path, "nested"))
    const file = path.join(tmp.path, "cwd.txt")
    const child = Bun.spawn(
      [
        bash!,
        "--noprofile",
        "--norc",
        ...Shell.args(bash!, trackedCommand(bash!, "cd nested; (exit 7)", file), tmp.path),
      ],
      {
        cwd: tmp.path,
        env: { ...process.env, HOME: tmp.path, BASH_ENV: path.join(tmp.path, "no-env") },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    expect(await child.exited).toBe(7)
    expect(await Bun.file(file).exists()).toBeTrue()
    expect(path.resolve(FSUtil.windowsPath((await Bun.file(file).text()).trim()))).toBe(path.join(tmp.path, "nested"))
  })
})

describe.skipIf(!powershell)("PowerShell directory tracking", () => {
  const native = `& '${process.execPath.replace(/'/g, "''")}' -e `
  for (const [name, command, code] of [
    ["native failure", `${native}'process.exit(7)'`, 7],
    ["native success followed by a cmdlet failure", `${native}'process.exit(0)'; Write-Error 'expected failure'`, 1],
    ["native failure followed by a successful cmdlet", `${native}'process.exit(7)'; Write-Output recovered`, 0],
    ["cmdlet failure", "Write-Error 'expected failure'", 1],
    ["successful cmdlet", "Write-Output done", 0],
  ] as const) {
    test(`preserves ${name}`, async () => {
      await using tmp = await tmpdir()
      const file = path.join(tmp.path, "cwd.txt")
      const child = Bun.spawn(
        [powershell!, ...Shell.args(powershell!, trackedCommand(powershell!, command, file), tmp.path)],
        {
          cwd: tmp.path,
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const result = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(result[2]).toBe(code)
      expect((await Bun.file(file).text()).trim()).toBe(tmp.path)
    })
  }
})
