import { mkdir, readFile } from "node:fs/promises"
import type { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import type { InstanceContext } from "@/project/instance-context"
import { MemoryPaths } from "@/memory/paths"
import { MemoryPrompt } from "@opencode-ai/core/memory/prompt"
export * from "@opencode-ai/core/memory/prompt"

export async function load(input: {
  instance: InstanceContext
  globalConfig: ConfigV1.Info
  extraGuidelines?: string[]
}) {
  if (!MemoryPaths.enabled(input.globalConfig)) return null
  const memoryDir = MemoryPaths.auto(input)
  await mkdir(memoryDir, { recursive: true }).catch(() => undefined)
  return MemoryPrompt.buildMemoryLines(
    "auto memory",
    memoryDir,
    MemoryPrompt.extraGuidelines(input.extraGuidelines),
    MemoryPrompt.SKIP_MEMORY_INDEX,
    MemoryPaths.transcripts(input.instance),
  ).join("\n")
}

export async function readEntrypoint(input: { instance: InstanceContext; globalConfig: ConfigV1.Info }) {
  if (!MemoryPaths.enabled(input.globalConfig)) return null
  const file = MemoryPaths.entrypoint(input)
  const content = await readFile(file, "utf8").catch(() => "")
  if (!content.trim()) return null
  return { file, ...MemoryPrompt.truncateEntrypointContent(content) }
}

export * as MemoryPrompt from "./prompt"
