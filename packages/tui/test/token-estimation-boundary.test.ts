import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  bytesPerTokenForFileType,
  roughTokenCountEstimation,
  roughTokenCountEstimationForFileType,
  roughTokenCountEstimationForMessage,
  roughTokenCountEstimationForMessages,
} from "../src-claude/services/tokenEstimation"

test("local estimates retain text rounding and dense JSON file budgets", () => {
  expect(roughTokenCountEstimation("")).toBe(0)
  expect(roughTokenCountEstimation("abcdefghij")).toBe(3)
  expect(roughTokenCountEstimation("abcdefghij", 2)).toBe(5)
  for (const extension of ["json", "jsonl", "jsonc"]) {
    expect(bytesPerTokenForFileType(extension)).toBe(2)
    expect(roughTokenCountEstimationForFileType("abcdefghij", extension)).toBe(5)
  }
  expect(bytesPerTokenForFileType("ts")).toBe(4)
  expect(roughTokenCountEstimationForFileType("abcdefghij", "ts")).toBe(3)
})

test("local message estimates retain tool, thinking, media, and message aggregation", () => {
  const messages = [
    { type: "user", message: { content: "abcdefgh" } },
    {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "abcdefgh" },
          { type: "thinking", thinking: "abcdefgh", signature: "" },
          { type: "redacted_thinking", data: "abcdefgh" },
          { type: "tool_use", id: "call", name: "Tool", input: {} },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "call",
            content: [
              { type: "text", text: "abcdefgh" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "x".repeat(100_000) } },
              {
                type: "document",
                source: { type: "base64", media_type: "application/pdf", data: "x".repeat(100_000) },
              },
            ],
          },
        ],
      },
    },
  ]
  expect(messages.map(roughTokenCountEstimationForMessage)).toEqual([2, 8, 4002])
  expect(roughTokenCountEstimationForMessages(messages)).toBe(4012)
  expect(roughTokenCountEstimationForMessage({ type: "progress" })).toBe(0)
})

test.each(["BEDROCK", "VERTEX"])(
  "legacy %s settings cannot start remote token counting",
  async (provider) => {
    const directory = mkdtempSync(join(tmpdir(), "stodex-token-boundary-"))
    const requests: string[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        requests.push(request.url)
        return Response.json({ error: "Remote token counting must remain disabled" }, { status: 500 })
      },
    })
    try {
      const child = Bun.spawn(
        [
          process.execPath,
          "--eval",
          `const bootstrap = await import(${JSON.stringify(new URL("../src-claude/bootstrap/state.ts", import.meta.url).href)});
bootstrap.setOriginalCwd(${JSON.stringify(directory)});
bootstrap.setCwdState(${JSON.stringify(directory)});
bootstrap.setProjectRoot(${JSON.stringify(directory)});
const estimate = await import(${JSON.stringify(new URL("../src-claude/services/tokenEstimation.ts", import.meta.url).href)});
const modelStrings = bootstrap.getModelStrings();
const loaded = new Set(Object.keys(require.cache));
const input = [{ get role() { throw new Error('Disabled counter must not inspect messages'); } }];
const tools = [{ get name() { throw new Error('Disabled counter must not inspect tools'); } }];
const results = await Promise.all([
  estimate.countTokensWithAPI(''),
  estimate.countTokensWithAPI('private content'),
  estimate.countMessagesTokensWithAPI(input, tools),
  estimate.countTokensViaHaikuFallback(input, tools),
]);
await new Promise(resolve => setTimeout(resolve, 25));
console.log(JSON.stringify({
  results,
  modelUnchanged: bootstrap.getModelStrings() === modelStrings,
  newModules: Object.keys(require.cache).filter(name => !loaded.has(name)),
}));`,
        ],
        {
          cwd: fileURLToPath(new URL("..", import.meta.url)),
          env: {
            ...process.env,
            USER_TYPE: "external",
            CLAUDE_CONFIG_DIR: join(directory, "config"),
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            CLAUDE_CODE_USE_BEDROCK: provider === "BEDROCK" ? "1" : "",
            CLAUDE_CODE_USE_VERTEX: provider === "VERTEX" ? "1" : "",
            CLAUDE_CODE_USE_FOUNDRY: "",
            ANTHROPIC_BASE_URL: server.url.href,
            ANTHROPIC_BEDROCK_BASE_URL: server.url.href,
            ANTHROPIC_VERTEX_BASE_URL: server.url.href,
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
      expect(JSON.parse(stdout)).toEqual({ results: [0, null, null, null], modelUnchanged: true, newModules: [] })
      expect(requests).toEqual([])
    } finally {
      server.stop(true)
      expect(dirname(directory)).toBe(tmpdir())
      expect(basename(directory).startsWith("stodex-token-boundary-")).toBe(true)
      rmSync(directory, { recursive: true, force: true })
    }
  },
  30000,
)
