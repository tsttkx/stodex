import { describe, expect, test } from "bun:test"
import { bashSecurityIssue, bashSecurityIssueAsync } from "../src/tool/bash-security"
import { parseForSecurity } from "../src/tool/bash-ast/ast"

describe("Claude Bash security validators", () => {
  test("allows ordinary commands and quoted heredoc content", () => {
    expect(bashSecurityIssue("printf 'hello world'")).toBeUndefined()
    expect(bashSecurityIssue("cat <<'EOF'\n$(not executed)\nEOF")).toBeUndefined()
  })

  test("requires approval for parser-differential and expansion patterns", () => {
    expect(bashSecurityIssue("echo $(id)")?.check).toBe("command-substitution")
    expect(bashSecurityIssue("cat safe.txt \\; echo secret")?.check).toBe("escaped-operator")
    expect(bashSecurityIssue("printf x\u00a0printf y")?.check).toBe("unicode-whitespace")
    expect(bashSecurityIssue("echo {safe,unsafe}")?.check).toBe("brace-expansion")
  })

  test("covers Claude dangerous command and data-access checks", () => {
    expect(bashSecurityIssue("jq -f filter.jq input.json")?.check).toBe("jq-file-argument")
    expect(bashSecurityIssue("cat /proc/self/environ")?.check).toBe("proc-environ")
    expect(bashSecurityIssue("zmodload zsh/system")?.check).toBe("zsh-dangerous-command")
    expect(bashSecurityIssue("echo $IFS cat /etc/passwd")?.check).toBe("ifs-injection")
  })

  test("uses Claude's AST parser as a fail-closed approval gate", async () => {
    const parsed = await parseForSecurity("echo first && echo second")
    expect(parsed.kind).toBe("simple")
    if (parsed.kind === "simple") expect(parsed.commands.map((command) => command.argv[0])).toEqual(["echo", "echo"])

    expect((await bashSecurityIssueAsync("echo $(id)"))?.check).toBe("ast-too-complex")
    expect((await bashSecurityIssueAsync("for value in a b; do echo $value; done"))?.check).toBe("ast-too-complex")
  })
})
