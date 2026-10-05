import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { ScriptShell } from "../../src/tool/shell/script"
import { ShellPrompt } from "../../src/tool/shell/prompt"

describe("experimental Static Python input", () => {
  test("default command schema remains required", () => {
    expect(() => Schema.decodeUnknownSync(ShellPrompt.Parameters)({ python: "print(1)" })).toThrow()
    expect(Schema.decodeUnknownSync(ShellPrompt.Parameters)({ command: "python3 --version" }).command).toBe(
      "python3 --version",
    )
  })

  test("source requires the real Static execution role", () => {
    const input = Schema.decodeUnknownSync(ScriptShell.Parameters)({
      python: "print('test')",
      timeout: 1000,
      workdir: "/workspace",
    })
    for (const role of [undefined, "general", "intake", "architect", "scheduler", "coordinator"]) {
      expect(() => ScriptShell.resolve(input, role)).toThrow("only for Static")
    }
    for (const role of ["worker", "reviewer"]) {
      expect(ScriptShell.resolve(input, role)).toEqual({
        command: ScriptShell.pythonScriptCommand(input.python!),
        timeout: 1000,
        workdir: "/workspace",
      })
    }
  })

  test("ordinary commands retain their working directory and timeout", () => {
    const input = Schema.decodeUnknownSync(ScriptShell.Parameters)({
      command: "python3 --version",
      timeout: 1200,
      workdir: "/workspace",
    })
    expect(ScriptShell.resolve(input)).toEqual({
      command: "python3 --version",
      timeout: 1200,
      workdir: "/workspace",
    })
  })

  test("rejects ambiguous, missing and invalid source inputs", () => {
    expect(() => ScriptShell.resolve({})).toThrow("exactly one")
    expect(() => ScriptShell.resolve({ command: "true", python: "print(1)" }, "worker")).toThrow("exactly one")
    for (const python of ["", "bad\0source", "x".repeat(65537), "中".repeat(22000)]) {
      expect(() => ScriptShell.resolve({ python }, "reviewer")).toThrow()
    }
    for (const timeout of [-1, 0, 1.5]) {
      expect(() => Schema.decodeUnknownSync(ScriptShell.Parameters)({ python: "print(1)", timeout })).toThrow()
    }
  })
})
