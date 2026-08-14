import os from "node:os"
import path from "node:path"
import { Box, Text } from "@anthropic/ink"
import React from "react"

export function getRelativeMemoryPath(memoryPath: string) {
  const homeDir = os.homedir()
  const cwd = process.cwd()
  const relativeToHome = memoryPath.startsWith(homeDir) ? `~${memoryPath.slice(homeDir.length)}` : null
  const relativeToCwd = memoryPath.startsWith(cwd) ? `./${path.relative(cwd, memoryPath)}` : null
  if (relativeToHome && relativeToCwd) return relativeToHome.length <= relativeToCwd.length ? relativeToHome : relativeToCwd
  return relativeToHome || relativeToCwd || memoryPath
}

export function MemoryUpdateNotification({ memoryPath }: { memoryPath: string }) {
  return (
    <Box flexDirection="column" flexGrow={1}>
      <Text color="text">Memory updated in {getRelativeMemoryPath(memoryPath)} · /memory to edit</Text>
    </Box>
  )
}
