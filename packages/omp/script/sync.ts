// Run explicitly when updating the reviewed OMP snapshot. Never runs at startup.
import path from "node:path"
import { createHash } from "node:crypto"
import {
  createSourceFile,
  ScriptTarget,
  isFunctionDeclaration,
  isInterfaceDeclaration,
  isVariableStatement,
  isTypeAliasDeclaration,
} from "typescript"

const upstream = path.resolve(process.argv[2] ?? "D:/oh-my-pi-main/oh-my-pi-main")
const target = path.resolve(import.meta.dir, "..")
const catalog = path.join(upstream, "packages/catalog/src")
const sources: Record<string, { sha256: string; adaptation?: string }> = {}
const visited = new Set<string>()

async function copy(relative: string): Promise<void> {
  if (visited.has(relative)) return
  visited.add(relative)
  const source = await Bun.file(path.join(catalog, relative)).text()
  const code =
    relative === "types.ts"
      ? source
          .replace('export type { FetchImpl } from "@oh-my-pi/pi-utils";', "export type FetchImpl = typeof fetch;")
          .replace(
            'export type { KnownProvider } from "./provider-models/descriptors";',
            "export type KnownProvider = string;",
          )
      : relative === "utils.ts"
        ? declarations(source, ["AUTHOR_PREFIX", "NOISE_TAGS", "cleanModelName"])
        : source.replace('from "./rules.json"', 'from "./rules-data"')
  sources[`packages/catalog/src/${relative}`] = {
    sha256: createHash("sha256").update(source).digest("hex"),
    ...(code !== source
      ? {
          adaptation:
            relative === "types.ts"
              ? "Host fetch and provider ID types only."
              : relative === "utils.ts"
                ? "Pure cleanModelName declarations only; network utilities excluded."
                : "Typed JSON import shim for Stodex's TypeScript configuration.",
        }
      : {}),
  }
  await Bun.write(path.join(target, "src/catalog", relative.replace(/\.d\.json\.ts$/, ".json.d.ts")), code)
  const imports = [...code.matchAll(/(?:from\s*|import\s*)["'](\.[^"']+)["']/g)].map((match) => match[1])
  for (const name of imports) {
    if (name === "./rules-data") {
      await copy("compat/rules.json")
      continue
    }
    const dependency = path.posix.normalize(path.posix.join(path.posix.dirname(relative), name))
    const filename = dependency.endsWith(".json") ? dependency : `${dependency}.ts`
    await copy(filename)
  }
}

function declarations(source: string, names: string[]) {
  const ast = createSourceFile("source.ts", source, ScriptTarget.Latest, true)
  return (
    ast.statements
      .filter((node) => {
        if (isFunctionDeclaration(node) || isInterfaceDeclaration(node) || isTypeAliasDeclaration(node))
          return node.name && names.includes(node.name.text)
        return (
          isVariableStatement(node) &&
          node.declarationList.declarations.some((item) => names.includes(item.name.getText(ast)))
        )
      })
      .map((node) => node.getFullText(ast))
      .join("\n") + "\n"
  )
}

await copy("build.ts")
await copy("model-thinking.ts")
await Bun.write(
  path.join(target, "src/catalog/compat/rules-data.ts"),
  'import data from "./rules.json"\nimport type { CompiledCompatRules } from "./types"\nexport default data as unknown as CompiledCompatRules\n',
)
const compaction = await Bun.file(path.join(upstream, "packages/agent/src/compaction/compaction.ts")).text()
await Bun.write(
  path.join(target, "src/compaction.ts"),
  declarations(compaction, [
    "CompactionSettings",
    "DEFAULT_RESERVE_TOKENS",
    "MAX_SUMMARY_TOKENS",
    "effectiveReserveTokens",
    "resolveBudgetReserveTokens",
    "resolveThresholdTokens",
    "shouldCompact",
    "compactionContextTokens",
  ]),
)
sources["packages/agent/src/compaction/compaction.ts"] = {
  sha256: createHash("sha256").update(compaction).digest("hex"),
  adaptation:
    "Unmodified budget helpers and summary-window fold/overflow loop; serialized messages, tokenizer and provider callback adapt Stodex session execution.",
}
const summaryHelpers = declarations(compaction, [
  "DEFAULT_SUMMARY_INPUT_WINDOW",
  "MIN_SUMMARY_INPUT_TOKENS",
  "minSummaryInputTokens",
  "summaryInputBudgetTokens",
  "clampConversationToBudget",
  "SummaryWindow",
  "planSummaryWindows",
]).replace(
  /(?<!export )function (minSummaryInputTokens|summaryInputBudgetTokens|clampConversationToBudget|planSummaryWindows)/g,
  "export function $1",
)
const summaryAst = createSourceFile("compaction.ts", compaction, ScriptTarget.Latest, true)
const summaryNode = summaryAst.statements.find(
  (node) => isFunctionDeclaration(node) && node.name?.text === "generateSummary",
)
if (!summaryNode || !isFunctionDeclaration(summaryNode) || !summaryNode.body)
  throw new Error("OMP generateSummary not found")
const summaryBody = summaryNode.body
  .getText(summaryAst)
  .replace("(options?.convertToLlm ?? defaultConvertToLlm)(currentMessages)", "currentMessages")
  .replace("preferredDialect(model.id)", "undefined")
  .replace("new Tokenizer(model)", "input.tokenizer")
  .replace(
    /summarizeConversationWindow\(\s*(budget.fits[\s\S]*?),\s*carriedSummary,\s*model,\s*maxTokens,\s*apiKey,\s*signal,\s*customInstructions,\s*options,\s*\)/,
    "input.summarize($1, carriedSummary, maxTokens)",
  )
  .replace("!AIError.is(AIError.classify(error), AIError.Flag.ContextOverflow)", "!input.isContextOverflow(error)")
await Bun.write(
  path.join(target, "src/summary.ts"),
  `import { MAX_SUMMARY_TOKENS } from "./compaction"
type Message = string
type Dialect = undefined
type Model = { contextWindow: number | null }
type Tokenizer = {
  countTokens(text: string, mode?: "strict"): number
  checkTokenBudget(text: string, budget: number): { fits: boolean; tokens: number; exact: boolean }
}
const serializeConversationForSummary = (messages: Message[], _dialect?: Dialect) => messages.join("\\n\\n")
${summaryHelpers}
export async function generateSummary(input: {
  messages: string[]; model: Model; reserveTokens: number; previousSummary?: string; tokenizer: Tokenizer
  summarize: (text: string, previous: string | undefined, maxTokens: number) => Promise<string>
  isContextOverflow: (error: unknown) => boolean
}) {
  const currentMessages = input.messages
  const model = input.model
  const reserveTokens = input.reserveTokens
  const previousSummary = input.previousSummary
  return generate()
  async function generate() ${summaryBody}
}
`,
)
const summaryUtils = await Bun.file(path.join(upstream, "packages/agent/src/compaction/utils.ts")).text()
await Bun.write(
  path.join(target, "src/summary-input.ts"),
  declarations(summaryUtils, ["SUMMARY_BOUNDARY_TAG_RE", "escapeSummaryBoundaryTags"]),
)
sources["packages/agent/src/compaction/utils.ts"] = {
  sha256: createHash("sha256").update(summaryUtils).digest("hex"),
  adaptation: "Unmodified summary boundary escaping declarations.",
}
const prompts: Record<string, string> = {}
for (const name of ["summarization-system", "compaction-summary", "compaction-update-summary"]) {
  const relative = `packages/agent/src/compaction/prompts/${name}.md`
  const text = await Bun.file(path.join(upstream, relative)).text()
  sources[relative] = { sha256: createHash("sha256").update(text).digest("hex") }
  prompts[name] = text
}
await Bun.write(
  path.join(target, "src/summary-prompts.ts"),
  `export const prompts = ${JSON.stringify(prompts, null, 2)} as const\n`,
)
const tokenizer = await Bun.file(path.join(upstream, "packages/agent/src/tokenizer.ts")).text()
await Bun.write(
  path.join(target, "src/token-estimate.ts"),
  declarations(tokenizer, ["byteEstimate", "byteLength"]).replace(
    /function (byteEstimate|byteLength)/g,
    "export function $1",
  ),
)
sources["packages/agent/src/tokenizer.ts"] = {
  sha256: createHash("sha256").update(tokenizer).digest("hex"),
  adaptation:
    "Unmodified portable byte estimate and byte-length upper bound. Stodex lazily loads the gpt-tokenizer o200k fallback used by OMP benchmarks; native family tokenizers are outside this port.",
}
const stream = await Bun.file(path.join(upstream, "packages/ai/src/stream.ts")).text()
await Bun.write(
  path.join(target, "src/thinking-budgets.ts"),
  'import type { Effort } from "./catalog/effort"\n' +
    declarations(stream, ["OUTPUT_FALLBACK_BUFFER", "ANTHROPIC_THINKING"]),
)
sources["packages/ai/src/stream.ts"] = {
  sha256: createHash("sha256").update(stream).digest("hex"),
  adaptation: "Unmodified Anthropic thinking budget ladder and output fallback constant.",
}
const fingerprint = await Bun.file(path.join(upstream, "packages/ai/src/providers/claude-code-fingerprint.ts")).text()
await Bun.write(
  path.join(target, "src/anthropic-output.ts"),
  declarations(fingerprint, ["CLAUDE_CODE_MAX_OUTPUT_TOKENS"]),
)
sources["packages/ai/src/providers/claude-code-fingerprint.ts"] = {
  sha256: createHash("sha256").update(fingerprint).digest("hex"),
  adaptation: "Only the output fallback constant; fingerprint/auth services excluded.",
}
const anthropic = await Bun.file(path.join(upstream, "packages/ai/src/providers/anthropic.ts")).text()
await Bun.write(
  path.join(target, "src/anthropic-thinking.ts"),
  'import { OUTPUT_FALLBACK_BUFFER } from "./thinking-budgets"\n' +
    declarations(anthropic, ["ensureMaxTokensForThinking"])
      .replace("function ensureMaxTokensForThinking", "export function ensureMaxTokensForThinking")
      .replace(
        "MessageCreateParamsStreaming",
        "{ max_tokens: number; thinking?: { type: string; budget_tokens?: number } }",
      )
      .replace("AIError.ConfigurationError", "RangeError"),
)
sources["packages/ai/src/providers/anthropic.ts"] = {
  sha256: createHash("sha256").update(anthropic).digest("hex"),
  adaptation: "ensureMaxTokensForThinking: structural request type and RangeError at the host error boundary.",
}
const openai = await Bun.file(path.join(upstream, "packages/ai/src/providers/openai-shared.ts")).text()
const aiTypes = await Bun.file(path.join(upstream, "packages/ai/src/types.ts")).text()
const toolChoice = await Bun.file(path.join(upstream, "packages/ai/src/utils/tool-choice.ts")).text()
await Bun.write(
  path.join(target, "src/openai-thinking.ts"),
  `import type { Effort } from "./catalog/effort"
import { getSupportedEfforts } from "./catalog/model-thinking"
import type { Api, Model, OpenAICompat, OpenAIReasoningDisableMode, OpenAIStreamMarkupHealingPattern, ResolvedOpenAICompat, ResolvedOpenAIResponsesCompat, ResolvedOpenAISharedCompat } from "./catalog/types"
type ServiceTier = string
` +
    declarations(aiTypes, ["OPENAI_MAX_OUTPUT_TOKENS"]) +
    declarations(toolChoice, ["isForcedToolChoice"]) +
    declarations(openai, [
      "OpenAIOutputTokenParam",
      "ResolveOpenAIOutputTokenInput",
      "resolveOpenAIOutputTokenParam",
      "OpenAICompletionsParams",
      "ChatCompletionsReasoningOptions",
      "OpenAICompatEndpoint",
      "OpenAIReasoningDisableReason",
      "OpenAICompatPolicyCompat",
      "ResolveOpenAICompatPolicyOptions",
      "OpenAICompatPolicy",
      "mapOpenAIReasoningEffort",
      "isImplicitDisableWhenNotRequested",
      "shouldDropAutoToolChoiceForReasoning",
      "resolveOpenAICompatPolicy",
      "encodeChatCompletionsDisabledReasoning",
      "applyChatCompletionsCompatPolicy",
      "applyChatCompletionsReasoningParams",
      "isZaiReasoningEffortDialect",
      "resolveOpenAICompletionsOutputClamp",
      "resolveOpenAIResponsesOutputClamp",
      "applyChatCompletionsToolStream",
    ])
      .replace(
        'Omit<ChatCompletionCreateParamsStreaming, "reasoning_effort" | "service_tier">',
        "{ tools?: unknown[] }",
      )
      .replaceAll("AIError.ConfigurationError", "RangeError"),
)
for (const [relative, source] of [
  ["packages/ai/src/providers/openai-shared.ts", openai],
  ["packages/ai/src/types.ts", aiTypes],
  ["packages/ai/src/utils/tool-choice.ts", toolChoice],
])
  sources[relative] = {
    sha256: createHash("sha256").update(source).digest("hex"),
    adaptation: "Pure effort and output-cap declarations; host request/error types adapted.",
  }
await Bun.write(path.join(target, "LICENSE"), Bun.file(path.join(upstream, "LICENSE")))
await Bun.write(path.join(target, "upstream.json"), JSON.stringify({ repository: "oh-my-pi", sources }, null, 2) + "\n")
console.log(`Copied ${visited.size} catalog files and compaction budgets.`)
