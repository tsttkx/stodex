import type { ConfigV1 } from "../v1/config/config"
type Config = Pick<ConfigV1.Info, "autoMemoryEnabled" | "autoDreamEnabled" | "autoMemoryDirectory" | "instructions">
export type MemoryPathsInfo = { home: string; config: string; worktree: string; directory: string }
type Path = MemoryPathsInfo
type Agent = unknown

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

export type MemoryPanelData<P = Path, A = Agent[]> = {
  paths: P
  canonicalProjectRoot: string
  files: MemoryFileInfo[]
  agents: A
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
