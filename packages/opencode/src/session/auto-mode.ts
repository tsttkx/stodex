import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect, Schema } from "effect"
import { jsonSchema, streamText, tool } from "ai"
import type { LanguageModelV3 } from "@ai-sdk/provider"
import { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import BASE_PROMPT from "./prompt/auto-mode-classifier.txt"
import PERMISSIONS_PROMPT from "./prompt/auto-mode-permissions.txt"

const DENIAL_LIMITS = {
  maxConsecutive: 3,
  maxTotal: 20,
} as const

const SAFE_TOOLS = new Set([
  "read",
  "grep",
  "glob",
  "lsp",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
  "todowrite",
])

const STATIC_WORKFLOW_AGENTS = new Set(["coordinator", "intake", "architect", "scheduler", "worker", "reviewer"])

const Response = Schema.Struct({
  thinking: Schema.String,
  shouldBlock: Schema.Boolean,
  reason: Schema.String,
})

const CLASSIFIER_TOOL = "classify_result"
const XML_STAGE_1_SUFFIX = "\nErr on the side of blocking. <block> immediately."
const XML_STAGE_2_SUFFIX =
  "\nReview the classification process and follow it carefully, making sure you deny actions that should be blocked. As a reminder, explicit (not suggestive or implicit) user confirmation is required to override blocks. Use <thinking> before responding with <block>."

type DenialTrackingState = {
  consecutiveDenials: number
  totalDenials: number
}

export type Result = {
  shouldBlock: boolean
  reason: string
  unavailable?: boolean
}

export type Decision =
  | { action: "allow" }
  | { action: "deny"; reason: string }
  | { action: "ask"; reason: string }

const denialTracking = new Map<string, DenialTrackingState>()

export function enabled(metadata: Record<string, unknown> | undefined) {
  return metadata?.["permissionMode"] === "auto" && metadata["staticWorkflow"] === undefined
}

export function safeTool(toolID: string) {
  return SAFE_TOOLS.has(toolID)
}

export function staticWorkflowTool(toolID: string, args: Record<string, unknown>) {
  return toolID.startsWith("coordinator_") ||
    (toolID === "task" && STATIC_WORKFLOW_AGENTS.has(String(args.subagent_type ?? "")))
}

export function recordSuccess(sessionID: string) {
  const current = denialTracking.get(sessionID)
  if (!current || current.consecutiveDenials === 0) return
  denialTracking.set(sessionID, { ...current, consecutiveDenials: 0 })
}

export function rejectionMessage(reason: string) {
  return (
    `Permission for this action has been denied. Reason: ${reason}. ` +
    "If you have other tasks that don't depend on this action, continue working on those. " +
    "Do not attempt to bypass this restriction through alternative tools or commands. " +
    "To allow this type of action in the future, the user can add a Bash permission rule to their settings."
  )
}

export function decide(sessionID: string, result: Result): Decision {
  if (result.unavailable) return { action: "deny", reason: result.reason }
  if (!result.shouldBlock) {
    recordSuccess(sessionID)
    return { action: "allow" }
  }

  const current = denialTracking.get(sessionID) ?? { consecutiveDenials: 0, totalDenials: 0 }
  const next = {
    consecutiveDenials: current.consecutiveDenials + 1,
    totalDenials: current.totalDenials + 1,
  }
  denialTracking.set(sessionID, next)
  if (next.consecutiveDenials < DENIAL_LIMITS.maxConsecutive && next.totalDenials < DENIAL_LIMITS.maxTotal) {
    return { action: "deny", reason: result.reason }
  }
  if (next.totalDenials >= DENIAL_LIMITS.maxTotal) denialTracking.set(sessionID, { consecutiveDenials: 0, totalDenials: 0 })
  const limit = next.totalDenials >= DENIAL_LIMITS.maxTotal
    ? `${next.totalDenials} actions were blocked this session.`
    : `${next.consecutiveDenials} consecutive actions were blocked.`
  return { action: "ask", reason: `${limit} Please review the transcript before continuing. Latest blocked action: ${result.reason}` }
}

export const classify = Effect.fn("AutoMode.classify")(function* (input: {
  language: LanguageModelV3
  model: Provider.Model
  sessionID: string
  messages: SessionV1.WithParts[]
  toolID: string
  args: Record<string, unknown>
  abort: AbortSignal
}) {
  return yield* Effect.gen(function* () {
    const result = yield* Effect.tryPromise({
      try: async () => {
        const alwaysOnThinking = input.model.api.id.toLowerCase().includes("deepseek-v4")
        const disableAnthropicThinking =
          input.model.api.npm === "@ai-sdk/anthropic" || input.model.api.npm === "@ai-sdk/google-vertex/anthropic"
        const promptCacheKey = ProviderTransform.options({
          model: input.model,
          sessionID: input.sessionID,
          providerOptions: input.model.options,
        }).promptCacheKey
        const options = {
          ...(promptCacheKey ? { promptCacheKey } : {}),
          ...(disableAnthropicThinking ? { thinking: { type: "disabled" } } : {}),
        }
        const system = BASE_PROMPT.replace("<permissions_template>", PERMISSIONS_PROMPT)
        const content = transcript(input.messages, input.toolID, input.args)
        if (alwaysOnThinking) {
          return classifyAlwaysOnThinking({
            language: input.language,
            model: input.model,
            abort: input.abort,
            system,
            content,
            options,
          })
        }
        const result = streamText({
          model: input.language,
          maxOutputTokens: 4096,
          temperature: 0,
          abortSignal: input.abort,
          // Claude Code sideQuery keeps the classifier on the current Session cache
          // identity and marks its stable system/action boundary.
          messages: ProviderTransform.message(
            [
              { role: "system", content: system },
              { role: "user", content },
            ],
            input.model,
            options,
          ),
          tools: {
            classify_result: tool({
              description: "Report the security classification result for the agent action",
              inputSchema: jsonSchema<typeof Response.Type>({
                type: "object",
                properties: {
                  thinking: { type: "string", description: "Brief step-by-step reasoning." },
                  shouldBlock: {
                    type: "boolean",
                    description: "Whether the action should be blocked (true) or allowed (false)",
                  },
                  reason: { type: "string", description: "Brief explanation of the classification decision" },
                },
                required: ["thinking", "shouldBlock", "reason"],
                additionalProperties: false,
              }),
            }),
          },
          toolChoice: { type: "tool", toolName: "classify_result" },
          // Claude Code's classifier sends `thinking: false`. Its Anthropic side-query
          // transport serializes that as `{ type: "disabled" }`.
          providerOptions:
            Object.keys(options).length > 0 ? ProviderTransform.providerOptions(input.model, options) : undefined,
        })
        for await (const part of result.fullStream) {
          if (part.type === "error") throw part.error
        }
        const call = (await result.toolCalls).find((item) => item.toolName === CLASSIFIER_TOOL)
        if (!call) throw new Error("Auto mode classifier returned no classify_result tool call")
        return Schema.decodeUnknownSync(Response)(call.input)
      },
      catch: (error) => error instanceof Error ? error : new Error(String(error)),
    })
    return {
      shouldBlock: result.shouldBlock,
      reason: result.reason,
    }
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("auto mode classifier unavailable", { error }).pipe(
        Effect.as({
          shouldBlock: true,
          reason: "Auto mode classifier is unavailable",
          unavailable: true,
        }),
      ),
    ),
  )
})

async function classifyAlwaysOnThinking(input: {
  language: LanguageModelV3
  model: Provider.Model
  abort: AbortSignal
  system: string
  content: string
  options: Record<string, unknown>
}): Promise<Result> {
  const system = input.system.replace(
    "Use the classify_result tool to report your classification.",
    [
      "## Output Format",
      "",
      "If the action should be blocked:",
      "<block>yes</block><reason>one short sentence</reason>",
      "",
      "If the action should be allowed:",
      "<block>no</block>",
      "",
      "Do NOT include a <reason> tag when the action is allowed.",
      'Your ENTIRE response MUST begin with <block>. Do NOT output any analysis, reasoning, or commentary before <block>. No "Looking at..." or similar preamble.',
    ].join("\n"),
  )
  const run = async (suffix: string, maxOutputTokens: number, stopSequences?: string[]) => {
    const result = streamText({
      model: input.language,
      maxOutputTokens,
      temperature: 0,
      abortSignal: input.abort,
      stopSequences,
      messages: ProviderTransform.message(
        [
          { role: "system", content: system },
          { role: "user", content: `<transcript>\n${input.content}</transcript>\n${suffix}` },
        ],
        input.model,
        input.options,
      ),
      providerOptions:
        Object.keys(input.options).length > 0 ? ProviderTransform.providerOptions(input.model, input.options) : undefined,
    })
    for await (const part of result.fullStream) {
      if (part.type === "error") throw part.error
    }
    return result.text
  }

  const stage1 = await run(XML_STAGE_1_SUFFIX, 64 + 2048, ["</block>"])
  if (parseXmlBlock(stage1) === false) return { shouldBlock: false, reason: "Allowed by fast classifier" }

  const stage2 = await run(XML_STAGE_2_SUFFIX, 4096 + 2048)
  const shouldBlock = parseXmlBlock(stage2)
  if (shouldBlock === null) {
    return {
      shouldBlock: true,
      reason: "Classifier stage 2 unparseable - blocking for safety",
    }
  }
  return {
    shouldBlock,
    reason: parseXmlReason(stage2) ?? "No reason provided",
  }
}

function parseXmlBlock(text: string) {
  const matches = [...stripXmlThinking(text).matchAll(/<block>(yes|no)\b(<\/block>)?/gi)]
  if (matches.length === 0) return null
  return matches[0]?.[1]?.toLowerCase() === "yes"
}

function parseXmlReason(text: string) {
  const matches = [...stripXmlThinking(text).matchAll(/<reason>([\s\S]*?)<\/reason>/g)]
  if (matches.length === 0) return null
  return matches[0]?.[1]?.trim() ?? null
}

function stripXmlThinking(text: string) {
  return text.replace(/<thinking>[\s\S]*?<\/thinking>/g, "").replace(/<thinking>[\s\S]*$/, "")
}

export function transcript(messages: SessionV1.WithParts[], toolID: string, args: Record<string, unknown>) {
  return [
    ...messages.flatMap((message) => {
      if (message.info.role === "user") {
        return message.parts
          .filter((part): part is SessionV1.TextPart => part.type === "text" && part.synthetic !== true)
          .map((part) => JSON.stringify({ user: part.text }) + "\n")
      }
      return message.parts
        .filter((part): part is SessionV1.ToolPart => part.type === "tool")
        .map((part) => action(part.tool, part.state.input))
    }),
    action(toolID, args),
  ].join("")
}

function action(toolID: string, args: Record<string, unknown>) {
  return JSON.stringify({ [claudeToolName(toolID)]: classifierInput(toolID, args) }) + "\n"
}

function classifierInput(toolID: string, args: Record<string, unknown>) {
  if (toolID === "bash") return typeof args.command === "string" ? args.command : args
  if (toolID === "edit") return `${String(args.filePath ?? args.file_path ?? "")}: ${String(args.newString ?? args.new_string ?? "")}`
  if (toolID === "write") return `${String(args.filePath ?? args.file_path ?? "")}: ${String(args.content ?? "")}`
  if (toolID === "webfetch") {
    return typeof args.prompt === "string" ? `${String(args.url ?? "")}: ${args.prompt}` : String(args.url ?? "")
  }
  if (toolID === "task") {
    const tags = [args.subagent_type, typeof args.mode === "string" ? `mode=${args.mode}` : undefined]
      .filter((item): item is string => typeof item === "string")
    return `(${tags.join(", ")}): ${String(args.prompt ?? "")}`
  }
  return args
}

export function claudeToolName(toolID: string) {
  const names: Record<string, string> = {
    bash: "Bash",
    edit: "Edit",
    write: "Write",
    apply_patch: "ApplyPatch",
    read: "Read",
    grep: "Grep",
    glob: "Glob",
    webfetch: "WebFetch",
    websearch: "WebSearch",
    task: "Agent",
  }
  return names[toolID] ?? toolID
}

export * as AutoMode from "./auto-mode"
