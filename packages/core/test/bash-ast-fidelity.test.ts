import { describe, expect, test } from "bun:test"
import { HookCondition } from "../src/hook/condition"
import { parseForSecurity } from "../src/tool/bash-ast/ast"
import { Shell } from "../src/shell"

describe("Bash argument fidelity", () => {
  test.each([
    ["SUB=status; printf -v SUB %s push; git $SUB", "Bash(git push:*)"],
    ['SUB=status; export "SUB=push"; git $SUB', "Bash(git push:*)"],
    ["SUB=status; read SUB <<< push; git $SUB", "Bash(git push:*)"],
    ["[[ safe =~ $(printf x) ]]", "Bash(printf:*)"],
    ["[[ safe =~ `printf x` ]]", "Bash(printf:*)"],
    ["git > /dev/null push", "Bash(git push:*)"],
    ['printf "%s" "result: $(printf value)"', "Bash(printf %s result: value)"],
    ['printf "%s" "$((1 + 2))"', "Bash(printf %s 3)"],
    ['printf "%s" "prefix$HOME"', "Bash(printf %s prefix/some/home)"],
  ])("does not skip a matching hook: %s", async (command, condition) => {
    const match = await HookCondition.prepare("Bash", { command }, process.cwd())
    expect(match(condition)).toBe(true)
  })

  test.each([
    ['SUB=push; printf "%s" " $SUB "', ["printf", "%s", " push "]],
    ['SUB=push; printf "%s" "\t$SUB\t"', ["printf", "%s", "\tpush\t"]],
    ['printf "%s" "text\n"', ["printf", "%s", "text\n"]],
    ['printf "%s" "你好 😀"', ["printf", "%s", "你好 😀"]],
  ] as const)("preserves quoted bytes: %s", async (command, expected) => {
    const parsed = await parseForSecurity(command)
    expect(parsed.kind).toBe("simple")
    if (parsed.kind !== "simple") return
    expect(parsed.commands.at(-1)?.argv).toEqual([...expected])
  })

  test.each(["echo \ud800; printf hidden", "echo '\ud800'; printf hidden"])(
    "rejects malformed Unicode instead of swallowing a command: %s",
    async (command) => {
      expect((await parseForSecurity(command)).kind).toBe("too-complex")
    },
  )

  test("literal expansion syntax does not run unrelated hooks", async () => {
    const match = await HookCondition.prepare("Bash", { command: "printf '%s' '$((1 + 2))'" }, process.cwd())
    expect(match("Bash(printf:*)")).toBe(true)
    expect(match("Bash(git:*)")).toBe(false)
  })

  test("quoted arguments agree with actual Bash output", async () => {
    const shell = process.platform === "win32" ? Shell.gitbash() : Bun.which("bash")
    expect(shell).toBeDefined()
    if (!shell) return
    for (const command of [
      'SUB=push; printf "%s" " $SUB "',
      'SUB=push; printf "%s" "\t$SUB\t"',
      'printf "%s" "text\n"',
      'printf "%s" "你好 😀"',
      'printf "%s" " "',
    ]) {
      const parsed = await parseForSecurity(command)
      expect(parsed.kind).toBe("simple")
      if (parsed.kind !== "simple") continue
      const child = Bun.spawn([shell, "--noprofile", "--norc", "-c", command], {
        env: { ...process.env, BASH_ENV: "", ENV: "" },
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      })
      expect(parsed.commands.at(-1)?.argv[2]).toBe(await new Response(child.stdout).text())
      expect(await child.exited).toBe(0)
    }
  })
})
