import type { Agent, Config, Path } from "@opencode-ai/sdk/v2"

export type MemoryFileType = "User" | "Project" | "Local" | "AutoMem"

export type MemoryFileInfo = {
  path: string
  type: MemoryFileType
  parent?: string
  isNested?: boolean
  exists: boolean
  content: string
  description?: string
}

export type MemoryPanelData = {
  paths: Path
  canonicalProjectRoot: string
  files: MemoryFileInfo[]
  agents: Agent[]
  autoMemoryPath: string
  lastDreamAt: number
  autoMemoryEnabled: boolean
  autoDreamEnabled: boolean
}

export type MemoryPanelSource = {
  paths: Path
  canonicalProjectRoot: string
  globalConfig: Config
  projectConfig: Config
  agents: Agent[]
}
