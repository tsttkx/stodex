import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import type { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import type { InstanceContext } from "@/project/instance-context"
import { MemoryPaths } from "@/memory/paths"
import {
  MEMORY_FRONTMATTER_EXAMPLE,
  TRUSTING_RECALL_SECTION,
  TYPES_SECTION_INDIVIDUAL,
  WHAT_NOT_TO_SAVE_SECTION,
  WHEN_TO_ACCESS_SECTION,
} from "@/memory/types"

export const MAX_ENTRYPOINT_LINES = 200
export const MAX_ENTRYPOINT_BYTES = 25_000
export const SKIP_MEMORY_INDEX = false
export const DIR_EXISTS_GUIDANCE =
  "This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence)."

export interface EntrypointTruncation {
  content: string
  lineCount: number
  byteCount: number
  wasLineTruncated: boolean
  wasByteTruncated: boolean
}

export function truncateEntrypointContent(raw: string): EntrypointTruncation {
  const trimmed = raw.trim()
  const contentLines = trimmed.split("\n")
  const lineCount = contentLines.length
  const byteCount = trimmed.length
  const wasLineTruncated = lineCount > MAX_ENTRYPOINT_LINES
  const wasByteTruncated = byteCount > MAX_ENTRYPOINT_BYTES
  if (!wasLineTruncated && !wasByteTruncated) {
    return { content: trimmed, lineCount, byteCount, wasLineTruncated, wasByteTruncated }
  }

  const lineTruncated = wasLineTruncated ? contentLines.slice(0, MAX_ENTRYPOINT_LINES).join("\n") : trimmed
  const truncated = (() => {
    if (lineTruncated.length <= MAX_ENTRYPOINT_BYTES) return lineTruncated
    const cutAt = lineTruncated.lastIndexOf("\n", MAX_ENTRYPOINT_BYTES)
    return lineTruncated.slice(0, cutAt > 0 ? cutAt : MAX_ENTRYPOINT_BYTES)
  })()
  const reason = (() => {
    if (wasByteTruncated && !wasLineTruncated) {
      return `${formatFileSize(byteCount)} (limit: ${formatFileSize(MAX_ENTRYPOINT_BYTES)}) — index entries are too long`
    }
    if (wasLineTruncated && !wasByteTruncated) return `${lineCount} lines (limit: ${MAX_ENTRYPOINT_LINES})`
    return `${lineCount} lines and ${formatFileSize(byteCount)}`
  })()
  return {
    content:
      truncated +
      `\n\n> WARNING: ${MemoryPaths.ENTRYPOINT_NAME} is ${reason}. Only part of it was loaded. Keep index entries to one line under ~200 chars; move detail into topic files.`,
    lineCount,
    byteCount,
    wasLineTruncated,
    wasByteTruncated,
  }
}

export function buildMemoryLines(
  displayName: string,
  memoryDir: string,
  extraGuidelines?: string[],
  skipIndex = false,
  transcriptDir = process.cwd(),
) {
  const howToSave = skipIndex
    ? [
        "## How to save memories",
        "",
        "Write each memory to its own file (e.g., `user_role.md`, `feedback_testing.md`) using this frontmatter format:",
        "",
        ...MEMORY_FRONTMATTER_EXAMPLE,
        "",
        "- Keep the name, description, and type fields in memory files up-to-date with the content",
        "- Organize memory semantically by topic, not chronologically",
        "- Update or remove memories that turn out to be wrong or outdated",
        "- Do not write duplicate memories. First check if there is an existing memory you can update before writing a new one.",
      ]
    : [
        "## How to save memories",
        "",
        "Saving a memory is a two-step process:",
        "",
        "**Step 1** — write the memory to its own file (e.g., `user_role.md`, `feedback_testing.md`) using this frontmatter format:",
        "",
        ...MEMORY_FRONTMATTER_EXAMPLE,
        "",
        `**Step 2** — add a pointer to that file in \`${MemoryPaths.ENTRYPOINT_NAME}\`. \`${MemoryPaths.ENTRYPOINT_NAME}\` is an index, not a memory — each entry should be one line, under ~150 characters: \`- [Title](file.md) — one-line hook\`. It has no frontmatter. Never write memory content directly into \`${MemoryPaths.ENTRYPOINT_NAME}\`.`,
        "",
        `- \`${MemoryPaths.ENTRYPOINT_NAME}\` is always loaded into your conversation context — lines after ${MAX_ENTRYPOINT_LINES} will be truncated, so keep the index concise`,
        "- Keep the name, description, and type fields in memory files up-to-date with the content",
        "- Organize memory semantically by topic, not chronologically",
        "- Update or remove memories that turn out to be wrong or outdated",
        "- Do not write duplicate memories. First check if there is an existing memory you can update before writing a new one.",
      ]

  return [
    `# ${displayName}`,
    "",
    `You have a persistent, file-based memory system at \`${memoryDir}\`. ${DIR_EXISTS_GUIDANCE}`,
    "",
    "You should build up this memory system over time so that future conversations can have a complete picture of who the user is, how they'd like to collaborate with you, what behaviors to avoid or repeat, and the context behind the work the user gives you.",
    "",
    "If the user explicitly asks you to remember something, save it immediately as whichever type fits best. If they ask you to forget something, find and remove the relevant entry.",
    "",
    ...TYPES_SECTION_INDIVIDUAL,
    ...WHAT_NOT_TO_SAVE_SECTION,
    "",
    ...howToSave,
    "",
    ...WHEN_TO_ACCESS_SECTION,
    "",
    ...TRUSTING_RECALL_SECTION,
    "",
    "## Memory and other forms of persistence",
    "Memory is one of several persistence mechanisms available to you as you assist the user in a given conversation. The distinction is often that memory can be recalled in future conversations and should not be used for persisting information that is only useful within the scope of the current conversation.",
    "- When to use or update a plan instead of memory: If you are about to start a non-trivial implementation task and would like to reach alignment with the user on your approach you should use a Plan rather than saving this information to memory. Similarly, if you already have a plan within the conversation and you have changed your approach persist that change by updating the plan rather than saving a memory.",
    "- When to use or update tasks instead of memory: When you need to break your work in current conversation into discrete steps or keep track of your progress use tasks instead of saving to memory. Tasks are great for persisting information about the work that needs to be done in the current conversation, but memory should be reserved for information that will be useful in future conversations.",
    "",
    ...(extraGuidelines ?? []),
    "",
    ...buildSearchingPastContextSection(memoryDir, transcriptDir),
  ]
}

export function buildSearchingPastContextSection(memoryDir: string, transcriptDir: string) {
  return [
    "## Searching past context",
    "",
    "When looking for past context:",
    "1. Search topic files in your memory directory:",
    "```",
    `grep with pattern="<search term>" path="${memoryDir}" include="*.md"`,
    "```",
    "2. Session transcript logs (last resort — large files, slow):",
    "```",
    `grep with pattern="<search term>" path="${transcriptDir}${path.sep}" include="*.jsonl"`,
    "```",
    "Use narrow search terms (error messages, file paths, function names) rather than broad keywords.",
    "",
  ]
}

export async function load(input: {
  instance: InstanceContext
  globalConfig: ConfigV1.Info
  extraGuidelines?: string[]
}) {
  if (!MemoryPaths.enabled(input.globalConfig)) return null
  const memoryDir = MemoryPaths.auto(input)
  await mkdir(memoryDir, { recursive: true }).catch(() => undefined)
  return buildMemoryLines(
    "auto memory",
    memoryDir,
    extraGuidelines(input.extraGuidelines),
    SKIP_MEMORY_INDEX,
    MemoryPaths.transcripts(input.instance),
  ).join("\n")
}

export async function readEntrypoint(input: { instance: InstanceContext; globalConfig: ConfigV1.Info }) {
  if (!MemoryPaths.enabled(input.globalConfig)) return null
  const file = MemoryPaths.entrypoint(input)
  const content = await readFile(file, "utf8").catch(() => "")
  if (!content.trim()) return null
  return { file, ...truncateEntrypointContent(content) }
}

export async function buildMemoryPrompt(input: {
  displayName: string
  memoryDir: string
  transcriptDir: string
  extraGuidelines?: string[]
}) {
  await mkdir(input.memoryDir, { recursive: true }).catch(() => undefined)
  const lines = buildMemoryLines(
    input.displayName,
    input.memoryDir,
    extraGuidelines(input.extraGuidelines),
    false,
    input.transcriptDir,
  )
  const content = await readFile(path.join(input.memoryDir, MemoryPaths.ENTRYPOINT_NAME), "utf8").catch(() => "")
  if (!content.trim()) {
    lines.push(
      `## ${MemoryPaths.ENTRYPOINT_NAME}`,
      "",
      `Your ${MemoryPaths.ENTRYPOINT_NAME} is currently empty. When you save new memories, they will appear here.`,
    )
    return lines.join("\n")
  }
  lines.push(`## ${MemoryPaths.ENTRYPOINT_NAME}`, "", truncateEntrypointContent(content).content)
  return lines.join("\n")
}

function extraGuidelines(configured: string[] | undefined) {
  const environment = process.env.STODEX_MEMORY_EXTRA_GUIDELINES?.trim()
  const result = [...(configured ?? []), ...(environment ? [environment] : [])]
  return result.length ? result : undefined
}

function formatFileSize(sizeInBytes: number) {
  const kb = sizeInBytes / 1024
  if (kb < 1) return `${sizeInBytes} bytes`
  if (kb < 1024) return `${kb.toFixed(1).replace(/\.0$/, "")}KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(1).replace(/\.0$/, "")}MB`
  return `${(mb / 1024).toFixed(1).replace(/\.0$/, "")}GB`
}

export * as MemoryPrompt from "./prompt"
