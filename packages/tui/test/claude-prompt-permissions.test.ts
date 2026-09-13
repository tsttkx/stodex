import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { isAutoModeAllowlistedTool } from "../src-claude/utils/permissions/classifierDecision.js"

test.each([
  "Read",
  "Grep",
  "Glob",
  "LSP",
  "ToolSearch",
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
  "TodoWrite",
  "TaskCreate",
  "TaskGet",
  "TaskUpdate",
  "TaskList",
  "TaskStop",
  "TaskOutput",
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
  "TeamCreate",
  "TeamDelete",
  "SendMessage",
  "Sleep",
  "classify_result",
])("classifier keeps the existing fast path for %s", (name) => {
  expect(isAutoModeAllowlistedTool(name)).toBe(true)
})

test.each([
  "Write",
  "Edit",
  "Bash",
  "PowerShell",
  "WebFetch",
  "mcp__server__write",
  "TerminalCapture",
  "OverflowTest",
  "VerifyPlanExecution",
  "DiscoverSkills",
  "Workflow",
  "unknown-tool",
])("classifier does not add an automatic approval for %s", (name) => {
  expect(isAutoModeAllowlistedTool(name)).toBe(false)
})

test("system and subagent prompts retain ordinary guidance without unavailable features", async () => {
  const directory = mkdtempSync(join(tmpdir(), "stodex-claude-prompts-"))
  try {
    // Match the compile-time macro boundary without adding globals or mocking
    // prompt generation. The child process isolates settings and prompt caches.
    const child = Bun.spawn(
      [
        process.execPath,
        "--define",
        'MACRO.ISSUES_EXPLAINER:"report issues through the application"',
        "--eval",
        `const { setOriginalCwd, setCwdState, setProjectRoot } = await import(${JSON.stringify(new URL("../src-claude/bootstrap/state.ts", import.meta.url).href)});
setOriginalCwd(${JSON.stringify(directory)});
setCwdState(${JSON.stringify(directory)});
setProjectRoot(${JSON.stringify(directory)});
const { getSystemPrompt, enhanceSystemPromptWithEnvDetails } = await import(${JSON.stringify(new URL("../src-claude/constants/prompts.ts", import.meta.url).href)});
const standard = await getSystemPrompt([], "test-model", ["extra-directory"]);
const repeated = await getSystemPrompt([], "test-model", ["extra-directory"]);
const subagent = await enhanceSystemPromptWithEnvDetails(["Existing agent instructions"], "test-model", ["extra-directory"], new Set(["DiscoverSkills"]));
process.env.CLAUDE_CODE_SIMPLE = "1";
const simple = await getSystemPrompt([], "test-model");
console.log(JSON.stringify({ standard, repeated, subagent, simple }));`,
      ],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: {
          ...process.env,
          USER_TYPE: "external",
          CLAUDE_CONFIG_DIR: join(directory, "config"),
          CLAUDE_CODE_SIMPLE: "",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
    const result: { standard: string[]; repeated: string[]; subagent: string[]; simple: string[] } = JSON.parse(stdout)
    expect(result.repeated).toEqual(result.standard)
    expect(result.standard.join("\n")).toContain("# System")
    expect(result.standard.join("\n")).toContain("# Executing actions with care")
    expect(result.standard.join("\n")).toContain("If the user denies a tool you call")
    expect(result.standard.join("\n")).toContain("report issues through the application")
    expect(result.standard.join("\n")).toContain("write down any important information you might need later")
    expect(result.standard.join("\n")).toContain("extra-directory")
    expect(result.standard.join("\n")).not.toContain("DiscoverSkills")
    expect(result.standard.join("\n")).not.toContain("Function Result Clearing")
    expect(result.subagent).toHaveLength(3)
    expect(result.subagent[0]).toBe("Existing agent instructions")
    expect(result.subagent[1]).toContain("only use absolute file paths")
    expect(result.subagent[2]).toContain("extra-directory")
    expect(result.subagent.join("\n")).not.toContain("DiscoverSkills")
    expect(result.simple).toHaveLength(1)
    expect(result.simple[0]).toContain(`CWD: ${directory}`)
  } finally {
    expect(dirname(directory)).toBe(tmpdir())
    expect(basename(directory).startsWith("stodex-claude-prompts-")).toBe(true)
    rmSync(directory, { recursive: true, force: true })
  }
}, 30000)
