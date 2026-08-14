import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { Box, Dialog, Link, Text } from "@anthropic/ink"
import React from "react"
import { MemoryFileSelector } from "./MemoryFileSelector"
import { editFileInEditor } from "./external"

export function MemoryPanel({ onDone }: { onDone: () => void }) {
  const handleSelectMemoryFile = async (memoryPath: string) => {
    try {
      await mkdir(path.dirname(memoryPath), { recursive: true })
      try {
        await writeFile(memoryPath, "", { encoding: "utf8", flag: "wx" })
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error
      }

      const result = editFileInEditor(memoryPath)
      if (result.error) throw new Error(result.error)
      onDone()
    } catch {
      onDone()
    }
  }

  return (
    <Dialog title="Memory" onCancel={onDone} color="remember">
      <Box flexDirection="column">
        <React.Suspense fallback={null}>
          <MemoryFileSelector onSelect={handleSelectMemoryFile} onCancel={onDone} />
        </React.Suspense>

        <Box marginTop={1}>
          <Text dimColor>
            Learn more: <Link url="https://code.claude.com/docs/en/memory" />
          </Text>
        </Box>
      </Box>
    </Dialog>
  )
}

function errorCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined
}
