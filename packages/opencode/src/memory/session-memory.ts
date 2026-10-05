import { mkdir, readFile, writeFile } from "node:fs/promises"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Token } from "@/util/token"
import type { InstanceContext } from "@/project/instance-context"
import { MemoryPaths } from "@/memory/paths"
import { SessionMemoryPrompt } from "@/memory/session-prompt"
import type { CanUseToolFn } from "@/session/forked-agent"

export interface Config {
  minimumMessageTokensToInit: number
  minimumTokensBetweenUpdate: number
  toolCallsBetweenUpdates: number
}

export const DEFAULT_CONFIG: Config = {
  minimumMessageTokensToInit: 10_000,
  minimumTokensBetweenUpdate: 5_000,
  toolCallsBetweenUpdates: 3,
}

export type SessionMemoryConfig = Config
export const DEFAULT_SESSION_MEMORY_CONFIG = DEFAULT_CONFIG

interface State {
  config: Config
  lastMemoryMessageID?: string
  lastSummarizedMessageID?: string
  extractionStartedAt?: number
  tokensAtLastExtraction: number
  initialized: boolean
  queue: Promise<void>
}

const states = new Map<string, State>()
const EXTRACTION_WAIT_TIMEOUT_MS = 15_000
const EXTRACTION_STALE_THRESHOLD_MS = 60_000

function get(sessionID: string) {
  const existing = states.get(sessionID)
  if (existing) return existing
  const value: State = {
    config: { ...DEFAULT_CONFIG },
    tokensAtLastExtraction: 0,
    initialized: false,
    queue: Promise.resolve(),
  }
  states.set(sessionID, value)
  return value
}

export function configure(sessionID: string, config: Partial<Config>) {
  const state = get(sessionID)
  state.config = { ...state.config, ...config }
}

export function setSessionMemoryConfig(sessionID: string, config: Partial<Config>) {
  configure(sessionID, config)
}

export function getSessionMemoryConfig(sessionID: string): Config {
  return { ...get(sessionID).config }
}

export function shouldExtract(sessionID: string, messages: SessionV1.WithParts[]) {
  const state = get(sessionID)
  const tokens = tokenCount(messages)
  if (!state.initialized) {
    if (tokens < state.config.minimumMessageTokensToInit) return false
    state.initialized = true
  }
  const tokenThreshold = tokens - state.tokensAtLastExtraction >= state.config.minimumTokensBetweenUpdate
  const toolThreshold = countToolCalls(messages, state.lastMemoryMessageID) >= state.config.toolCallsBetweenUpdates
  const lastHasTools = lastAssistantHasToolCalls(messages)
  const result = (tokenThreshold && toolThreshold) || (tokenThreshold && !lastHasTools)
  if (!result) return false
  state.lastMemoryMessageID = messages.at(-1)?.info.id
  return true
}

export function started(sessionID: string) {
  get(sessionID).extractionStartedAt = Date.now()
}

export const markExtractionStarted = started

export function running(sessionID: string) {
  const value = get(sessionID).extractionStartedAt
  return value !== undefined && Date.now() - value <= EXTRACTION_STALE_THRESHOLD_MS
}

export function completed(sessionID: string) {
  get(sessionID).extractionStartedAt = undefined
}

export const markExtractionCompleted = completed

export async function wait(sessionID: string) {
  const start = Date.now()
  while (get(sessionID).extractionStartedAt) {
    if (Date.now() - get(sessionID).extractionStartedAt! > EXTRACTION_STALE_THRESHOLD_MS) return
    if (Date.now() - start > EXTRACTION_WAIT_TIMEOUT_MS) return
    await Bun.sleep(1000)
  }
}

export const waitForSessionMemoryExtraction = wait

export async function acquire(sessionID: string) {
  const state = get(sessionID)
  const previous = state.queue
  let release = () => {}
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  state.queue = previous.then(() => current)
  await previous
  return release
}

export async function setup(input: { instance: InstanceContext; sessionID: string }) {
  const directory = MemoryPaths.session(input)
  const file = MemoryPaths.sessionSummary(input)
  const currentMemory = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return
    throw error
  })
  if (currentMemory !== undefined) return { memoryPath: file, currentMemory }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await writeFile(file, await SessionMemoryPrompt.template(), { encoding: "utf8", mode: 0o600, flag: "wx" }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error
    },
  )
  return { memoryPath: file, currentMemory: await readFile(file, "utf8") }
}

export async function content(input: { instance: InstanceContext; sessionID: string }) {
  return readFile(MemoryPaths.sessionSummary(input), "utf8").catch(() => null)
}

export function record(sessionID: string, messages: SessionV1.WithParts[]) {
  const state = get(sessionID)
  state.tokensAtLastExtraction = tokenCount(messages)
  if (!lastAssistantHasToolCalls(messages)) state.lastSummarizedMessageID = messages.at(-1)?.info.id
}

/** CCB createMemoryFileCanUseTool, adapted to Stodex's filePath field. */
export function canUseTool(memoryPath: string): CanUseToolFn {
  return async (tool, input) => {
    const value =
      typeof input.filePath === "string"
        ? input.filePath
        : typeof input.file_path === "string"
          ? input.file_path
          : undefined
    if (tool.name === "edit" && value === memoryPath) {
      return { behavior: "allow", updatedInput: input }
    }
    return { behavior: "deny", message: `only edit on ${memoryPath} is allowed` }
  }
}

export function lastSummarizedMessageID(sessionID: string) {
  return get(sessionID).lastSummarizedMessageID
}

export const getLastSummarizedMessageId = lastSummarizedMessageID

export function setLastSummarizedMessageID(sessionID: string, messageID: string | undefined) {
  get(sessionID).lastSummarizedMessageID = messageID
}

export const setLastSummarizedMessageId = setLastSummarizedMessageID

export function recordExtractionTokenCount(sessionID: string, currentTokenCount: number) {
  get(sessionID).tokensAtLastExtraction = currentTokenCount
}

export function isSessionMemoryInitialized(sessionID: string) {
  return get(sessionID).initialized
}

export function markSessionMemoryInitialized(sessionID: string) {
  get(sessionID).initialized = true
}

export function hasMetInitializationThreshold(sessionID: string, currentTokenCount: number) {
  return currentTokenCount >= get(sessionID).config.minimumMessageTokensToInit
}

export function hasMetUpdateThreshold(sessionID: string, currentTokenCount: number) {
  return currentTokenCount - get(sessionID).tokensAtLastExtraction >= get(sessionID).config.minimumTokensBetweenUpdate
}

export function getToolCallsBetweenUpdates(sessionID: string) {
  return get(sessionID).config.toolCallsBetweenUpdates
}

export function resetSessionMemoryState(sessionID?: string) {
  reset(sessionID)
}

export function reset(sessionID?: string) {
  if (sessionID) {
    states.delete(sessionID)
    return
  }
  states.clear()
}

export function tokenCount(messages: SessionV1.WithParts[]) {
  const index = messages.findLastIndex(
    (message) =>
      message.info.role === "assistant" &&
      !message.parts.some((part) => part.type === "text" && part.metadata?.["memoryCommandOutput"] === true),
  )
  if (index < 0) return Token.estimate(JSON.stringify(messages))
  const message = messages[index]!
  if (message.info.role !== "assistant") return Token.estimate(JSON.stringify(messages))
  const usage = message.info.tokens
  const count = usage.total ?? usage.input + usage.output + usage.cache.read + usage.cache.write
  return count + Token.estimate(JSON.stringify(messages.slice(index + 1)))
}

function countToolCalls(messages: SessionV1.WithParts[], sinceID: string | undefined) {
  const start = sinceID ? messages.findIndex((message) => message.info.id === sinceID) + 1 : 0
  return messages
    .slice(Math.max(0, start))
    .reduce((total, message) => total + message.parts.filter((part) => part.type === "tool").length, 0)
}

function lastAssistantHasToolCalls(messages: SessionV1.WithParts[]) {
  const message = messages.findLast((item) => item.info.role === "assistant")
  return message?.parts.some((part) => part.type === "tool") ?? false
}

export * as SessionMemory from "./session-memory"
