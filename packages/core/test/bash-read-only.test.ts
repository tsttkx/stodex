import { describe, expect, test } from "bun:test"
import { isReadOnlyBashCommand } from "@opencode-ai/core/tool/bash-read-only"

describe("Claude Bash read-only validation", () => {
  const cwd = process.cwd()

  test.each([
    "ls -la",
    "find . -maxdepth 2 -type f",
    "grep -n 'needle' package.json",
    "git status --short",
    "git diff --stat",
    "wc -l package.json",
    "date --iso-8601=seconds",
    "date -d 2026-10-03 --iso-8601=seconds",
    "date --iso-8601 +%Y",
    "head -n 20 package.json",
    "pwd && git status",
  ])("allows %s", (command) => {
    expect(isReadOnlyBashCommand(command, cwd)).toBe(true)
  })

  test.each([
    "echo hacked > output.txt",
    "curl https://example.com",
    "git -c core.fsmonitor=malicious status",
    "cd .. && git status",
    "bash -c 'touch output.txt'",
    "cat $HOME/.ssh/id_rsa",
    "cat *.json",
    "sed -i 's/a/b/' package.json",
    "find . -exec touch {} +",
    "date --iso-8601 100312002026",
    "date --iso-8601 10031200",
    "cat \\\\server\\share\\secret.txt",
  ])("denies %s", (command) => {
    expect(isReadOnlyBashCommand(command, cwd)).toBe(false)
  })
})
