export * as PromptCacheBreak from "./prompt-cache-break"

import { createPatch } from "diff"
import { mkdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { LLMRequest, QuerySource, SystemPart, ToolDefinition } from "@opencode-ai/llm"

const MAX_TRACKED_SOURCES = 10
const MIN_CACHE_MISS_TOKENS = 2_000
const CACHE_TTL_5MIN_MS = 5 * 60 * 1_000
export const CACHE_TTL_1HOUR_MS = 60 * 60 * 1_000

type PendingChanges = {
  readonly systemPromptChanged: boolean
  readonly toolSchemasChanged: boolean
  readonly modelChanged: boolean
  readonly cacheControlChanged: boolean
  readonly globalCacheStrategyChanged: boolean
  readonly betasChanged: boolean
  readonly effortChanged: boolean
  readonly extraBodyChanged: boolean
  readonly addedTools: ReadonlyArray<string>
  readonly removedTools: ReadonlyArray<string>
  readonly changedToolSchemas: ReadonlyArray<string>
  readonly systemCharDelta: number
  readonly previousModel: string
  readonly newModel: string
  readonly prevGlobalCacheStrategy: string
  readonly newGlobalCacheStrategy: string
  readonly addedBetas: ReadonlyArray<string>
  readonly removedBetas: ReadonlyArray<string>
  readonly prevEffortValue: string
  readonly newEffortValue: string
  readonly buildPrevDiffableContent: () => string
}

type PreviousState = {
  systemHash: number
  toolsHash: number
  cacheControlHash: number
  toolNames: string[]
  perToolHashes: Record<string, number>
  systemCharCount: number
  model: string
  globalCacheStrategy: string
  betas: string[]
  effortValue: string
  extraBodyHash: number
  callCount: number
  pendingChanges: PendingChanges | undefined
  prevCacheReadTokens: number | undefined
  cacheDeletionsPending: boolean
  buildDiffableContent: () => string
}

export type Snapshot = {
  readonly request: LLMRequest
  readonly querySource: QuerySource
  readonly trackingID: string
}

export type Break = {
  readonly summary: string
  readonly reason: string
  readonly callNumber: number
  readonly previousCacheReadTokens: number
  readonly cacheReadTokens: number
  readonly cacheCreationTokens: number
  readonly diffPath?: string
}

const previousStateBySource = new Map<string, PreviousState>()

export function record(snapshot: Snapshot) {
  const key = trackingKey(snapshot.querySource, snapshot.trackingID)
  if (!key) return
  const request = snapshot.request
  const system = request.system
  const tools = request.tools.filter((tool) => tool.deferLoading !== true)
  const strippedSystem = system.map((part) => ({ type: part.type, text: part.text, metadata: part.metadata }))
  const strippedTools = tools.map(stripToolCache)
  const systemHash = hash(strippedSystem)
  const toolsHash = hash(strippedTools)
  const cacheControlHash = hash(system.map((part) => part.cache ?? null))
  const toolNames = tools.map((tool) => tool.name)
  const computeToolHashes = () => perToolHashes(strippedTools, toolNames)
  const systemCharCount = system.reduce((total, block) => total + block.text.length, 0)
  const model = `${request.model.provider}/${request.model.id}`
  const globalCacheStrategy = cacheStrategy(request.cache)
  const betas = betaHeaders(request).toSorted()
  const effortValue = request.effort === undefined ? "" : String(request.effort)
  const extraBodyHash = request.providerOptions === undefined ? 0 : hash(request.providerOptions)
  const buildDiffable = () => buildDiffableContent(system, tools, model)
  const previous = previousStateBySource.get(key)

  if (!previous) {
    while (previousStateBySource.size >= MAX_TRACKED_SOURCES) {
      const oldest = previousStateBySource.keys().next().value
      if (oldest !== undefined) previousStateBySource.delete(oldest)
    }
    previousStateBySource.set(key, {
      systemHash,
      toolsHash,
      cacheControlHash,
      toolNames,
      perToolHashes: computeToolHashes(),
      systemCharCount,
      model,
      globalCacheStrategy,
      betas,
      effortValue,
      extraBodyHash,
      callCount: 1,
      pendingChanges: undefined,
      prevCacheReadTokens: undefined,
      cacheDeletionsPending: false,
      buildDiffableContent: buildDiffable,
    })
    return
  }

  previous.callCount++
  const systemPromptChanged = systemHash !== previous.systemHash
  const toolSchemasChanged = toolsHash !== previous.toolsHash
  const modelChanged = model !== previous.model
  const cacheControlChanged = cacheControlHash !== previous.cacheControlHash
  const globalCacheStrategyChanged = globalCacheStrategy !== previous.globalCacheStrategy
  const betasChanged = betas.length !== previous.betas.length || betas.some((beta, index) => beta !== previous.betas[index])
  const effortChanged = effortValue !== previous.effortValue
  const extraBodyChanged = extraBodyHash !== previous.extraBodyHash

  if (
    systemPromptChanged ||
    toolSchemasChanged ||
    modelChanged ||
    cacheControlChanged ||
    globalCacheStrategyChanged ||
    betasChanged ||
    effortChanged ||
    extraBodyChanged
  ) {
    const previousToolNames = new Set(previous.toolNames)
    const currentToolNames = new Set(toolNames)
    const previousBetas = new Set(previous.betas)
    const currentBetas = new Set(betas)
    const currentToolHashes = toolSchemasChanged ? computeToolHashes() : previous.perToolHashes
    previous.pendingChanges = {
      systemPromptChanged,
      toolSchemasChanged,
      modelChanged,
      cacheControlChanged,
      globalCacheStrategyChanged,
      betasChanged,
      effortChanged,
      extraBodyChanged,
      addedTools: toolNames.filter((name) => !previousToolNames.has(name)),
      removedTools: previous.toolNames.filter((name) => !currentToolNames.has(name)),
      changedToolSchemas: toolSchemasChanged
        ? toolNames.filter(
            (name) => previousToolNames.has(name) && currentToolHashes[name] !== previous.perToolHashes[name],
          )
        : [],
      systemCharDelta: systemCharCount - previous.systemCharCount,
      previousModel: previous.model,
      newModel: model,
      prevGlobalCacheStrategy: previous.globalCacheStrategy,
      newGlobalCacheStrategy: globalCacheStrategy,
      addedBetas: betas.filter((beta) => !previousBetas.has(beta)),
      removedBetas: previous.betas.filter((beta) => !currentBetas.has(beta)),
      prevEffortValue: previous.effortValue,
      newEffortValue: effortValue,
      buildPrevDiffableContent: previous.buildDiffableContent,
    }
    previous.perToolHashes = currentToolHashes
  } else {
    previous.pendingChanges = undefined
  }

  previous.systemHash = systemHash
  previous.toolsHash = toolsHash
  previous.cacheControlHash = cacheControlHash
  previous.toolNames = toolNames
  previous.systemCharCount = systemCharCount
  previous.model = model
  previous.globalCacheStrategy = globalCacheStrategy
  previous.betas = betas
  previous.effortValue = effortValue
  previous.extraBodyHash = extraBodyHash
  previous.buildDiffableContent = buildDiffable
}

export async function check(input: {
  readonly querySource: QuerySource
  readonly trackingID: string
  readonly cacheReadTokens: number
  readonly cacheCreationTokens: number
  readonly lastAssistantTime?: number
}): Promise<Break | undefined> {
  const key = trackingKey(input.querySource, input.trackingID)
  const state = key ? previousStateBySource.get(key) : undefined
  if (!state || state.model.includes("haiku")) return
  const previousCacheReadTokens = state.prevCacheReadTokens
  state.prevCacheReadTokens = input.cacheReadTokens
  if (previousCacheReadTokens === undefined) return
  if (state.cacheDeletionsPending) {
    state.cacheDeletionsPending = false
    state.pendingChanges = undefined
    return
  }
  const tokenDrop = previousCacheReadTokens - input.cacheReadTokens
  if (input.cacheReadTokens >= previousCacheReadTokens * 0.95 || tokenDrop < MIN_CACHE_MISS_TOKENS) {
    state.pendingChanges = undefined
    return
  }

  const changes = state.pendingChanges
  const parts = [
    changes?.modelChanged ? `model changed (${changes.previousModel} → ${changes.newModel})` : undefined,
    changes?.systemPromptChanged
      ? `system prompt changed${changes.systemCharDelta === 0 ? "" : ` (${changes.systemCharDelta > 0 ? "+" : ""}${changes.systemCharDelta} chars)`}`
      : undefined,
    changes?.toolSchemasChanged
      ? `tools changed${
          changes.addedTools.length || changes.removedTools.length
            ? ` (+${changes.addedTools.length}/-${changes.removedTools.length} tools)`
            : " (tool prompt/schema changed, same tool set)"
        }`
      : undefined,
    changes?.globalCacheStrategyChanged
      ? `global cache strategy changed (${changes.prevGlobalCacheStrategy || "none"} → ${changes.newGlobalCacheStrategy || "none"})`
      : undefined,
    changes?.cacheControlChanged && !changes.globalCacheStrategyChanged && !changes.systemPromptChanged
      ? "cache_control changed (scope or TTL)"
      : undefined,
    changes?.betasChanged
      ? `betas changed (${[
          changes.addedBetas.length ? `+${changes.addedBetas.join(",")}` : undefined,
          changes.removedBetas.length ? `-${changes.removedBetas.join(",")}` : undefined,
        ]
          .filter((part): part is string => part !== undefined)
          .join(" ")})`
      : undefined,
    changes?.effortChanged
      ? `effort changed (${changes.prevEffortValue || "default"} → ${changes.newEffortValue || "default"})`
      : undefined,
    changes?.extraBodyChanged ? "extra body params changed" : undefined,
  ].filter((part): part is string => part !== undefined)
  const elapsed = input.lastAssistantTime === undefined ? undefined : Date.now() - input.lastAssistantTime
  const reason =
    parts.length > 0
      ? parts.join(", ")
      : elapsed !== undefined && elapsed > CACHE_TTL_1HOUR_MS
        ? "possible 1h TTL expiry (prompt unchanged)"
        : elapsed !== undefined && elapsed > CACHE_TTL_5MIN_MS
          ? "possible 5min TTL expiry (prompt unchanged)"
          : elapsed !== undefined
            ? "likely server-side (prompt unchanged, <5min gap)"
            : "unknown cause"
  const diffPath = changes
    ? await writeDiff(changes.buildPrevDiffableContent(), state.buildDiffableContent())
    : undefined
  const summary = `[PROMPT CACHE BREAK] ${reason} [source=${input.querySource}, call #${state.callCount}, cache read: ${previousCacheReadTokens} → ${input.cacheReadTokens}, creation: ${input.cacheCreationTokens}${diffPath ? `, diff: ${diffPath}` : ""}]`
  state.pendingChanges = undefined
  return {
    summary,
    reason,
    callNumber: state.callCount,
    previousCacheReadTokens,
    cacheReadTokens: input.cacheReadTokens,
    cacheCreationTokens: input.cacheCreationTokens,
    diffPath,
  }
}

export function notifyCacheDeletion(querySource: QuerySource, trackingID: string) {
  const key = trackingKey(querySource, trackingID)
  const state = key ? previousStateBySource.get(key) : undefined
  if (state) state.cacheDeletionsPending = true
}

export function notifyCompaction(querySource: QuerySource, trackingID: string) {
  const key = trackingKey(querySource, trackingID)
  const state = key ? previousStateBySource.get(key) : undefined
  if (state) state.prevCacheReadTokens = undefined
}

export function cleanup(trackingID: string) {
  for (const key of previousStateBySource.keys()) {
    if (key.startsWith(`${trackingID}:`)) previousStateBySource.delete(key)
  }
}

export function reset() {
  previousStateBySource.clear()
}

function trackingKey(querySource: QuerySource, trackingID: string) {
  if (querySource === "compact") return `${trackingID}:repl_main_thread`
  if (
    querySource.startsWith("repl_main_thread") ||
    querySource === "sdk" ||
    querySource.startsWith("agent:custom") ||
    querySource.startsWith("agent:default") ||
    querySource.startsWith("agent:builtin")
  )
    return `${trackingID}:${querySource}`
}

function hash(value: unknown) {
  const result = Bun.hash(JSON.stringify(value))
  return typeof result === "bigint" ? Number(result & 0xffffffffn) : result
}

function stripToolCache(tool: ToolDefinition) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    native: tool.native,
  }
}

function perToolHashes(tools: ReadonlyArray<ReturnType<typeof stripToolCache>>, names: ReadonlyArray<string>) {
  return Object.fromEntries(tools.map((tool, index) => [names[index] ?? `__idx_${index}`, hash(tool)]))
}

function buildDiffableContent(system: ReadonlyArray<SystemPart>, tools: ReadonlyArray<ToolDefinition>, model: string) {
  const toolDetails = tools
    .map((tool) => `${tool.name}\n  description: ${tool.description}\n  input_schema: ${JSON.stringify(tool.inputSchema)}`)
    .toSorted()
    .join("\n\n")
  return `Model: ${model}\n\n=== System Prompt ===\n\n${system.map((part) => part.text).join("\n\n")}\n\n=== Tools (${tools.length}) ===\n\n${toolDetails}\n`
}

function cacheStrategy(cache: LLMRequest["cache"]) {
  if (cache === undefined || cache === "auto") return "auto"
  if (cache === "none") return "none"
  return JSON.stringify(cache)
}

function betaHeaders(request: LLMRequest) {
  const value = request.http?.headers?.["anthropic-beta"] ?? request.http?.headers?.["Anthropic-Beta"]
  return value?.split(",").map((header) => header.trim()).filter(Boolean) ?? []
}

async function writeDiff(previous: string, current: string) {
  const directory = path.join(os.tmpdir(), "stodex")
  const file = path.join(directory, `cache-break-${crypto.randomUUID().slice(0, 4)}.diff`)
  return mkdir(directory, { recursive: true })
    .then(() => Bun.write(file, createPatch("prompt-state", previous, current, "before", "after")))
    .then(() => file)
    .catch(() => undefined)
}
