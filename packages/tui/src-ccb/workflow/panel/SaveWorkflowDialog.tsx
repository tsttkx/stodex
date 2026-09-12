import React, { useEffect, useRef, useState } from "react"
import path from "node:path"
import { Box, Dialog, Text, useTerminalSize } from "@anthropic/ink"
import TextInput from "../../../src-ink/claude/TextInput"
import type { LocalJSXCommandOnDone } from "../../../src-claude/types/command-result"

export type WorkflowSaveDraft = {
  runId: string
  kind: "static" | "dynamic"
  name: string
  scope: "project" | "personal"
  pending?: Promise<string>
  error?: string
}

export type WorkflowSaveAdapter = {
  paths: () => Promise<{ home: string; config: string }>
  write: (input: Pick<WorkflowSaveDraft, "runId" | "kind" | "name" | "scope">) => Promise<string>
}

export function SaveWorkflowDialog({
  draft,
  adapter,
  onChange,
  onDone,
}: {
  draft: WorkflowSaveDraft
  adapter: WorkflowSaveAdapter
  onChange: (draft?: WorkflowSaveDraft) => void
  onDone: LocalJSXCommandOnDone
}) {
  const terminal = useTerminalSize()
  const [cursor, setCursor] = useState(draft.name.length)
  const [paths, setPaths] = useState<{ home: string; config: string }>()
  const [pathError, setPathError] = useState<string>()
  const loadPaths = useRef(adapter.paths).current
  const saving = useRef(false)
  const callbacks = useRef({ onChange, onDone })
  callbacks.current = { onChange, onDone }
  useEffect(() => {
    let cancelled = false
    void loadPaths()
      .then((value) => {
        if (!cancelled) setPaths(value)
      })
      .catch((error) => {
        if (!cancelled) setPathError(String(error))
      })
    return () => {
      cancelled = true
    }
  }, [loadPaths])
  useEffect(() => {
    if (!draft.pending) return
    let cancelled = false
    void draft.pending.then(
      (target) => {
        if (cancelled) return
        const label = draft.kind === "dynamic" ? "Dynamic workflow" : "Static workflow"
        const invocation =
          draft.kind === "dynamic"
            ? `/${draft.name} or workflow({name: ${JSON.stringify(draft.name)}})`
            : `/${draft.name}`
        callbacks.current.onDone(`${label} saved to ${target}. Invoke as ${invocation} in future sessions.`, {
          display: "system",
        })
      },
      (error) => {
        if (cancelled) return
        saving.current = false
        callbacks.current.onChange({
          ...draft,
          pending: undefined,
          error: error instanceof Error ? error.message : String(error),
        })
      },
    )
    return () => {
      cancelled = true
    }
  }, [draft.pending])
  const folder = draft.kind === "dynamic" ? "workflows" : "static-workflows"
  const filename = `${draft.name}.${draft.kind === "dynamic" ? "js" : "json"}`
  const flavor = paths?.config.includes("\\") ? path.win32 : path.posix
  const target = paths ? flavor.join(paths.config, folder, filename) : undefined
  const relative = paths && target ? flavor.relative(paths.home, target) : undefined
  const userPath =
    relative !== undefined &&
    relative !== ".." &&
    !relative.startsWith(`..${flavor.sep}`) &&
    !flavor.isAbsolute(relative)
      ? flavor.join("~", relative)
      : target
  const cancel = () => {
    if (!draft.pending && !saving.current) onChange()
  }
  return (
    <Dialog
      title={`Save ${draft.kind} workflow`}
      subtitle={`${draft.scope === "project" ? "Project" : "User"} scope · ${draft.scope === "project" ? `.stodex/${folder}/${filename}` : (userPath ?? "Loading…")}`}
      onCancel={cancel}
      isCancelActive={false}
      inputGuide={() => (
        <Text>{draft.pending ? "Saving…" : "Enter to save · Tab to toggle scope · Esc to cancel"}</Text>
      )}
    >
      <Box flexDirection="column" gap={1}>
        <Text>Save as:</Text>
        <Box>
          <Text>{"> "}</Text>
          <TextInput
            value={draft.name}
            onChange={(name) => onChange({ ...draft, name, error: undefined })}
            cursorOffset={cursor}
            onChangeCursorOffset={setCursor}
            columns={Math.max(1, terminal.columns - 8)}
            focus={!draft.pending}
            showCursor
            onCancel={cancel}
            onExit={cancel}
            onKeypress={(_input, key) => {
              if (!key.tab) return false
              onChange({ ...draft, scope: draft.scope === "project" ? "personal" : "project", error: undefined })
              return true
            }}
            onSubmit={(name) => {
              if (saving.current || draft.pending) return
              if (!name.trim()) {
                onChange({ ...draft, error: "Workflow name is required" })
                return
              }
              saving.current = true
              const input = { runId: draft.runId, kind: draft.kind, scope: draft.scope, name: name.trim() }
              const pending = Promise.resolve().then(() => adapter.write(input))
              // The draft survives permission-dialog remounts; attach an error handler before React effects run.
              void pending.catch(() => undefined)
              onChange({ ...input, pending })
            }}
          />
        </Box>
        {draft.error || pathError ? <Text color="error">{draft.error ?? pathError}</Text> : null}
      </Box>
    </Dialog>
  )
}
