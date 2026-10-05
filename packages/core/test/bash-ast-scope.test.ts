import { describe, expect, test } from "bun:test"
import { HookCondition } from "../src/hook/condition"
import { parseForSecurity } from "../src/tool/bash-ast/ast"

describe("Bash conditional variable scope", () => {
  test.each([
    "SUB=status; false || SUB=push; git $SUB",
    "SUB=status; false && SUB=push; git $SUB",
    "SUB=status; if true; then SUB=push; fi; git $SUB",
    "SUB=status; if false; then :; else SUB=push; fi; git $SUB",
    "SUB=status; if false; then :; elif SUB=push; then :; fi; git $SUB",
    "SUB=status; for item in a b; do git $SUB; SUB=push; done",
    'SUB=status; while test "$SUB" = status; do SUB=push; done; git $SUB',
  ])("does not skip hooks after conditional mutation: %s", async (command) => {
    const match = await HookCondition.prepare("Bash", { command }, process.cwd())
    expect(match("Bash(git push:*)")).toBe(true)
    expect(match("Bash(git status:*)")).toBe(true)
  })

  test.each([
    "SUB=status; if true; then SUB=push; git $SUB; fi",
    "SUB=status; if false; then :; else SUB=push; git $SUB; fi",
  ])("tracks sequential assignments within a branch: %s", async (command) => {
    const match = await HookCondition.prepare("Bash", { command }, process.cwd())
    expect(match("Bash(git push:*)")).toBe(true)
  })

  test.each([
    "SUB=status; SUB=push & wait; git $SUB",
    "SUB=status; (SUB=push); git $SUB",
    "SUB=status; SUB=push | cat; git $SUB",
    "SUB=status; VALUE=$(SUB=push); git $SUB",
  ])("keeps subshell assignments isolated: %s", async (command) => {
    const parsed = await parseForSecurity(command)
    expect(parsed.kind).toBe("simple")
    if (parsed.kind !== "simple") return
    expect(parsed.commands.find((entry) => entry.argv[0] === "git")?.argv).toEqual(["git", "status"])
  })

  test.each([
    "SUB=status && git $SUB",
    "SUB=status; if true; then SUB=status; fi; git $SUB",
    "SUB=status; if true; then OTHER=push; fi; git $SUB",
    "SUB=status; false || SUB=status; git $SUB",
  ])("preserves provable literal arguments: %s", async (command) => {
    const parsed = await parseForSecurity(command)
    expect(parsed.kind).toBe("simple")
    if (parsed.kind !== "simple") return
    expect(parsed.commands.find((entry) => entry.argv[0] === "git")?.argv).toEqual(["git", "status"])
  })

  test.each([
    'SUB=status; false || SUB=push; git "prefix$SUB"',
    'SUB=status; if true; then unset SUB; fi; git "prefix$SUB"',
    'HOME=status; if true; then HOME=push; fi; git "prefix$HOME"',
    'SUB=status; false || SUB=push; SUB+=suffix; git "$SUB"',
  ])("does not turn uncertain values into literal string fragments: %s", async (command) => {
    expect((await parseForSecurity(command)).kind).toBe("too-complex")
  })

  test("a later unconditional assignment restores a known value", async () => {
    const parsed = await parseForSecurity("SUB=status; false || SUB=push; SUB=diff; git $SUB")
    expect(parsed.kind).toBe("simple")
    if (parsed.kind !== "simple") return
    expect(parsed.commands.at(-1)?.argv).toEqual(["git", "diff"])
  })
})
