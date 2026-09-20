import { Box, Byline, Dialog, KeyboardShortcutHint, Text, stringWidth, useInput, useTerminalFocus } from "@anthropic/ink"
import figures from "figures"
import React, { useEffect, useRef, useState } from "react"
import TextInput from "./claude/TextInput"
import { Select } from "./claude/CustomSelect"
import { claudeAddDirectoryOptions, getClaudeDirectoryCompletions } from "./claude-add-dir"

type AddDirectoryResult = { absolute: string; saved: boolean; saveError?: string }

export function ClaudeAddDirPanel({
  directory,
  directoryPath,
  onValidate,
  onAdd,
  onDone,
}: {
  directory: string
  directoryPath?: string
  onValidate: (directory: string) => Promise<string>
  onAdd: (directory: string, remember?: boolean) => Promise<AddDirectoryResult>
  onDone: (message: string) => void
}) {
  const [value, setValue] = useState(directoryPath ?? "")
  const [validatedPath, setValidatedPath] = useState<string>(directoryPath ?? "")
  const [error, setError] = useState<string>()
  const busy = useRef(false)
  const generation = useRef(0)
  const [suggestions, setSuggestions] = useState<Awaited<ReturnType<typeof getClaudeDirectoryCompletions>>>([])
  const [selectedSuggestion, setSelectedSuggestion] = useState(0)
  const terminalFocus = useTerminalFocus()

  useEffect(() => {
    generation.current++
    setValue(directoryPath ?? "")
    setValidatedPath(directoryPath ?? "")
    setError(undefined)
    busy.current = false
    return () => { generation.current++ }
  }, [directoryPath])

  useEffect(() => {
    let cancelled = false
    setSuggestions([])
    setSelectedSuggestion(0)
    const timeout = setTimeout(() => {
      void getClaudeDirectoryCompletions(value, directory).then((items) => {
        if (cancelled) return
        setSuggestions(items)
        setSelectedSuggestion(0)
      })
    }, 100)
    return () => {
      cancelled = true
      clearTimeout(timeout)
    }
  }, [directory, value])

  useInput((input, key, event) => {
    if (!key.escape) return
    event.stopImmediatePropagation()
    onDone(validatedPath ? `Did not add ${validatedPath} as a working directory.` : "Did not add a working directory.")
  }, { isActive: true })

  const validate = (next: string) => {
    if (busy.current) return
    if (!next.trim()) {
      setError("Please provide a directory path.")
      return
    }
    busy.current = true
    const current = generation.current
    void onValidate(next).then((absolute) => {
      if (current !== generation.current) return
      setValidatedPath(absolute)
      busy.current = false
    }).catch((reason) => {
      if (current !== generation.current) return
      busy.current = false
      setError(reason instanceof Error ? reason.message : String(reason))
    })
  }

  useInput((input, key, event) => {
    if (validatedPath || suggestions.length === 0) return
    if (input === "\t") {
      event.stopImmediatePropagation()
      const suggestion = suggestions[selectedSuggestion]
      if (suggestion) setValue(`${suggestion.id}/`)
      return
    }
    if (key.return) {
      event.stopImmediatePropagation()
      const suggestion = suggestions[selectedSuggestion]
      if (suggestion) validate(`${suggestion.id}/`)
      return
    }
    if (key.upArrow || input === "\x10") {
      event.stopImmediatePropagation()
      setSelectedSuggestion((current) => current <= 0 ? suggestions.length - 1 : current - 1)
      return
    }
    if (key.downArrow || input === "\x0e") {
      event.stopImmediatePropagation()
      setSelectedSuggestion((current) => current >= suggestions.length - 1 ? 0 : current + 1)
    }
  })

  if (validatedPath.length > 0) {
    return (
      <Dialog title="Add directory to workspace" onCancel={() => onDone(`Did not add ${validatedPath} as a working directory.`)} color="permission" isCancelActive={false}>
        <Box flexDirection="column" gap={1}>
          <Box flexDirection="column" paddingX={2} gap={1}>
          <Text color="permission">{validatedPath}</Text>
          <Text dimColor>Stodex will be able to read files in this directory and make edits when auto-accept edits is on.</Text>
          </Box>
          <Select
            options={claudeAddDirectoryOptions.map((item) => ({ value: item.id, label: item.label }))}
            onChange={(value) => {
              if (busy.current) return
              if (value === "no") {
                onDone(`Did not add ${validatedPath} as a working directory.`)
                return
              }
              busy.current = true
              const current = generation.current
              void onAdd(validatedPath, value === "yes-remember").then((result) => {
                if (current !== generation.current) return
                if (result.saved) {
                  onDone(`Added ${result.absolute} as a working directory and saved to local settings · /permissions to manage`)
                  return
                }
                if (result.saveError) {
                  onDone(`Added ${result.absolute} as a working directory. Failed to save to local settings: ${result.saveError} · /permissions to manage`)
                  return
                }
                onDone(`Added ${result.absolute} as a working directory for this session · /permissions to manage`)
              }).catch((reason) => {
                if (current !== generation.current) return
                busy.current = false
                setError(reason instanceof Error ? reason.message : String(reason))
              })
            }}
            onCancel={() => onDone(`Did not add ${validatedPath} as a working directory.`)}
          />
          {error ? <Text color="error">{error}</Text> : null}
        </Box>
      </Dialog>
    )
  }

  return (
    <Box flexDirection="column" tabIndex={0} autoFocus>
      <Dialog
        title="Add directory to workspace"
        onCancel={() => onDone("Did not add a working directory.")}
        color="permission"
        isCancelActive={false}
        inputGuide={() => (
          <Byline>
            <KeyboardShortcutHint shortcut="Tab" action="complete" />
            <KeyboardShortcutHint shortcut="Enter" action="add" />
            <KeyboardShortcutHint shortcut="Esc" action="cancel" />
          </Byline>
        )}
      >
        <Box flexDirection="column" gap={1} marginX={2}>
          <Text dimColor>Stodex will be able to read files in this directory and make edits when auto-accept edits is on.</Text>
          <Box flexDirection="column">
            <Text>Enter the path to the directory:</Text>
            <Box borderDimColor borderStyle="round" marginY={1} paddingLeft={1} minHeight={3}>
              {value.length === 0 ? (
                <Text>
                  <Text inverse={terminalFocus} dimColor={!terminalFocus}>D</Text>
                  <Text dimColor>{`irectory path${figures.ellipsis}`}</Text>
                </Text>
              ) : null}
              <TextInput
                value={value}
                onChange={(next) => { setValue(next); setError(undefined) }}
                onSubmit={() => validate(value)}
                showCursor={value.length > 0}
                columns={80}
                cursorOffset={value.length}
                onChangeCursorOffset={() => {}}
              />
            </Box>
            {suggestions.length > 0 ? (
              <Box marginBottom={1} flexDirection="column">
                {suggestions.slice(Math.max(0, selectedSuggestion - 2), selectedSuggestion + 4).map((suggestion) => {
                  const selected = suggestion.id === suggestions[selectedSuggestion]?.id
                  const width = Math.max(...suggestions.map((item) => stringWidth(item.displayText))) + 5
                  return (
                    <Text key={suggestion.id} color={selected ? "suggestion" : undefined} dimColor={!selected}>
                      {suggestion.displayText}{" ".repeat(Math.max(0, width - stringWidth(suggestion.displayText)))}{suggestion.description}
                    </Text>
                  )
                })}
              </Box>
            ) : null}
            {error ? <Text color="error">{error}</Text> : null}
          </Box>
        </Box>
      </Dialog>
    </Box>
  )
}
