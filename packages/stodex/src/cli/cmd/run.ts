import type { PermissionV1 } from "@stodex-ai/core/v1/permission"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { truthy } from "@stodex-ai/core/flag/flag"
import type { Argv } from "yargs"
import path from "path"
import { pathToFileURL } from "url"
import { open } from "node:fs/promises"
import { Effect } from "effect"
import { UI } from "../ui"
import { effectCmd } from "../effect-cmd"
import { EOL } from "os"
import { Filesystem } from "@/util/filesystem"
import { createStodexClient, type StodexClient, type PermissionConfig, type ToolPart } from "@stodex-ai/sdk/v2"
import { FormatError, FormatUnknownError } from "../error"
import { claudeRunResult, createRunUsage } from "../run-result"
import { loadClaudeMcpConfig } from "../claude-mcp-config"
import {
  CLAUDE_ADD_DIRS,
  CLAUDE_PERMISSION_DIRS,
  ClaudeRunStartupError,
  prepareClaudeRunStartup,
} from "../claude-run-startup"
import {
  applyClaudePermissionUpdateToSettings,
  parseClaudePermissionPromptResult,
  permissionRulesSettings,
  permissionSettingsRules,
  resolveClaudeToolName,
  type PermissionDestination,
  type PermissionMode,
  type PermissionSettings,
  type PermissionUpdate,
} from "../claude-permission-prompt"

type ModelInput = Parameters<StodexClient["session"]["prompt"]>[0]["model"]

function pick(value: string | undefined): ModelInput | undefined {
  if (!value) return undefined
  const [providerID, ...rest] = value.split("/")
  return {
    providerID,
    modelID: rest.join("/"),
  } as ModelInput
}

function resolveRunInput(value?: string, piped?: string): string | undefined {
  if (!value) {
    return piped
  }

  if (!piped) {
    return value
  }

  return value + "\n" + piped
}

function claudeDirectories(name: string) {
  const value = process.env[name]
  if (!value) return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []
  } catch {
    return []
  }
}

function parseStreamJsonInput(value: string | undefined) {
  if (!value?.trim()) return undefined
  const messages = value
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => {
      const parsed: unknown = JSON.parse(line)
      if (!isRecord(parsed) || parsed.type !== "user" || !isRecord(parsed.message)) return undefined
      const content = parsed.message.content
      if (typeof content === "string") return content
      if (!Array.isArray(content)) return undefined
      return content
        .flatMap((item) => (isRecord(item) && item.type === "text" && typeof item.text === "string" ? [item.text] : []))
        .join("")
    })
    .filter((item): item is string => item !== undefined && item.length > 0)
  if (messages.length === 0) throw new Error("--input-format=stream-json requires at least one user message")
  return messages.join("\n")
}

function replayStreamJsonUserMessages(value: string | undefined) {
  if (!value?.trim()) return
  for (const line of value.split(/\r?\n/).filter((item) => item.trim())) {
    const parsed: unknown = JSON.parse(line)
    if (!isRecord(parsed) || parsed.type !== "user" || !isRecord(parsed.message)) continue
    writeClaudeStreamMessage(parsed)
  }
}

function permissionRules(mode: string | undefined): PermissionV1.Ruleset | undefined {
  if (!mode || mode === "default") return undefined
  if (mode === "acceptEdits") return [{ permission: "edit", action: "allow", pattern: "*" }]
  if (mode === "plan") {
    return [
      { permission: "edit", action: "deny", pattern: "*" },
      { permission: "bash", action: "deny", pattern: "*" },
    ]
  }
  if (mode === "dontAsk") return [{ permission: "*", action: "deny", pattern: "*" }]
  if (mode === "bypassPermissions") return [{ permission: "*", action: "allow", pattern: "*" }]
  return [
    { permission: "edit", action: "allow", pattern: "*" },
    { permission: "bash", action: "ask", pattern: "*" },
  ]
}

function parseClaudeToolList(tools: string[]) {
  if (tools.length === 0) return []
  const result: string[] = []
  for (const toolString of tools) {
    if (!toolString) continue
    let current = ""
    let isInParens = false
    for (const char of toolString) {
      if (char === "(") {
        isInParens = true
        current += char
        continue
      }
      if (char === ")") {
        isInParens = false
        current += char
        continue
      }
      if (char === "," && !isInParens) {
        if (current.trim()) result.push(current.trim())
        current = ""
        continue
      }
      if (char === " " && !isInParens) {
        if (current.trim()) result.push(current.trim())
        current = ""
        continue
      }
      current += char
    }
    if (current.trim()) result.push(current.trim())
  }
  return result
}

function unescapeClaudeRuleContent(content: string) {
  return content.replace(/\\\(/g, "(").replace(/\\\)/g, ")").replace(/\\\\/g, "\\")
}

function firstUnescaped(value: string, character: string) {
  for (let index = 0; index < value.length; index++) {
    if (value[index] !== character) continue
    let backslashes = 0
    let cursor = index - 1
    while (cursor >= 0 && value[cursor] === "\\") {
      backslashes++
      cursor--
    }
    if (backslashes % 2 === 0) return index
  }
  return -1
}

function lastUnescaped(value: string, character: string) {
  for (let index = value.length - 1; index >= 0; index--) {
    if (value[index] !== character) continue
    let backslashes = 0
    let cursor = index - 1
    while (cursor >= 0 && value[cursor] === "\\") {
      backslashes++
      cursor--
    }
    if (backslashes % 2 === 0) return index
  }
  return -1
}

function parseClaudePermissionRule(value: string) {
  const open = firstUnescaped(value, "(")
  if (open === -1) return { toolName: value }
  const close = lastUnescaped(value, ")")
  if (close <= open || close !== value.length - 1) return { toolName: value }
  const toolName = value.slice(0, open)
  if (!toolName) return { toolName: value }
  const content = value.slice(open + 1, close)
  if (!content || content === "*") return { toolName }
  return { toolName, ruleContent: unescapeClaudeRuleContent(content) }
}

function claudePermissionRules(
  values: string[] | undefined,
  effect: "allow" | "deny",
  available: string[],
): PermissionV1.Ruleset {
  return parseClaudeToolList(values ?? []).flatMap((value) => {
    const rule = parseClaudePermissionRule(value)
    const permission = resolveClaudeToolName(rule.toolName, available)
    if (rule.ruleContent === undefined) return [{ permission, pattern: "*", action: effect }]
    if (!rule.ruleContent.endsWith(":*")) return [{ permission, pattern: rule.ruleContent, action: effect }]
    const prefix = rule.ruleContent.slice(0, -2)
    return [
      { permission, pattern: prefix, action: effect },
      { permission, pattern: `${prefix} *`, action: effect },
    ]
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function permissionPromptToolID(name: string) {
  if (!name.startsWith("mcp__")) return name
  const separator = name.indexOf("__", 5)
  if (separator < 0) return name
  const sanitize = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "_")
  return `${sanitize(name.slice(5, separator))}_${sanitize(name.slice(separator + 2))}`
}

function isClaudeEffort(value: string | undefined): value is "low" | "medium" | "high" | "max" {
  return value === "low" || value === "medium" || value === "high" || value === "max"
}

function parseClaudeSessionID(value: string | undefined) {
  if (value === undefined) return undefined
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value : undefined
}

function stodexSessionID(value: string) {
  return `ses_${value}`
}

function parseJsonSchema(value: string | undefined): Record<string, unknown> | undefined {
  if (!value) return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("schema must be a JSON object")
    return parsed as Record<string, unknown>
  } catch (error) {
    throw new Error(`Invalid --json-schema: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function finalAssistant(value: unknown) {
  if (!Array.isArray(value)) return undefined
  const message = value.findLast((item) => isRecord(item) && item.type === "assistant")
  if (!isRecord(message) || !Array.isArray(message.content)) return undefined
  const text = message.content
    .flatMap((item) => (isRecord(item) && item.type === "text" && typeof item.text === "string" ? [item.text] : []))
    .join("\n")
    .trim()
  const model = isRecord(message.model) && typeof message.model.id === "string" ? message.model.id : undefined
  return {
    id: typeof message.id === "string" ? message.id : crypto.randomUUID(),
    model,
    text,
  }
}

function executionLimit(value: unknown) {
  if (!Array.isArray(value)) return undefined
  const lastUserIndex = value.findLastIndex((item) => isRecord(item) && item.type === "user")
  const synthetic = value
    .slice(lastUserIndex + 1)
    .findLast(
      (item) =>
        isRecord(item) &&
        item.type === "synthetic" &&
        isRecord(item.metadata) &&
        (isRecord(item.metadata.maxTurnsReached) || typeof item.metadata.maxBudgetUsd === "number"),
    )
  if (!isRecord(synthetic) || !isRecord(synthetic.metadata)) return undefined
  if (isRecord(synthetic.metadata.maxTurnsReached)) {
    const maxTurns = synthetic.metadata.maxTurnsReached.maxTurns
    if (typeof maxTurns !== "number") return undefined
    return {
      subtype: "error_max_turns" as const,
      message: `Reached maximum number of turns (${maxTurns})`,
      text: `Error: Reached max turns (${maxTurns})`,
    }
  }
  const maxBudgetUsd = synthetic.metadata.maxBudgetUsd
  if (typeof maxBudgetUsd !== "number") return undefined
  return {
    subtype: "error_max_budget_usd" as const,
    message: `Reached maximum budget ($${maxBudgetUsd})`,
    text: `Error: Exceeded USD budget (${maxBudgetUsd})`,
  }
}

type PromptFile = {
  uri: string
  name: string
}

const ATTACH_FILE_MAX_BYTES = 10 * 1024 * 1024

type Inline = {
  icon: string
  title: string
  description?: string
}

type SessionInfo = {
  id: string
  title?: string
  directory?: string
  metadata?: Record<string, unknown>
  permission?: PermissionV1.Ruleset
}

function inline(info: Inline) {
  const suffix = info.description ? UI.Style.TEXT_DIM + ` ${info.description}` + UI.Style.TEXT_NORMAL : ""
  UI.println(UI.Style.TEXT_NORMAL + info.icon, UI.Style.TEXT_NORMAL + info.title + suffix)
}

function block(info: Inline, output?: string) {
  UI.empty()
  inline(info)
  if (!output?.trim()) return
  UI.println(output)
  UI.empty()
}

function formatRunError(error: unknown) {
  return FormatError(error) ?? FormatUnknownError(error)
}

function writeClaudeResult(input: Parameters<typeof claudeRunResult>[0]) {
  process.stdout.write(JSON.stringify(claudeRunResult(input)) + EOL)
}

function writeClaudeStreamMessage(message: Record<string, unknown>) {
  process.stdout.write(JSON.stringify(message) + EOL)
}

function claudeUsage(input?: {
  input?: number
  output?: number
  reasoning?: number
  cacheRead?: number
  cacheWrite?: number
}) {
  return {
    input_tokens: input?.input ?? 0,
    output_tokens: input?.output ?? 0,
    cache_creation_input_tokens: input?.cacheWrite ?? 0,
    cache_read_input_tokens: input?.cacheRead ?? 0,
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    service_tier: "standard",
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
    inference_geo: "",
    iterations: [],
    speed: "standard",
  }
}

function claudeAssistantMessage(input: {
  sessionID: string
  messageID: string
  model: string
  content: ReadonlyArray<Record<string, unknown>>
  stopReason?: string | null
  usage?: ReturnType<typeof claudeUsage>
}) {
  return {
    type: "assistant",
    message: {
      id: input.messageID,
      type: "message",
      role: "assistant",
      model: input.model,
      content: input.content,
      stop_reason: input.stopReason ?? null,
      stop_sequence: null,
      usage: input.usage ?? claudeUsage(),
    },
    parent_tool_use_id: null,
    uuid: crypto.randomUUID(),
    session_id: input.sessionID,
  }
}

async function tool(part: { tool: string }) {
  inline({
    icon: "\u2699",
    title: part.tool,
  })
}

async function toolError(part: { tool: string }) {
  inline({
    icon: "✗",
    title: `${part.tool} failed`,
  })
}

export const RunCommand = effectCmd({
  command: "run [message..]",
  describe: "run stodex with a message",
  // --attach connects to a remote server (no local instance needed); the
  // default path runs an in-process server and needs the project instance.
  instance: (args) => !args.attach,
  // For --dir without --attach, load instance for the resolved target dir.
  // The handler also chdirs (preserving the legacy order: chdir → file resolution).
  directory: (args) => (args.dir && !args.attach ? path.resolve(process.cwd(), args.dir) : process.cwd()),
  builder: (yargs: Argv) =>
    yargs
      .positional("message", {
        describe: "message to send",
        type: "string",
        array: true,
        default: [],
      })
      .option("command", {
        describe: "the command to run, use message for args",
        type: "string",
      })
      .option("continue", {
        alias: ["c"],
        describe: "continue the last session",
        type: "boolean",
      })
      .option("session", {
        alias: ["s"],
        describe: "session id to continue",
        type: "string",
      })
      .option("fork", {
        describe: "fork the session before continuing (requires --continue or --session)",
        type: "boolean",
      })
      .option("share", {
        type: "boolean",
        describe: "share the session",
      })
      .option("model", {
        type: "string",
        alias: ["m"],
        describe: "model to use in the format of provider/model",
      })
      .option("agent", {
        type: "string",
        describe: "agent to use",
      })
      .option("format", {
        type: "string",
        choices: ["default", "json"],
        default: "default",
        describe: "format: default (formatted) or json (raw JSON events)",
      })
      .option("fork-session", {
        type: "boolean",
        describe: "fork the session before continuing (Claude-compatible alias)",
      })
      .option("resume", {
        type: "string",
        describe: "resume a session by id (Claude-compatible alias for --session)",
      })
      .option("session-id", {
        type: "string",
        describe: "use a specific unused UUID for the Claude-compatible session ID",
      })
      .option("output-format", {
        type: "string",
        choices: ["text", "json", "stream-json"],
        describe: "Claude-compatible headless output format",
      })
      .option("json-schema", {
        type: "string",
        describe: "JSON Schema for structured output",
      })
      .option("include-partial-messages", {
        type: "boolean",
        default: false,
        describe: "include partial text updates with --output-format=stream-json",
      })
      .option("include-hook-events", {
        type: "boolean",
        default: false,
        describe: "include all hook lifecycle events with --output-format=stream-json",
      })
      .option("verbose", {
        type: "boolean",
        default: false,
        describe: "include verbose SDK messages with --output-format=stream-json",
      })
      .option("input-format", {
        type: "string",
        choices: ["text", "stream-json"],
        default: "text",
        describe: "headless input format",
      })
      .option("replay-user-messages", {
        type: "boolean",
        default: false,
        describe: "re-emit stream-json user messages for acknowledgment",
      })
      .option("max-turns", {
        type: "number",
        describe: "maximum number of agentic turns in headless mode",
      })
      .option("max-budget-usd", {
        type: "number",
        describe: "maximum dollar amount to spend on API calls in headless mode",
      })
      .option("task-budget", {
        type: "number",
        describe: "API-side task budget in tokens",
      })
      .option("permission-mode", {
        type: "string",
        choices: ["default", "acceptEdits", "plan", "auto", "bypassPermissions", "dontAsk"],
        describe: "permission mode for the headless session",
      })
      .option("allowed-tools", {
        alias: ["allowedTools"],
        type: "string",
        array: true,
        describe: 'comma or space-separated tool rules to allow (for example "Bash(git:*) Edit")',
      })
      .option("tools", {
        type: "string",
        array: true,
        describe: 'available built-in tools; use "" for none, "default" for all, or names such as "Bash,Edit,Read"',
      })
      .option("disallowed-tools", {
        alias: ["disallowedTools"],
        type: "string",
        array: true,
        describe: 'comma or space-separated tool rules to deny (for example "Bash(git:*) Edit")',
      })
      .option("settings", {
        type: "string",
        describe: "path to a settings JSON file or a JSON string to load additional settings from",
      })
      .option("setting-sources", {
        type: "string",
        describe: "comma-separated list of setting sources to load (user, project, local)",
      })
      .option("add-dir", {
        type: "string",
        array: true,
        describe: "additional directories to allow tool access to",
      })
      .option("mcp-config", {
        type: "string",
        array: true,
        describe: "load MCP servers from JSON files or strings (space-separated)",
      })
      .option("strict-mcp-config", {
        type: "boolean",
        default: false,
        describe: "only use MCP servers from --mcp-config, ignoring all other MCP configurations",
      })
      .option("permission-prompt-tool", {
        type: "string",
        hidden: true,
        describe: "MCP tool to use for permission prompts (only works in headless mode)",
      })
      .option("system-prompt", {
        type: "string",
        describe: "replace the default system prompt",
      })
      .option("append-system-prompt", {
        type: "string",
        describe: "append text to the system prompt",
      })
      .option("system-prompt-file", {
        type: "string",
        describe: "replace the default system prompt with file contents",
      })
      .option("append-system-prompt-file", {
        type: "string",
        describe: "append file contents to the system prompt",
      })
      .option("file", {
        alias: ["f"],
        type: "string",
        array: true,
        describe: "file(s) to attach to message",
      })
      .option("title", {
        type: "string",
        describe: "title for the session (uses truncated prompt if no value provided)",
      })
      .option("name", {
        alias: ["n"],
        type: "string",
        describe: "set the Claude-compatible display name for this session",
      })
      .option("attach", {
        type: "string",
        describe: "attach to a running stodex server (e.g., http://localhost:4096)",
      })
      .option("password", {
        alias: ["p"],
        type: "string",
        describe: "basic auth password (defaults to STODEX_SERVER_PASSWORD)",
      })
      .option("username", {
        alias: ["u"],
        type: "string",
        describe: "basic auth username (defaults to STODEX_SERVER_USERNAME or 'stodex')",
      })
      .option("dir", {
        type: "string",
        describe: "directory to run in, path on remote server if attaching",
      })
      .option("port", {
        type: "number",
        describe: "port for the local server (defaults to random port if no value provided)",
      })
      .option("variant", {
        type: "string",
        describe: "model variant (provider-specific reasoning effort, e.g., high, max, minimal)",
      })
      .option("thinking", {
        type: "string",
        choices: ["enabled", "adaptive", "disabled"],
        describe: "thinking mode: enabled/adaptive or disabled",
      })
      .option("max-thinking-tokens", {
        type: "number",
        hidden: true,
        describe: "deprecated maximum thinking token budget in headless mode",
      })
      .option("effort", {
        type: "string",
        choices: ["low", "medium", "high", "max"],
        describe: "effort level for the current session",
      })
      .option("fallback-model", {
        type: "string",
        describe: "model to use after repeated capacity failures",
      })
      .option("auto", {
        type: "boolean",
        describe: "auto-approve permissions that are not explicitly denied (dangerous!)",
        default: false,
      })
      .option("yolo", {
        type: "boolean",
        hidden: true,
        default: false,
      })
      .option("dangerously-skip-permissions", {
        type: "boolean",
        hidden: true,
        default: false,
      })
      .middleware(async (raw) => {
        const args = raw as {
          attach?: string
          dir?: string
          settings?: string
          "setting-sources"?: string
          "add-dir"?: string[]
        }
        const directory = args.dir && !args.attach ? path.resolve(process.cwd(), args.dir) : process.cwd()
        await prepareClaudeRunStartup({
          directory,
          settings: args.settings,
          settingSources: args["setting-sources"],
          addDirs: args["add-dir"] ?? [],
        }).then(
          (result) => result.warnings.forEach((warning) => process.stderr.write(`${warning}${EOL}`)),
          (error) => {
            const stage = error instanceof ClaudeRunStartupError ? error.stage : "--add-dir"
            process.stderr.write(
              `Error processing ${stage}: ${error instanceof Error ? error.message : String(error)}${EOL}`,
            )
            process.exit(1)
          },
        )
      }, true),
  handler: Effect.fn("Cli.run")(function* (args) {
    const { Agent } = yield* Effect.promise(() => import("@/agent/agent"))
    const { RuntimeFlags } = yield* Effect.promise(() => import("@/effect/runtime-flags"))
    const { InstanceRef } = yield* Effect.promise(() => import("@/effect/instance-ref"))
    const { ServerAuth } = yield* Effect.promise(() => import("@/server/auth"))
    const agentSvc = yield* Agent.Service
    const flags = yield* RuntimeFlags.Service
    const localInstance = yield* InstanceRef
    yield* Effect.promise(async () => {
      const permissionMode = args["permission-mode"]
      const sessionName = args.name?.trim() || undefined
      const requestedClaudeSessionID = parseClaudeSessionID(args["session-id"])
      if (args["session-id"] !== undefined && requestedClaudeSessionID === undefined) {
        UI.error("Invalid session ID. Must be a valid UUID.")
        process.exit(1)
      }
      if (
        requestedClaudeSessionID !== undefined &&
        (args.continue || args.resume !== undefined || args.session !== undefined) &&
        !args["fork-session"] &&
        !args.fork
      ) {
        UI.error("--session-id can only be used with --continue, --resume, or --session if --fork-session is also specified.")
        process.exit(1)
      }
      const auto =
        args.auto ||
        args.yolo ||
        args["dangerously-skip-permissions"] ||
        permissionMode === "bypassPermissions"
      const maxThinkingTokens = process.env.MAX_THINKING_TOKENS
        ? Number.parseInt(process.env.MAX_THINKING_TOKENS, 10)
        : args["max-thinking-tokens"]
      const thinkingConfig =
        args.thinking === "enabled" || args.thinking === "adaptive"
          ? ({ type: "adaptive" } as const)
          : args.thinking === "disabled"
            ? ({ type: "disabled" } as const)
            : maxThinkingTokens !== undefined && maxThinkingTokens > 0
              ? ({ type: "enabled", budgetTokens: maxThinkingTokens } as const)
              : maxThinkingTokens === 0
                ? ({ type: "disabled" } as const)
                : undefined
      const thinking = thinkingConfig !== undefined && thinkingConfig.type !== "disabled"
      const outputFormat = args["output-format"] ?? (args.format === "json" ? "json" : "text")
      const claudeJson = args["output-format"] === "json"
      const legacyJsonEvents = args["output-format"] === undefined && args.format === "json"
      const structuredSchema = parseJsonSchema(args["json-schema"])
      if (args["max-turns"] !== undefined && (!Number.isInteger(args["max-turns"]) || args["max-turns"] < 0)) {
        UI.error("--max-turns must be a non-negative integer")
        process.exit(1)
      }
      if (
        args["max-budget-usd"] !== undefined &&
        (!Number.isFinite(args["max-budget-usd"]) || args["max-budget-usd"] <= 0)
      ) {
        UI.error("--max-budget-usd must be a positive number greater than 0")
        process.exit(1)
      }
      if (args["task-budget"] !== undefined && (!Number.isInteger(args["task-budget"]) || args["task-budget"] <= 0)) {
        UI.error("--task-budget must be a positive integer")
        process.exit(1)
      }
      if (args["include-partial-messages"] && outputFormat !== "stream-json") {
        UI.error("--include-partial-messages requires --output-format=stream-json")
        process.exit(1)
      }
      if (outputFormat === "stream-json" && !args.verbose) {
        UI.error("--output-format=stream-json requires --verbose")
        process.exit(1)
      }
      if (args["input-format"] === "stream-json" && outputFormat !== "stream-json") {
        UI.error("--input-format=stream-json requires --output-format=stream-json")
        process.exit(1)
      }
      if (args["replay-user-messages"] && (args["input-format"] !== "stream-json" || outputFormat !== "stream-json")) {
        UI.error("--replay-user-messages requires --input-format=stream-json and --output-format=stream-json")
        process.exit(1)
      }

      let message = [...args.message, ...(args["--"] || [])]
        .map((arg) => (arg.includes(" ") ? `"${arg.replace(/"/g, '\\"')}"` : arg))
        .join(" ")

      const root = Filesystem.resolve(process.cwd())
      const directory = (() => {
        if (!args.dir) return args.attach ? undefined : root
        if (args.attach) return args.dir

        try {
          process.chdir(path.isAbsolute(args.dir) ? args.dir : path.join(root, args.dir))
          return process.cwd()
        } catch {
          UI.error("Failed to change directory to " + args.dir)
          process.exit(1)
        }
      })()
      async function readSystemPromptFile(value: string | undefined) {
        if (!value) return undefined
        const filePath = path.resolve(directory ?? root, value)
        if (!(await Filesystem.exists(filePath))) {
          UI.error(`System prompt file not found: ${value}`)
          process.exit(1)
        }
        return Bun.file(filePath).text()
      }

      const systemPromptFile = await readSystemPromptFile(args["system-prompt-file"])
      const appendSystemPromptFile = await readSystemPromptFile(args["append-system-prompt-file"])
      if (systemPromptFile !== undefined && args["system-prompt"] !== undefined) {
        UI.error("Cannot use both --system-prompt and --system-prompt-file. Please use only one.")
        process.exit(1)
      }
      if (appendSystemPromptFile !== undefined && args["append-system-prompt"] !== undefined) {
        UI.error("Cannot use both --append-system-prompt and --append-system-prompt-file. Please use only one.")
        process.exit(1)
      }
      const systemPrompt =
        [systemPromptFile, args["system-prompt"], appendSystemPromptFile, args["append-system-prompt"]]
          .filter((value): value is string => typeof value === "string" && value.length > 0)
          .join("\n") || undefined
      const mcpConfig = await loadClaudeMcpConfig(args["mcp-config"] ?? [], directory ?? root)
      if (mcpConfig.errors.length > 0) {
        process.stderr.write(`Error: Invalid MCP configuration:\n${mcpConfig.errors.join("\n")}\n`)
        process.exit(1)
      }
      const attachHeaders = args.attach
        ? ServerAuth.headers({ password: args.password, username: args.username })
        : undefined
      const attachSDK = (dir?: string) => {
        return createStodexClient({
          baseUrl: args.attach!,
          directory: dir,
          headers: attachHeaders,
        })
      }

      const files: PromptFile[] = []
      if (args.file) {
        const list = Array.isArray(args.file) ? args.file : [args.file]

        for (const filePath of list) {
          const resolvedPath = path.resolve(args.attach ? root : (directory ?? root), filePath)
          if (!(await Filesystem.exists(resolvedPath))) {
            UI.error(`File not found: ${filePath}`)
            process.exit(1)
          }

          const stat = Filesystem.stat(resolvedPath)
          const isDirectory = stat?.isDirectory() ?? false
          if (args.attach && isDirectory) {
            UI.error(`Cannot attach local directory without a shared filesystem: ${filePath}`)
            process.exit(1)
          }

          const content = await (async () => {
            if (!args.attach) return
            const handle = await open(resolvedPath, "r")
            try {
              const opened = await handle.stat()
              if (!opened.isFile() || Number(opened.size) > ATTACH_FILE_MAX_BYTES) {
                UI.error(`Cannot attach local file larger than 10 MiB or a special file: ${filePath}`)
                process.exit(1)
              }
              if (opened.size === 0) return Buffer.alloc(0)
              const buffer = Buffer.alloc(Number(opened.size))
              let offset = 0
              while (offset < buffer.length) {
                const read = await handle.read(buffer, offset, buffer.length - offset, offset)
                if (read.bytesRead === 0) break
                offset += read.bytesRead
              }
              return buffer.subarray(0, offset)
            } finally {
              await handle.close()
            }
          })()
          const detected = FSUtil.mimeType(resolvedPath)
          const text = content?.toString("utf8")
          const mime = !args.attach
            ? isDirectory
              ? "application/x-directory"
              : "text/plain"
            : content && text !== undefined && Buffer.from(text, "utf8").equals(content)
              ? "text/plain"
              : detected

          files.push({
            uri: content ? `data:${mime};base64,${content.toString("base64")}` : pathToFileURL(resolvedPath).href,
            name: path.basename(resolvedPath),
          })
        }
      }

      const piped = process.stdin.isTTY ? undefined : await Bun.stdin.text()
      const pipedMessage = args["input-format"] === "stream-json" ? parseStreamJsonInput(piped) : piped
      message = resolveRunInput(message, pipedMessage) ?? ""

      if (message.trim().length === 0 && !args.command) {
        UI.error("You must provide a message or a command")
        process.exit(1)
      }

      const resumeClaudeSessionID = parseClaudeSessionID(args.resume)
      const sessionIDArg =
        args.session ?? (resumeClaudeSessionID ? stodexSessionID(resumeClaudeSessionID) : args.resume)
      const continueArg = args.continue || args.resume !== undefined
      const forkArg = args.fork || args["fork-session"]
      if (forkArg && !continueArg && !sessionIDArg) {
        UI.error("--fork requires --continue or --session")
        process.exit(1)
      }

      const rules: PermissionV1.Ruleset = [
        {
          permission: "question",
          action: "deny",
          pattern: "*",
        },
        {
          permission: "plan_enter",
          action: "deny",
          pattern: "*",
        },
        {
          permission: "plan_exit",
          action: "deny",
          pattern: "*",
        },
        ...claudeDirectories(CLAUDE_PERMISSION_DIRS).map((directory) => ({
          permission: "external_directory" as const,
          action: "allow" as const,
          pattern: path.join(directory, "*"),
        })),
      ]

      function title() {
        if (sessionName !== undefined) return sessionName
        if (args.title === undefined) return
        if (args.title !== "") return args.title
        return message.slice(0, 50) + (message.length > 50 ? "..." : "")
      }

      async function session(sdk: StodexClient): Promise<SessionInfo | undefined> {
        const requestedSessionID =
          args.session ?? (resumeClaudeSessionID ? stodexSessionID(resumeClaudeSessionID) : args.resume)
        const shouldFork = args.fork || args["fork-session"]
        const shouldContinue = args.continue || args.resume !== undefined
        const customSessionID = requestedClaudeSessionID ? stodexSessionID(requestedClaudeSessionID) : undefined
        if (customSessionID) {
          const existing = await sdk.session.get({ sessionID: customSessionID }).catch(() => undefined)
          if (existing?.data) {
            UI.error(`Session ID ${requestedClaudeSessionID} is already in use.`)
            process.exit(1)
          }
        }
        if (requestedSessionID) {
          const current = await sdk.session
            .get({
              sessionID: requestedSessionID,
            })
            .catch(() => undefined)

          if (!current?.data) {
            UI.error("Session not found")
            process.exit(1)
          }

          if (shouldFork) {
            const forked = await sdk.session.fork({
              sessionID: requestedSessionID,
              id: customSessionID,
            })
            const id = forked.data?.id
            if (!id) {
              return
            }

            return {
              id,
              title: forked.data?.title ?? current.data.title,
              directory: forked.data?.directory ?? current.data.directory,
              metadata: forked.data?.metadata ?? current.data.metadata,
              permission: forked.data?.permission ?? current.data.permission,
            }
          }

          return {
            id: current.data.id,
            title: current.data.title,
            directory: current.data.directory,
            metadata: current.data.metadata,
            permission: current.data.permission,
          }
        }

        const base = shouldContinue ? (await sdk.session.list()).data?.find((item) => !item.parentID) : undefined

        if (base && shouldFork) {
          const forked = await sdk.session.fork({
            sessionID: base.id,
            id: customSessionID,
          })
          const id = forked.data?.id
          if (!id) {
            return
          }

          return {
            id,
            title: forked.data?.title ?? base.title,
            directory: forked.data?.directory ?? base.directory,
            metadata: forked.data?.metadata ?? base.metadata,
            permission: forked.data?.permission ?? base.permission,
          }
        }

        if (base) {
          return {
            id: base.id,
            title: base.title,
            directory: base.directory,
            metadata: base.metadata,
            permission: base.permission,
          }
        }

        const name = title()
        const result = await sdk.session.create({
          id: customSessionID,
          title: name,
          permission: [...rules],
        })
        const id = result.data?.id
        if (!id) {
          return
        }

        return {
          id,
          title: result.data?.title ?? name,
          directory: result.data?.directory,
          metadata: result.data?.metadata,
          permission: result.data?.permission ?? rules,
        }
      }

      async function share(sdk: StodexClient, sessionID: string) {
        const cfg = await sdk.config.get()
        if (!cfg.data) return
        if (cfg.data.share !== "auto" && !flags.autoShare && !args.share) return
        const res = await sdk.session.share({ sessionID }).catch((error) => {
          if (error instanceof Error && error.message.includes("disabled")) {
            UI.println(UI.Style.TEXT_DANGER_BOLD + "!  " + error.message)
          }
          return { error }
        })
        if (!res.error && "data" in res && res.data?.share?.url) {
          UI.println(UI.Style.TEXT_INFO_BOLD + "~  " + res.data.share.url)
        }
      }

      async function current(sdk: StodexClient): Promise<string> {
        if (!args.attach) {
          return directory ?? root
        }

        const next = await sdk.path
          .get()
          .then((x) => x.data?.directory)
          .catch(() => undefined)
        if (next) {
          return next
        }

        UI.error("Failed to resolve remote directory")
        process.exit(1)
      }

      async function localAgent() {
        if (!args.agent) return undefined
        const name = args.agent

        const entry = await Effect.runPromise(
          agentSvc.get(name).pipe(Effect.provideService(InstanceRef, localInstance)),
        )
        if (!entry) {
          UI.println(
            UI.Style.TEXT_WARNING_BOLD + "!",
            UI.Style.TEXT_NORMAL,
            `agent "${name}" not found. Falling back to default agent`,
          )
          return undefined
        }
        if (entry.mode === "subagent") {
          UI.println(
            UI.Style.TEXT_WARNING_BOLD + "!",
            UI.Style.TEXT_NORMAL,
            `agent "${name}" is a subagent, not a primary agent. Falling back to default agent`,
          )
          return undefined
        }
        return name
      }

      async function attachAgent(sdk: StodexClient) {
        if (!args.agent) return undefined
        const name = args.agent

        const modes = await sdk.app
          .agents(undefined, { throwOnError: true })
          .then((x) => x.data ?? [])
          .catch(() => undefined)

        if (!modes) {
          UI.println(
            UI.Style.TEXT_WARNING_BOLD + "!",
            UI.Style.TEXT_NORMAL,
            `failed to list agents from ${args.attach}. Falling back to default agent`,
          )
          return undefined
        }

        const agent = modes.find((a) => a.name === name)
        if (!agent) {
          UI.println(
            UI.Style.TEXT_WARNING_BOLD + "!",
            UI.Style.TEXT_NORMAL,
            `agent "${name}" not found. Falling back to default agent`,
          )
          return undefined
        }

        if (agent.mode === "subagent") {
          UI.println(
            UI.Style.TEXT_WARNING_BOLD + "!",
            UI.Style.TEXT_NORMAL,
            `agent "${name}" is a subagent, not a primary agent. Falling back to default agent`,
          )
          return undefined
        }

        return name
      }

      async function pickAgent(sdk: StodexClient) {
        if (!args.agent) return undefined
        if (args.attach) {
          return attachAgent(sdk)
        }

        return localAgent()
      }

      async function execute(sdk: StodexClient) {
        const sess = await session(sdk)
        if (!sess?.id) {
          UI.error("Session not found")
          process.exit(1)
        }
        const sessionID = sess.id
        const outputSessionID = requestedClaudeSessionID ?? resumeClaudeSessionID ?? sessionID
        const cwd = args.attach ? (directory ?? sess.directory ?? (await current(sdk))) : (directory ?? root)
        const client = args.attach ? attachSDK(cwd) : sdk
        const ownsSessionMcp = args["mcp-config"] !== undefined || args["strict-mcp-config"]
        let mcpServers: Array<{ name: string; status: string }> = []
        const usesToolFlags =
          args["allowed-tools"] !== undefined ||
          args["disallowed-tools"] !== undefined ||
          args.tools !== undefined ||
          args["permission-prompt-tool"] !== undefined
        const availableTools = usesToolFlags ? await client.tool.ids() : undefined
        if (availableTools?.error) throw new Error(formatRunError(availableTools.error))
        const toolIDs = availableTools?.data ?? []
        const rulesForMode = permissionRules(permissionMode)?.map((rule) =>
          sess.metadata?.staticWorkflow === undefined ? { ...rule, origin: "mode" as const } : rule,
        )
        const inheritedPermissions = (sess.permission ?? []).filter(
          (rule) =>
            sess.metadata?.staticWorkflow !== undefined || permissionMode === undefined || rule.origin !== "mode",
        )
        const cliRuleOverrides = [
          ...claudePermissionRules(args["allowed-tools"], "allow", toolIDs),
          ...claudePermissionRules(args["disallowed-tools"], "deny", toolIDs),
          ...claudeDirectories(CLAUDE_PERMISSION_DIRS).map((directory) => ({
            permission: "external_directory",
            action: "allow" as const,
            pattern: path.join(directory, "*"),
          })),
        ]
        const cliRules = mergeRunPermissionRules([
          ...inheritedPermissions,
          ...(rulesForMode ?? []),
          ...cliRuleOverrides,
        ])
        function mergeRunPermissionRules(input: PermissionV1.Ruleset) {
          const merged = [
            ...new Map(
              input.map((rule) => [JSON.stringify([rule.permission, rule.pattern, rule.action, rule.origin]), rule]),
            ).values(),
          ]
          // Static Workflow retains its programmatic ordering. Ordinary CLI additions
          // cannot erase an explicit denial or ask already saved with the session.
          if (sess?.metadata?.staticWorkflow !== undefined) return merged
          return merged.toSorted(
            (left, right) =>
              (left.origin === "mode" ? 0 : { allow: 0, ask: 1, deny: 2 }[left.action]) -
              (right.origin === "mode" ? 0 : { allow: 0, ask: 1, deny: 2 }[right.action]),
          )
        }
        const persistentPermissionSources = ["userSettings", "projectSettings", "localSettings"] as const
        const permissionSourceOrder: PermissionDestination[] = [
          "userSettings",
          "projectSettings",
          "localSettings",
          "cliArg",
          "session",
        ]
        const permissionSources = new Map<PermissionDestination, PermissionSettings>()
        const livePermissionMode = { value: undefined as PermissionMode | "auto" | undefined }
        function flattenedPermissionRules() {
          return mergeRunPermissionRules([
            ...(permissionRules(livePermissionMode.value) ?? []).map((rule) =>
              sess?.metadata?.staticWorkflow === undefined ? { ...rule, origin: "mode" as const } : rule,
            ),
            ...inheritedPermissions.filter(
              (rule) =>
                rule.origin === "mode" &&
                (sess?.metadata?.staticWorkflow !== undefined || livePermissionMode.value === undefined),
            ),
            ...permissionSourceOrder.flatMap((source) =>
              permissionSettingsRules({ permission: permissionSources.get(source)?.permission ?? {} }, toolIDs),
            ),
          ])
        }
        if (args["permission-prompt-tool"]) {
          const persistent = await Promise.all(
            persistentPermissionSources.map(async (source) => {
              const response = await client.config.permissionSource.get({ source })
              if (response.error) throw new Error(formatRunError(response.error))
              return [source, response.data] as const
            }),
          )
          persistent.forEach(([source, settings]) => permissionSources.set(source, settings))
        }
        const cliPermissionMode =
          permissionMode === "acceptEdits" ||
          permissionMode === "bypassPermissions" ||
          permissionMode === "default" ||
          permissionMode === "dontAsk" ||
          permissionMode === "plan"
            ? permissionMode
            : undefined
        permissionSources.set(
          "cliArg",
          permissionRulesSettings(
            [
              ...(permissionMode === "auto" && sess.metadata?.staticWorkflow !== undefined ? (rulesForMode ?? []) : []),
              ...cliRuleOverrides,
            ],
            cliPermissionMode,
          ),
        )
        permissionSources.set(
          "session",
          permissionRulesSettings(inheritedPermissions.filter((rule) => rule.origin !== "mode")),
        )
        livePermissionMode.value =
          permissionMode === "auto" && sess.metadata?.staticWorkflow === undefined
            ? "auto"
            : permissionSourceOrder
                .map((source) => permissionSources.get(source)?.permissionMode)
                .findLast((value) => value !== undefined)
        const activeRules = args["permission-prompt-tool"] ? flattenedPermissionRules() : cliRules
        if (activeRules.length > 0 || permissionMode || sessionName !== undefined) {
          await client.session.update({
            sessionID,
            ...(sessionName === undefined ? {} : { title: sessionName }),
            metadata: {
              ...(sess?.metadata ?? {}),
              ...(permissionMode === undefined ? {} : { permissionMode }),
            },
            ...(activeRules.length > 0 || permissionMode !== undefined
              ? { permission: activeRules.map((rule) => ({ ...rule })) }
              : {}),
          })
        }
        const selectedTools = parseClaudeToolList(args.tools ?? [])
        const selectedPromptTools =
          args.tools === undefined || args.tools.join(" ").trim().toLowerCase() === "default"
            ? []
            : [
                ["*", false] as const,
                ...selectedTools.map(
                  (selected) =>
                    [resolveClaudeToolName(parseClaudePermissionRule(selected).toolName, toolIDs), true] as const,
                ),
              ]
        const promptTools =
          selectedPromptTools.length === 0 && args["permission-prompt-tool"] === undefined
            ? undefined
            : Object.fromEntries([
                ...selectedPromptTools,
                ...(args["permission-prompt-tool"]
                  ? ([[permissionPromptToolID(args["permission-prompt-tool"]), false]] as const)
                  : []),
              ])
        const fallback = pick(args["fallback-model"])
        const execution = {
          ...(args["max-turns"] === undefined ? {} : { maxTurns: args["max-turns"] }),
          ...(args["max-budget-usd"] === undefined ? {} : { maxBudgetUsd: args["max-budget-usd"] }),
          ...(args["task-budget"] === undefined ? {} : { taskBudget: args["task-budget"] }),
          ...(fallback === undefined
            ? {}
            : { fallbackModel: { providerID: fallback.providerID, id: fallback.modelID } }),
          ...(thinkingConfig === undefined ? {} : { thinking: thinkingConfig }),
          ...(isClaudeEffort(args.effort) ? { effort: args.effort } : {}),
        }

        function emit(type: string, data: Record<string, unknown>) {
          if (legacyJsonEvents) {
            process.stdout.write(
              JSON.stringify({
                type,
                timestamp: Date.now(),
                sessionID,
                ...data,
              }) + EOL,
            )
            return true
          }
          return false
        }

        const eventController = new AbortController()
        const permissionEventController = new AbortController()
        let signalPermissionReady: (() => void) | undefined
        const permissionReady = new Promise<void>((resolve) => {
          signalPermissionReady = resolve
        })
        const answeredPermissions = new Set<string>()
        const v2StepStart = new Set<string>()
        const v2StepEnd = new Set<string>()
        const v2StepFailed = new Set<string>()
        let v2StepWaiter: (() => void) | undefined

        function signalV2Step() {
          v2StepWaiter?.()
          v2StepWaiter = undefined
        }

        async function waitForV2Step(messageID: string) {
          while (!v2StepEnd.has(messageID) && !v2StepFailed.has(messageID)) {
            await new Promise<void>((resolve) => {
              if (v2StepEnd.has(messageID) || v2StepFailed.has(messageID)) return resolve()
              v2StepWaiter = resolve
            })
          }
        }

        async function applyUpdatedPermissions(client: StodexClient, updates: PermissionUpdate[]) {
          for (const update of updates) {
            const next = applyClaudePermissionUpdateToSettings(
              permissionSources.get(update.destination) ?? { permission: {} },
              update,
              toolIDs,
            )
            permissionSources.set(update.destination, next)
            if (update.type === "setMode") livePermissionMode.value = update.mode
            if (
              update.destination !== "userSettings" &&
              update.destination !== "projectSettings" &&
              update.destination !== "localSettings"
            ) {
              continue
            }
            const persisted = await client.config.permissionSource.update({
              source: update.destination,
              permission: next.permission as PermissionConfig,
              ...(next.permissionMode ? { permissionMode: next.permissionMode } : {}),
            })
            if (persisted.error) throw new Error(formatRunError(persisted.error))
          }
          const permission = flattenedPermissionRules()
          const response = await client.session.update({
            sessionID,
            permission: permission.map((rule) => ({ ...rule })),
            metadata: {
              ...(sess?.metadata ?? {}),
              ...(livePermissionMode.value ? { permissionMode: livePermissionMode.value } : {}),
            },
          })
          if (response.error) throw new Error(formatRunError(response.error))
        }

        async function answerV2Permission(
          client: StodexClient,
          request: {
            id: string
            action: string
            resources: string[]
            metadata?: Record<string, unknown>
            source?: { type: "tool"; messageID: string; callID: string }
          },
        ) {
          if (answeredPermissions.has(request.id)) return
          answeredPermissions.add(request.id)
          if (!auto && args["permission-prompt-tool"]) {
            const toolInput = isRecord(request.metadata?.toolInput) ? request.metadata.toolInput : {}
            const response = await client.mcp.session.tool.call(
              {
                sessionID,
                name: args["permission-prompt-tool"],
                input: {
                  tool_name:
                    typeof request.metadata?.toolName === "string" ? request.metadata.toolName : request.action,
                  input: toolInput,
                  ...(request.source?.callID ? { tool_use_id: request.source.callID } : {}),
                },
              },
              { signal: permissionEventController.signal },
            )
            if (response.error) {
              if ("available" in response.error && Array.isArray(response.error.available)) {
                throw new Error(
                  `Error: MCP tool ${args["permission-prompt-tool"]} (passed via --permission-prompt-tool) not found. Available MCP tools: ${response.error.available.join(", ") || "none"}`,
                )
              }
              throw new Error(formatRunError(response.error))
            }
            if (!isRecord(response.data) || !Array.isArray(response.data.content)) {
              throw new Error(
                'Permission prompt tool returned an invalid result. Expected a single text block param with type="text" and a string text value.',
              )
            }
            const block = response.data.content[0]
            if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") {
              throw new Error(
                'Permission prompt tool returned an invalid result. Expected a single text block param with type="text" and a string text value.',
              )
            }
            const decision = parseClaudePermissionPromptResult(block.text)
            if (decision.behavior === "allow") {
              if (decision.updatedPermissions?.length) {
                await applyUpdatedPermissions(client, decision.updatedPermissions)
              }
              const updatedInput = Object.keys(decision.updatedInput).length > 0 ? decision.updatedInput : toolInput
              const reply = await client.v2.session.permission.reply({
                sessionID,
                requestID: request.id,
                reply: "once",
                updatedInput,
              })
              if (reply.error) throw new Error(formatRunError(reply.error))
              return
            }
            const reply = await client.v2.session.permission.reply({
              sessionID,
              requestID: request.id,
              reply: "reject",
              message: decision.message,
            })
            if (reply.error) throw new Error(formatRunError(reply.error))
            if (decision.interrupt) await client.session.abort({ sessionID })
            return
          }
          if (!auto) {
            UI.println(
              UI.Style.TEXT_WARNING_BOLD + "!",
              UI.Style.TEXT_NORMAL +
                `permission requested: ${request.action} (${request.resources.join(", ")}); auto-rejecting`,
            )
          }
          const response = await client.v2.session.permission.reply({
            sessionID,
            requestID: request.id,
            reply: auto ? "once" : "reject",
          })
          if (response.error) throw new Error(formatRunError(response.error))
        }

        async function loopV2Permissions(
          client: StodexClient,
          events: Awaited<ReturnType<typeof client.v2.event.subscribe>>,
        ) {
          try {
            for await (const event of events.stream) {
              if (event.type === "server.connected") {
                signalPermissionReady?.()
                signalPermissionReady = undefined
                continue
              }
              if (event.type !== "permission.v2.asked" || event.data.sessionID !== sessionID) continue
              await answerV2Permission(client, event.data)
            }
          } catch (error) {
            if (!permissionEventController.signal.aborted) throw error
          }
        }

        const runUsage = createRunUsage(sessionID)
        const runStartedAt = Date.now()
        const completedText = new Map<string, { messageID: string; text: string }>()
        // Consume one subscribed event stream for the active session and mirror it
        // to stdout/UI. `client` is passed explicitly because attach mode may
        // rebind the SDK to the session's directory after the subscription is
        // created, and replies issued from inside the loop must use that client.
        async function loop(client: StodexClient, events: Awaited<ReturnType<typeof sdk.event.subscribe>>) {
          const toggles = new Map<string, boolean>()
          const partialText = new Map<string, string>()
          const partialStarted = new Set<string>()
          const v2Text = new Set<string>()
          const v2Reasoning = new Set<string>()
          const v2Tools = new Map<string, { messageID: string; tool: string; input: Record<string, unknown> }>()
          let error: string | undefined
          const textParts: string[] = []
          let toolCalls = 0
          let assistantModel = model?.modelID ?? "unknown"

          if (outputFormat === "stream-json") {
            writeClaudeStreamMessage({
              type: "system",
              subtype: "init",
              cwd,
              tools: [],
              mcp_servers: mcpServers,
              model: assistantModel,
              permissionMode: permissionMode ?? "default",
              slash_commands: [],
              output_style: "default",
              skills: [],
              plugins: [],
              apiKeySource: "unknown",
              claude_code_version: "stodex",
              uuid: crypto.randomUUID(),
              session_id: outputSessionID,
            })
            if (args["replay-user-messages"]) replayStreamJsonUserMessages(piped)
          }

          try {
            for await (const event of events.stream) {
              runUsage.observe(event)
              if (
                event.type === "session.next.hook.started" ||
                event.type === "session.next.hook.progress" ||
                event.type === "session.next.hook.response"
              ) {
                if (event.properties.sessionID !== sessionID) continue
                if (
                  outputFormat !== "stream-json" ||
                  (!args["include-hook-events"] &&
                    event.properties.hookEvent !== "SessionStart" &&
                    event.properties.hookEvent !== "Setup")
                )
                  continue
                if (event.type === "session.next.hook.started") {
                  writeClaudeStreamMessage({
                    type: "system",
                    subtype: "hook_started",
                    hook_id: event.properties.hookID,
                    hook_name: event.properties.hookName,
                    hook_event: event.properties.hookEvent,
                    uuid: crypto.randomUUID(),
                    session_id: outputSessionID,
                  })
                  continue
                }
                if (event.type === "session.next.hook.progress") {
                  writeClaudeStreamMessage({
                    type: "system",
                    subtype: "hook_progress",
                    hook_id: event.properties.hookID,
                    hook_name: event.properties.hookName,
                    hook_event: event.properties.hookEvent,
                    stdout: event.properties.stdout,
                    stderr: event.properties.stderr,
                    output: event.properties.output,
                    uuid: crypto.randomUUID(),
                    session_id: outputSessionID,
                  })
                  continue
                }
                writeClaudeStreamMessage({
                  type: "system",
                  subtype: "hook_response",
                  hook_id: event.properties.hookID,
                  hook_name: event.properties.hookName,
                  hook_event: event.properties.hookEvent,
                  output: event.properties.output,
                  stdout: event.properties.stdout,
                  stderr: event.properties.stderr,
                  exit_code: event.properties.exitCode,
                  outcome: event.properties.outcome,
                  uuid: crypto.randomUUID(),
                  session_id: outputSessionID,
                })
                continue
              }

              if (event.type === "session.next.step.started" && event.properties.sessionID === sessionID) {
                assistantModel = event.properties.model.id
                v2StepStart.add(event.properties.assistantMessageID)
                emit("step_start", {
                  part: {
                    type: "step-start",
                    sessionID,
                    messageID: event.properties.assistantMessageID,
                    snapshot: event.properties.snapshot,
                  },
                })
                continue
              }

              if (event.type === "session.next.text.started" && event.properties.sessionID === sessionID) {
                if (outputFormat === "stream-json" && args["include-partial-messages"]) {
                  partialStarted.add(event.properties.textID)
                  writeClaudeStreamMessage({
                    type: "stream_event",
                    event: {
                      type: "message_start",
                      message: {
                        id: event.properties.assistantMessageID,
                        type: "message",
                        role: "assistant",
                        model: assistantModel,
                        content: [],
                        stop_reason: null,
                        stop_sequence: null,
                        usage: claudeUsage(),
                      },
                    },
                    parent_tool_use_id: null,
                    uuid: crypto.randomUUID(),
                    session_id: outputSessionID,
                  })
                  writeClaudeStreamMessage({
                    type: "stream_event",
                    event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
                    parent_tool_use_id: null,
                    uuid: crypto.randomUUID(),
                    session_id: outputSessionID,
                  })
                }
                continue
              }

              if (
                event.type === "session.next.text.delta" &&
                event.properties.sessionID === sessionID &&
                outputFormat === "stream-json" &&
                args["include-partial-messages"]
              ) {
                writeClaudeStreamMessage({
                  type: "stream_event",
                  event: {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: event.properties.delta },
                  },
                  parent_tool_use_id: null,
                  uuid: crypto.randomUUID(),
                  session_id: outputSessionID,
                })
                continue
              }

              if (event.type === "session.next.text.ended" && event.properties.sessionID === sessionID) {
                v2Text.add(event.properties.textID)
                completedText.set(event.properties.textID, {
                  messageID: event.properties.assistantMessageID,
                  text: event.properties.text,
                })
                const text = event.properties.text.trim()
                if (text) textParts.push(text)
                if (
                  emit("text", {
                    part: {
                      type: "text",
                      id: event.properties.textID,
                      sessionID,
                      messageID: event.properties.assistantMessageID,
                      text: event.properties.text,
                      time: { end: Date.now() },
                    },
                  })
                )
                  continue
                if (outputFormat === "stream-json") {
                  writeClaudeStreamMessage(
                    claudeAssistantMessage({
                      sessionID: outputSessionID,
                      messageID: event.properties.assistantMessageID,
                      model: assistantModel,
                      content: [{ type: "text", text: event.properties.text }],
                    }),
                  )
                  if (args["include-partial-messages"]) {
                    writeClaudeStreamMessage({
                      type: "stream_event",
                      event: { type: "content_block_stop", index: 0 },
                      parent_tool_use_id: null,
                      uuid: crypto.randomUUID(),
                      session_id: outputSessionID,
                    })
                    writeClaudeStreamMessage({
                      type: "stream_event",
                      event: {
                        type: "message_delta",
                        delta: { stop_reason: "end_turn", stop_sequence: null },
                        usage: claudeUsage(),
                      },
                      parent_tool_use_id: null,
                      uuid: crypto.randomUUID(),
                      session_id: outputSessionID,
                    })
                    writeClaudeStreamMessage({
                      type: "stream_event",
                      event: { type: "message_stop" },
                      parent_tool_use_id: null,
                      uuid: crypto.randomUUID(),
                      session_id: outputSessionID,
                    })
                  }
                  continue
                }
                if (claudeJson || !text) continue
                if (!process.stdout.isTTY) process.stdout.write(text + EOL)
                else {
                  UI.empty()
                  UI.println(text)
                  UI.empty()
                }
                continue
              }

              if (event.type === "session.next.reasoning.ended" && event.properties.sessionID === sessionID) {
                v2Reasoning.add(event.properties.reasoningID)
                if (!thinking) continue
                if (
                  emit("reasoning", {
                    part: {
                      type: "reasoning",
                      id: event.properties.reasoningID,
                      sessionID,
                      messageID: event.properties.assistantMessageID,
                      text: event.properties.text,
                      time: { end: Date.now() },
                    },
                  })
                )
                  continue
                if (outputFormat === "stream-json") {
                  writeClaudeStreamMessage(
                    claudeAssistantMessage({
                      sessionID: outputSessionID,
                      messageID: event.properties.assistantMessageID,
                      model: assistantModel,
                      content: [{ type: "thinking", thinking: event.properties.text, signature: "" }],
                    }),
                  )
                  continue
                }
                const text = event.properties.text.trim()
                if (!claudeJson && text) process.stdout.write(`Thinking: ${text}` + EOL)
                continue
              }

              if (event.type === "session.next.tool.called" && event.properties.sessionID === sessionID) {
                v2Tools.set(event.properties.callID, {
                  messageID: event.properties.assistantMessageID,
                  tool: event.properties.tool,
                  input: event.properties.input,
                })
                continue
              }

              if (
                (event.type === "session.next.tool.success" || event.type === "session.next.tool.failed") &&
                event.properties.sessionID === sessionID
              ) {
                const called = v2Tools.get(event.properties.callID)
                if (!called) continue
                toolCalls++
                const failed = event.type === "session.next.tool.failed"
                const output = failed
                  ? event.properties.error.message
                  : (event.properties.result ?? event.properties.content)
                if (
                  emit("tool_use", {
                    part: {
                      type: "tool",
                      sessionID,
                      messageID: called.messageID,
                      callID: event.properties.callID,
                      tool: called.tool,
                      state: failed
                        ? { status: "error", input: called.input, error: String(output) }
                        : { status: "completed", input: called.input, output: String(output) },
                    },
                  })
                )
                  continue
                if (outputFormat === "stream-json") {
                  writeClaudeStreamMessage(
                    claudeAssistantMessage({
                      sessionID: outputSessionID,
                      messageID: called.messageID,
                      model: assistantModel,
                      content: [
                        { type: "tool_use", id: event.properties.callID, name: called.tool, input: called.input },
                      ],
                    }),
                  )
                  writeClaudeStreamMessage({
                    type: "user",
                    message: {
                      role: "user",
                      content: [
                        {
                          type: "tool_result",
                          tool_use_id: event.properties.callID,
                          content: output,
                          is_error: failed,
                        },
                      ],
                    },
                    parent_tool_use_id: null,
                    uuid: crypto.randomUUID(),
                    session_id: outputSessionID,
                  })
                  continue
                }
                if (claudeJson) continue
                if (failed) {
                  await toolError(called)
                  UI.error(String(output))
                } else await tool(called)
                continue
              }

              if (event.type === "session.next.step.ended" && event.properties.sessionID === sessionID) {
                v2StepEnd.add(event.properties.assistantMessageID)
                signalV2Step()
                emit("step_finish", {
                  part: {
                    type: "step-finish",
                    sessionID,
                    messageID: event.properties.assistantMessageID,
                    reason: event.properties.finish,
                    cost: event.properties.cost,
                    tokens: event.properties.tokens,
                  },
                })
                continue
              }

              if (event.type === "session.next.step.failed" && event.properties.sessionID === sessionID) {
                v2StepFailed.add(event.properties.assistantMessageID)
                signalV2Step()
                error = event.properties.error.message
                if (!emit("error", { error: event.properties.error }) && !claudeJson) UI.error(error)
                continue
              }

              if (
                event.type === "message.updated" &&
                event.properties.sessionID === sessionID &&
                event.properties.info.role === "assistant" &&
                !v2StepStart.has(event.properties.info.id) &&
                (assistantModel = event.properties.info.modelID) &&
                outputFormat === "text" &&
                toggles.get("start") !== true
              ) {
                UI.empty()
                UI.println(`> ${event.properties.info.agent} · ${event.properties.info.modelID}`)
                UI.empty()
                toggles.set("start", true)
              }

              if (event.type === "message.part.updated") {
                const part = event.properties.part
                if (part.sessionID !== sessionID) continue

                if (part.type === "tool" && (part.state.status === "completed" || part.state.status === "error")) {
                  if (v2Tools.has(part.callID)) continue
                  toolCalls++
                  if (emit("tool_use", { part })) continue
                  if (outputFormat === "stream-json") {
                    writeClaudeStreamMessage(
                      claudeAssistantMessage({
                        sessionID: outputSessionID,
                        messageID: part.messageID,
                        model: assistantModel,
                        content: [
                          {
                            type: "tool_use",
                            id: part.callID,
                            name: part.tool,
                            input: part.state.input,
                          },
                        ],
                      }),
                    )
                    writeClaudeStreamMessage({
                      type: "user",
                      message: {
                        role: "user",
                        content: [
                          {
                            type: "tool_result",
                            tool_use_id: part.callID,
                            content: part.state.status === "completed" ? part.state.output : part.state.error,
                            is_error: part.state.status === "error",
                          },
                        ],
                      },
                      parent_tool_use_id: null,
                      uuid: crypto.randomUUID(),
                      session_id: outputSessionID,
                    })
                    continue
                  }
                  if (claudeJson) continue
                  if (part.state.status === "completed") {
                    await tool(part)
                    continue
                  }
                  await toolError(part)
                  UI.error(part.state.error)
                }

                if (
                  part.type === "tool" &&
                  part.tool === "task" &&
                  part.state.status === "running" &&
                  outputFormat === "text"
                ) {
                  if (toggles.get(part.id) === true) continue
                  await tool(part)
                  toggles.set(part.id, true)
                }

                if (part.type === "step-start") {
                  if (v2StepStart.has(part.messageID)) continue
                  if (emit("step_start", { part })) continue
                }

                if (part.type === "step-finish") {
                  if (v2StepEnd.has(part.messageID)) continue
                  // Claude's print mode treats an unknown provider stream finish
                  // as the terminal boundary for this invocation. The session
                  // runner may still schedule a continuation internally, but
                  // CLI output must preserve only the partial response that was
                  // already emitted and must not leak that continuation.
                  const unknownFinish = part.reason === "unknown"
                  if (emit("step_finish", { part })) {
                    if (unknownFinish) break
                    continue
                  }
                  if (unknownFinish) break
                }

                if (
                  part.type === "text" &&
                  !v2Text.has(part.id) &&
                  (part.time?.end || (outputFormat === "stream-json" && args["include-partial-messages"]))
                ) {
                  if (part.time?.end) {
                    textParts.push(part.text.trim())
                    completedText.set(part.id, { messageID: part.messageID, text: part.text })
                  }
                  if (outputFormat === "stream-json") {
                    if (args["include-partial-messages"]) {
                      const previous = partialText.get(part.id) ?? ""
                      if (!partialStarted.has(part.id)) {
                        partialStarted.add(part.id)
                        writeClaudeStreamMessage({
                          type: "stream_event",
                          event: {
                            type: "message_start",
                            message: {
                              id: part.messageID,
                              type: "message",
                              role: "assistant",
                              model: assistantModel,
                              content: [],
                              stop_reason: null,
                              stop_sequence: null,
                              usage: claudeUsage(),
                            },
                          },
                          parent_tool_use_id: null,
                          uuid: crypto.randomUUID(),
                          session_id: outputSessionID,
                        })
                        writeClaudeStreamMessage({
                          type: "stream_event",
                          event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
                          parent_tool_use_id: null,
                          uuid: crypto.randomUUID(),
                          session_id: outputSessionID,
                        })
                      }
                      const delta = part.text.startsWith(previous) ? part.text.slice(previous.length) : part.text
                      if (delta) {
                        writeClaudeStreamMessage({
                          type: "stream_event",
                          event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: delta } },
                          parent_tool_use_id: null,
                          uuid: crypto.randomUUID(),
                          session_id: outputSessionID,
                        })
                      }
                      partialText.set(part.id, part.text)
                      if (part.time?.end) {
                        // Claude emits the completed assistant block at the
                        // content-block boundary even when partial stream events
                        // are enabled. Keep that SDK message alongside the raw
                        // stream events so consumers can reconstruct either
                        // representation.
                        writeClaudeStreamMessage(
                          claudeAssistantMessage({
                            sessionID: outputSessionID,
                            messageID: part.messageID,
                            model: assistantModel,
                            content: [{ type: "text", text: part.text }],
                          }),
                        )
                        writeClaudeStreamMessage({
                          type: "stream_event",
                          event: { type: "content_block_stop", index: 0 },
                          parent_tool_use_id: null,
                          uuid: crypto.randomUUID(),
                          session_id: outputSessionID,
                        })
                        writeClaudeStreamMessage({
                          type: "stream_event",
                          event: {
                            type: "message_delta",
                            delta: { stop_reason: "end_turn", stop_sequence: null },
                            usage: claudeUsage(),
                          },
                          parent_tool_use_id: null,
                          uuid: crypto.randomUUID(),
                          session_id: outputSessionID,
                        })
                        writeClaudeStreamMessage({
                          type: "stream_event",
                          event: { type: "message_stop" },
                          parent_tool_use_id: null,
                          uuid: crypto.randomUUID(),
                          session_id: outputSessionID,
                        })
                      }
                    } else if (part.time?.end) {
                      writeClaudeStreamMessage(
                        claudeAssistantMessage({
                          sessionID: outputSessionID,
                          messageID: part.messageID,
                          model: assistantModel,
                          content: [{ type: "text", text: part.text }],
                        }),
                      )
                    }
                    continue
                  }
                  if (emit(part.time?.end ? "text" : "text_delta", { part })) continue
                  const text = part.text.trim()
                  if (!text) continue
                  if (claudeJson) continue
                  if (!process.stdout.isTTY) {
                    process.stdout.write(text + EOL)
                    continue
                  }
                  UI.empty()
                  UI.println(text)
                  UI.empty()
                }

                if (part.type === "reasoning" && !v2Reasoning.has(part.id) && part.time?.end && thinking) {
                  if (emit("reasoning", { part })) continue
                  if (outputFormat === "stream-json") {
                    writeClaudeStreamMessage(
                      claudeAssistantMessage({
                        sessionID: outputSessionID,
                        messageID: part.messageID,
                        model: assistantModel,
                        content: [{ type: "thinking", thinking: part.text, signature: "" }],
                      }),
                    )
                    continue
                  }
                  const text = part.text.trim()
                  if (!text) continue
                  if (claudeJson) continue
                  const line = `Thinking: ${text}`
                  if (process.stdout.isTTY) {
                    UI.empty()
                    UI.println(`${UI.Style.TEXT_DIM}\u001b[3m${line}\u001b[0m${UI.Style.TEXT_NORMAL}`)
                    UI.empty()
                    continue
                  }
                  process.stdout.write(line + EOL)
                }
              }

              if (event.type === "session.error") {
                const props = event.properties
                if (props.sessionID !== sessionID || !props.error) continue
                let err = String(props.error.name)
                if ("data" in props.error && props.error.data && "message" in props.error.data) {
                  err = String(props.error.data.message)
                }
                if (error === err) continue
                error = error ? error + EOL + err : err
                if (claudeJson) continue
                if (emit("error", { error: props.error })) continue
                UI.error(err)
              }

              if (
                args.command &&
                event.type === "session.status" &&
                event.properties.sessionID === sessionID &&
                event.properties.status.type === "idle"
              ) {
                break
              }

              if (event.type === "permission.asked") {
                const permission = event.properties
                if (permission.sessionID !== sessionID) continue

                if (auto) {
                  await client.permission.reply({
                    requestID: permission.id,
                    reply: "once",
                  })
                } else {
                  UI.println(
                    UI.Style.TEXT_WARNING_BOLD + "!",
                    UI.Style.TEXT_NORMAL +
                      `permission requested: ${permission.permission} (${permission.patterns.join(", ")}); auto-rejecting`,
                  )
                  await client.permission.reply({
                    requestID: permission.id,
                    reply: "reject",
                  })
                }
              }
            }
          } catch (error) {
            if (!eventController.signal.aborted) throw error
          }
          return {
            error,
            text: textParts.filter(Boolean).join("\n"),
            turns: runUsage.turns(),
            toolCalls,
            model: assistantModel,
            durationMs: Date.now() - runStartedAt,
          }
        }
        // Validate agent if specified
        const agent = await pickAgent(client)
        const model = pick(args.model)
        if (agent) {
          const switched = await client.v2.session.switchAgent({ sessionID, agent })
          if (switched.error) {
            const error = formatRunError(switched.error)
            if (claudeJson || outputFormat === "stream-json") {
              writeClaudeResult({
                sessionID: outputSessionID,
                text: "",
                turns: 0,
                durationMs: Date.now() - runStartedAt,
                model: model?.modelID,
                error,
              })
            }
            if (!emit("error", { error: switched.error })) UI.error(error)
            process.exitCode = 1
            return
          }
        }
        if (model) {
          const switched = await client.v2.session.switchModel({
            sessionID,
            model: { providerID: model.providerID, id: model.modelID, variant: args.variant },
          })
          if (switched.error) {
            const error = formatRunError(switched.error)
            if (claudeJson || outputFormat === "stream-json") {
              writeClaudeResult({
                sessionID: outputSessionID,
                text: "",
                turns: 0,
                durationMs: Date.now() - runStartedAt,
                model: model.modelID,
                error,
              })
            }
            if (!emit("error", { error: switched.error })) UI.error(error)
            process.exitCode = 1
            return
          }
        }

        async function releaseSessionMcp() {
          if (!ownsSessionMcp) return
          await client.mcp.session.release({ sessionID }).catch(() => undefined)
        }

        const readers: Promise<unknown>[] = []
        let executing = false
        try {
          const mcpStatus = ownsSessionMcp
            ? await client.mcp.session.configure({
                sessionID,
                servers: mcpConfig.servers,
                strict: args["strict-mcp-config"],
              })
            : await client.mcp.status()
          if (mcpStatus.error) throw new Error(formatRunError(mcpStatus.error))
          mcpServers = Object.entries(mcpStatus.data ?? {}).map(([name, status]) => ({ name, status: status.status }))

          await share(client, sessionID)

          const events = await client.event.subscribe(undefined, { signal: eventController.signal })
          const completed = loop(client, events).catch((e) => {
            console.error(e)
            process.exitCode = 1
            return {
              error: formatRunError(e),
              text: "",
              turns: runUsage.turns(),
              toolCalls: 0,
              model: model?.modelID,
              durationMs: Date.now() - runStartedAt,
            }
          })
          readers.push(completed)
          const permissionEvents = await client.v2.event.subscribe({ signal: permissionEventController.signal })
          const permissionsCompleted = loopV2Permissions(client, permissionEvents).then(
            () => undefined,
            (error: unknown) => (error instanceof Error ? error : new Error(formatRunError(error))),
          )
          readers.push(permissionsCompleted)
          function withPermissionEvents<T>(operation: Promise<T>) {
            return Promise.race([
              operation,
              permissionsCompleted.then((error) => {
                throw error ?? new Error("Permission event stream ended before execution completed")
              }),
            ])
          }
          await withPermissionEvents(permissionReady)
          {
            const pending = await client.v2.session.permission.list({ sessionID })
            if (pending.error) throw new Error(formatRunError(pending.error))
            await withPermissionEvents(
              Promise.all((pending.data?.data ?? []).map((request) => answerV2Permission(client, request))),
            )
          }
          async function finish(resumeV2 = false, command?: Awaited<ReturnType<typeof client.session.command>>["data"]) {
            if (resumeV2) executing = true
            const executed = resumeV2 ? await withPermissionEvents(client.v2.session.resume({ sessionID })) : undefined
            const context = await client.v2.session.context({ sessionID })
            const terminal = command
              ? command.info.role === "assistant" ? {
                id: command.info.id, model: command.info.modelID,
                text: command.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"),
              } : undefined
              : finalAssistant(context?.data?.data)
            const limit = executionLimit(context?.data?.data)
            if (terminal && !executed?.error && context?.data?.data.some((message) => message.type === "assistant" && message.id === terminal.id)) {
              await Promise.race([waitForV2Step(terminal.id), completed.then(() => undefined)])
            }
            permissionEventController.abort()
            const permissionError = await permissionsCompleted
            if (permissionError) throw permissionError
            eventController.abort()
            const summary = await completed
            if (executed?.error && !summary.error) {
              summary.error = formatRunError(executed.error)
              emit("error", { error: executed.error })
            }
            const missedTerminal = terminal?.text &&
              Array.from(completedText.values())
                .filter((part) => part.messageID === terminal.id)
                .map((part) => part.text)
                .join("\n")
                .trim() !== terminal.text.trim()
            if (missedTerminal && outputFormat === "text" && !legacyJsonEvents && !claudeJson) {
              if (!process.stdout.isTTY) process.stdout.write(terminal.text + EOL)
              else {
                UI.empty()
                UI.println(terminal.text)
                UI.empty()
              }
            }
            if (missedTerminal && outputFormat === "stream-json") {
              writeClaudeStreamMessage(
                claudeAssistantMessage({
                  sessionID: outputSessionID,
                  messageID: terminal.id,
                  model: terminal.model ?? summary.model ?? "unknown",
                  content: [{ type: "text", text: terminal.text }],
                }),
              )
            }
            if (terminal?.text) summary.text = terminal.text
            if (terminal?.model) summary.model = terminal.model
            if (limit && !summary.error) summary.error = limit.message
            if (limit && outputFormat === "text" && !legacyJsonEvents && !claudeJson) {
              process.stdout.write(limit.text + EOL)
            }
            if (summary.error) process.exitCode = 1
            await client.v2.session.wait({ sessionID })
            if (claudeJson || outputFormat === "stream-json") {
              writeClaudeResult({
                sessionID: outputSessionID,
                text: summary.text,
                turns: summary.turns,
                durationMs: summary.durationMs,
                model: summary.model,
                error: summary.error,
                subtype: limit?.subtype,
                accounting: runUsage.summary(summary.error !== undefined && !limit),
              })
            }
            return summary
          }

          if (args.command) {
            executing = true
            const result = await withPermissionEvents(
              client.session.command({
                runtime: "v2",
                sessionID,
                agent,
                model: args.model,
                command: args.command,
                arguments: message,
                variant: args.variant,
              }),
            )
            if (result.error) {
              if (claudeJson || outputFormat === "stream-json") {
                writeClaudeResult({
                  sessionID: outputSessionID,
                  text: "",
                  turns: 0,
                  durationMs: Date.now() - runStartedAt,
                  model: model?.modelID,
                  error: formatRunError(result.error),
                })
              }
              if (!emit("error", { error: result.error })) UI.error(formatRunError(result.error))
              process.exitCode = 1
              return
            }
            await finish(false, result.data)
            return
          }

          const result = await withPermissionEvents(
            client.v2.session.prompt({
              sessionID,
              resume: false,
              prompt: {
                text: message,
                files,
                additionalDirectories: args.attach ? claudeDirectories(CLAUDE_ADD_DIRS) : undefined,
                additionalDirectoryInstructions:
                  args.attach && truthy("CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD") ? true : undefined,
                format: structuredSchema ? { type: "json_schema", schema: structuredSchema } : undefined,
                system: systemPrompt,
                tools: promptTools,
                execution: Object.keys(execution).length === 0 ? undefined : execution,
              },
            }),
          )
          if (result.error) {
            if (claudeJson || outputFormat === "stream-json") {
              writeClaudeResult({
                sessionID: outputSessionID,
                text: "",
                turns: 0,
                durationMs: Date.now() - runStartedAt,
                model: model?.modelID,
                error: formatRunError(result.error),
              })
            }
            if (!emit("error", { error: result.error })) UI.error(formatRunError(result.error))
            process.exitCode = 1
            return
          }
          await finish(true)
          return
        } catch (error) {
          permissionEventController.abort()
          eventController.abort()
          if (executing || answeredPermissions.size > 0) {
            await client.session.abort({ sessionID }).catch(() => undefined)
          }
          if (claudeJson || outputFormat === "stream-json") {
            writeClaudeResult({
              sessionID: outputSessionID,
              text: "",
              turns: runUsage.turns(),
              durationMs: Date.now() - runStartedAt,
              model: model?.modelID,
              error: formatRunError(error),
            })
          }
          if (!emit("error", { error: formatRunError(error) })) UI.error(formatRunError(error))
          process.exitCode = 1
        } finally {
          permissionEventController.abort()
          eventController.abort()
          await Promise.allSettled(readers)
          await releaseSessionMcp()
        }
      }

      if (args.attach) {
        const sdk = attachSDK(directory)
        return await execute(sdk)
      }

      const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const { Server } = await import("@/server/server")
        const request = new Request(input, init)
        const headers = new Headers(request.headers)
        const auth = ServerAuth.header()
        if (auth) headers.set("Authorization", auth)
        return Server.Default().app.fetch(new Request(request, { headers }))
      }) as typeof globalThis.fetch
      const sdk = createStodexClient({
        baseUrl: "http://stodex.internal",
        fetch: fetchFn,
        directory,
      })
      await execute(sdk)
    })
  }),
})
