import { Box, Byline, Dialog, KeyboardShortcutHint, Text, type KeyboardEvent, useKeybindings, useTerminalSize } from "@anthropic/ink"
import React, { Suspense, use, useDeferredValue, useEffect, useRef, useState } from "react"
import { formatFileSize } from "../../src-claude/utils/format"
import { truncateToWidth } from "../../src-claude/utils/truncate"
import { useElapsedTime } from "../useElapsedTime"
import type { LocalShellTask, ShellOutput } from "./types"

/** Claude Code components/tasks/ShellDetailDialog; only the task/output boundary is adapted. */
export function ShellDetailDialog({ shell, readOutput, onDone, onKillShell, onBack }: {
  shell: LocalShellTask
  readOutput: (shell: LocalShellTask, signal?: AbortSignal) => Promise<ShellOutput>
  onDone: () => void
  onKillShell?: () => void
  onBack?: () => void
}) {
  const { columns } = useTerminalSize()
  const elapsed = useElapsedTime(shell.startTime, shell.status === "running", 1000, 0, shell.endTime)
  const [initial] = useState(() => {
    const controller = new AbortController()
    return {
      controller,
      promise: readOutput(shell, controller.signal)
        .catch((error) => ({ content: controller.signal.aborted ? "" : String(error), bytesTotal: 0 })),
    }
  })
  const [outputPromise, setOutputPromise] = useState(initial.promise)
  const deferredOutputPromise = useDeferredValue(outputPromise)
  const firstRead = useRef(true)

  useEffect(() => {
    const controller = firstRead.current ? initial.controller : new AbortController()
    let pending = firstRead.current
    const refresh = () => {
      if (pending) return
      pending = true
      setOutputPromise(readOutput(shell, controller.signal)
        .catch((error) => ({ content: controller.signal.aborted ? "" : String(error), bytesTotal: 0 }))
        .finally(() => { pending = false }))
    }
    if (firstRead.current) {
      firstRead.current = false
      void initial.promise.finally(() => { pending = false })
    } else refresh()
    const timer = shell.status === "running" ? setInterval(refresh, 1000) : undefined
    return () => {
      clearInterval(timer)
      controller.abort()
    }
  }, [shell.id, shell.status, readOutput])

  useKeybindings({ "confirm:yes": onDone }, { context: "Confirmation" })
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === " ") {
      event.preventDefault()
      onDone()
      return
    }
    if (event.key === "left" && onBack) {
      event.preventDefault()
      onBack()
      return
    }
    if (event.key === "x" && shell.status === "running" && onKillShell) {
      event.preventDefault()
      onKillShell()
    }
  }
  const isMonitor = shell.kind === "monitor"
  return (
    <Box flexDirection="column" tabIndex={0} autoFocus onKeyDown={handleKeyDown}>
      <Dialog
        title={isMonitor ? "Monitor details" : "Shell details"}
        onCancel={onDone}
        color="background"
        inputGuide={(exitState) => exitState.pending ? <Text>Press {exitState.keyName} again to exit</Text> : (
          <Byline>
            {onBack && <KeyboardShortcutHint shortcut="←" action="go back" />}
            <KeyboardShortcutHint shortcut="Esc/Enter/Space" action="close" />
            {shell.status === "running" && onKillShell && <KeyboardShortcutHint shortcut="x" action="stop" />}
          </Byline>
        )}
      >
        <Box flexDirection="column">
          <Text><Text bold>Status:</Text>{" "}<Text color={shell.status === "running" ? "background" : shell.status === "completed" ? "success" : "error"}>
            {shell.status}{shell.exitCode !== undefined && ` (exit code: ${shell.exitCode})`}
          </Text></Text>
          <Text><Text bold>Runtime:</Text> {elapsed}</Text>
          <Text wrap="wrap"><Text bold>{isMonitor ? "Script:" : "Command:"}</Text> {truncateToWidth(shell.command, 280)}</Text>
        </Box>
        <Box flexDirection="column">
          <Text bold>Output:</Text>
          <Suspense fallback={<Text dimColor>Loading output…</Text>}>
            <ShellOutputContent outputPromise={deferredOutputPromise} columns={columns} />
          </Suspense>
        </Box>
      </Dialog>
    </Box>
  )
}

function ShellOutputContent({ outputPromise, columns }: { outputPromise: Promise<ShellOutput>; columns: number }) {
  const { content, bytesTotal } = use(outputPromise)
  if (!content) return <Text dimColor>No output available</Text>
  const starts: number[] = []
  let pos = content.length
  for (let i = 0; i < 10 && pos > 0; i++) {
    const prev = content.lastIndexOf("\n", pos - 1)
    starts.push(prev + 1)
    pos = prev
  }
  starts.reverse()
  const rendered: string[] = []
  for (let i = 0; i < starts.length; i++) {
    const line = content.slice(starts[i], i < starts.length - 1 ? starts[i + 1] - 1 : content.length)
    if (line) rendered.push(line)
  }
  return <>
    <Box borderStyle="round" paddingX={1} flexDirection="column" height={12} maxWidth={columns - 6}>
      {rendered.map((line, i) => <Text key={i} wrap="truncate-end">{line}</Text>)}
    </Box>
    <Text dimColor italic>{`Showing ${rendered.length} lines`}{bytesTotal > content.length ? ` of ${formatFileSize(bytesTotal)}` : ""}</Text>
  </>
}
