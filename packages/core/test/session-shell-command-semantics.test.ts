import { describe, expect, test } from "bun:test"
import { interpretBashCommandResult } from "@opencode-ai/core/session/shell-bash-command-semantics"
import { interpretPowerShellCommandResult } from "@opencode-ai/core/session/shell-powershell-command-semantics"

describe("Claude shell command semantics", () => {
  test("uses the last Bash pipeline command and preserves informational exit codes", () => {
    expect(interpretBashCommandResult("printf value | rg missing", 1, "", "")).toEqual({
      isError: false,
      message: "No matches found",
    })
    expect(interpretBashCommandResult("find . -name missing", 1, "", "")).toEqual({
      isError: false,
      message: "Some directories were inaccessible",
    })
    expect(interpretBashCommandResult("diff before after", 1, "", "")).toEqual({
      isError: false,
      message: "Files differ",
    })
    expect(interpretBashCommandResult("test -f missing", 1, "", "")).toEqual({
      isError: false,
      message: "Condition is false",
    })
    expect(interpretBashCommandResult("[ -f missing ]", 1, "", "")).toEqual({
      isError: false,
      message: "Condition is false",
    })
  })

  test("does not mistake quoted operators or earlier commands for the exit source", () => {
    expect(interpretBashCommandResult("printf 'rg missing | false'; grep absent file", 1, "", "")).toEqual({
      isError: false,
      message: "No matches found",
    })
    expect(interpretBashCommandResult("rg missing || false", 1, "", "")).toEqual({
      isError: true,
      message: "Command failed with exit code 1",
    })
    expect(interpretBashCommandResult("rg missing", 2, "", "")).toEqual({ isError: true })
  })

  test("preserves PowerShell external command semantics", () => {
    expect(interpretPowerShellCommandResult("& 'C:\\Tools\\rg.exe' missing", 1, "", "")).toEqual({
      isError: false,
      message: "No matches found",
    })
    expect(interpretPowerShellCommandResult("Write-Output x | FINDSTR.EXE missing", 1, "", "")).toEqual({
      isError: false,
      message: "No matches found",
    })
    expect(interpretPowerShellCommandResult("robocopy source target", 7, "", "")).toEqual({
      isError: false,
      message: "Files copied successfully",
    })
    expect(interpretPowerShellCommandResult("robocopy source target", 6, "", "")).toEqual({
      isError: false,
      message: "Robocopy completed (no errors)",
    })
    expect(interpretPowerShellCommandResult("robocopy source target", 8, "", "")).toEqual({ isError: true })
  })
})
