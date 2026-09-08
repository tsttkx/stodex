import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Box, Dialog, Text, useInput } from "@anthropic/ink"
import React, { useCallback, useState } from "react"
import TextInput from "../claude/TextInput"

type ActionKind = "list" | "create" | "store" | "fetch" | "entries" | "archive" | "about"
type Step =
  | { kind: "menu" }
  | { kind: "collect-store"; action: ActionKind }
  | { kind: "collect-key"; action: ActionKind; store: string }
  | { kind: "collect-value"; action: ActionKind; store: string; key: string }
  | { kind: "confirm-archive"; store: string }
  | { kind: "confirm-overwrite"; store: string; key: string; value: string }

const MENU: Array<{ kind: ActionKind; label: string; description: string }> = [
  { kind: "list", label: "List", description: "Show all stores" },
  { kind: "create", label: "Create", description: "Create a new memory store" },
  { kind: "store", label: "Store", description: "Write an entry: store name + key + value" },
  { kind: "fetch", label: "Fetch", description: "Read an entry by store name + key" },
  { kind: "entries", label: "Entries", description: "List entry keys in a store" },
  { kind: "archive", label: "Archive", description: "Archive a store (rename to *.archived)" },
  { kind: "about", label: "About", description: "Show command syntax" },
]

const ACTION_LABEL_COLUMN_WIDTH = 26

export function LocalMemoryPanel({ onDone, onRun }: { onDone: () => void; onRun: (command: string) => void }) {
  const [step, setStep] = useState<Step>({ kind: "menu" })
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [textValue, setTextValue] = useState("")
  const [cursorOffset, setCursorOffset] = useState(0)
  const [error, setError] = useState<string>()

  const transition = useCallback((next: Step) => {
    setStep(next)
    setTextValue("")
    setCursorOffset(0)
    setError(undefined)
  }, [])
  const run = useCallback((args: string) => {
    onDone()
    onRun(`/local-memory${args ? ` ${args}` : ""}`)
  }, [onDone, onRun])

  const runAction = useCallback((input: {
    action: ActionKind
    store?: string
    key?: string
    value?: string
    confirmedOverwrite?: boolean
  }) => {
    if (input.action === "list") return run("list")
    if (input.action === "about") return run("__about")
    if (!input.store) return setError("Internal: missing store")
    if (input.action === "create") return run(`create ${input.store}`)
    if (input.action === "entries") return run(`entries ${input.store}`)
    if (input.action === "archive") return run(`archive ${input.store}`)
    if (!input.key) return setError("Internal: missing key")
    if (input.action === "fetch") return run(`fetch ${input.store} ${input.key}`)
    if (input.value === undefined) return setError("Internal: missing value")
    if (!input.confirmedOverwrite && entryExists(input.store, input.key)) {
      transition({ kind: "confirm-overwrite", store: input.store, key: input.key, value: input.value })
      return
    }
    run(`store ${input.store} ${input.key} ${input.value}`)
  }, [run, transition])

  useInput((input, key, event) => {
    if (step.kind !== "menu") return
    if (key.upArrow) {
      event.stopImmediatePropagation()
      setSelectedIndex((index) => Math.max(0, index - 1))
      return
    }
    if (key.downArrow) {
      event.stopImmediatePropagation()
      setSelectedIndex((index) => Math.min(MENU.length - 1, index + 1))
      return
    }
    if (key.escape) {
      event.stopImmediatePropagation()
      onDone()
      return
    }
    if (key.return) {
      event.stopImmediatePropagation()
      const choice = MENU[selectedIndex]
      if (!choice) return
      if (choice.kind === "list" || choice.kind === "about") return runAction({ action: choice.kind })
      transition({ kind: "collect-store", action: choice.kind })
      return
    }
    const number = Number(input)
    if (Number.isInteger(number) && number >= 1 && number <= MENU.length) setSelectedIndex(number - 1)
  }, { isActive: step.kind === "menu" })

  useInput((input, key, event) => {
    if (step.kind !== "confirm-archive" && step.kind !== "confirm-overwrite") return
    if (key.escape || input.toLowerCase() === "n") {
      event.stopImmediatePropagation()
      transition({ kind: "menu" })
      return
    }
    if (key.return || input.toLowerCase() === "y") {
      event.stopImmediatePropagation()
      if (step.kind === "confirm-archive") return runAction({ action: "archive", store: step.store })
      runAction({ action: "store", store: step.store, key: step.key, value: step.value, confirmedOverwrite: true })
    }
  }, { isActive: step.kind === "confirm-archive" || step.kind === "confirm-overwrite" })

  useInput((_input, key, event) => {
    if (step.kind !== "collect-store" && step.kind !== "collect-key" && step.kind !== "collect-value") return
    if (!key.escape) return
    event.stopImmediatePropagation()
    if (step.kind === "collect-value") {
      transition({ kind: "collect-key", action: step.action, store: step.store })
      return
    }
    if (step.kind === "collect-key") {
      transition({ kind: "collect-store", action: step.action })
      return
    }
    transition({ kind: "menu" })
  }, { isActive: step.kind === "collect-store" || step.kind === "collect-key" || step.kind === "collect-value" })

  if (step.kind === "menu")
    return (
      <Dialog title="Local Memory" subtitle={`${MENU.length} actions`} onCancel={onDone} color="background" hideInputGuide>
        <Box flexDirection="column">
          {MENU.map((item, index) => (
            <Box key={item.kind} flexDirection="row">
              <Text>{`${index === selectedIndex ? "›" : " "} ${item.label}`.padEnd(ACTION_LABEL_COLUMN_WIDTH)}</Text>
              <Text dimColor>{item.description}</Text>
            </Box>
          ))}
          <Box marginTop={1}><Text dimColor>↑/↓ or 1-7 select · Enter run · Esc close</Text></Box>
        </Box>
      </Dialog>
    )

  if (step.kind === "confirm-archive")
    return (
      <Dialog title="Confirm Archive" onCancel={() => transition({ kind: "menu" })} color="warning" hideInputGuide>
        <Box flexDirection="column">
          <Text>Archive store "{step.store}"? This renames it to *.archived.</Text>
          <Box marginTop={1}><Text dimColor>y/Enter = archive · n/Esc = cancel</Text></Box>
        </Box>
      </Dialog>
    )

  if (step.kind === "confirm-overwrite")
    return (
      <Dialog title="Confirm Overwrite" onCancel={() => transition({ kind: "menu" })} color="warning" hideInputGuide>
        <Box flexDirection="column">
          <Text>Entry "{step.store}/{step.key}" already exists. Overwrite with new value ({step.value.length} chars)?</Text>
          <Box marginTop={1}><Text dimColor>y/Enter = overwrite · n/Esc = cancel</Text></Box>
        </Box>
      </Dialog>
    )

  const label = step.kind === "collect-store" ? "STORE NAME" : step.kind === "collect-key" ? "KEY NAME" : "VALUE"
  const placeholder = step.kind === "collect-store" ? "e.g. my-notes" : step.kind === "collect-key" ? "e.g. todo-2026-05-08" : "free text"
  const submit = (raw: string) => {
    const trimmed = raw.trim()
    if (step.kind === "collect-store") {
      if (!trimmed) return setError("Store name required")
      if (!validStore(trimmed)) return setError("Invalid store name (no /, \\, :, null byte, or leading dot; max 255 chars)")
      if (step.action === "archive") return transition({ kind: "confirm-archive", store: trimmed })
      if (step.action === "create" || step.action === "entries") return runAction({ action: step.action, store: trimmed })
      transition({ kind: "collect-key", action: step.action, store: trimmed })
      return
    }
    if (step.kind === "collect-key") {
      if (!trimmed) return setError("Key required")
      if (!validKey(trimmed)) return setError("Invalid key (allowed: letters/digits/._- only; no leading dot; not a Windows reserved name)")
      if (step.action === "fetch") return runAction({ action: "fetch", store: step.store, key: trimmed })
      transition({ kind: "collect-value", action: "store", store: step.store, key: trimmed })
      return
    }
    runAction({ action: "store", store: step.store, key: step.key, value: raw })
  }

  return (
    <Dialog title={`Local Memory · ${step.kind.replace("collect-", "").toUpperCase()}`} onCancel={() => transition({ kind: "menu" })} color="background" hideInputGuide>
      <Box flexDirection="column">
        <Text dimColor>{label}</Text>
        <Box>
          <Text>{"> "}</Text>
          <TextInput
            value={textValue}
            onChange={(value) => { setTextValue(value); setError(undefined) }}
            cursorOffset={cursorOffset}
            onChangeCursorOffset={setCursorOffset}
            onSubmit={submit}
            placeholder={placeholder}
            columns={70}
            showCursor
          />
        </Box>
        {error ? <Text color="warning">✗ {error}</Text> : null}
        <Box marginTop={1}><Text dimColor>Enter = next · Esc = back</Text></Box>
      </Box>
    </Dialog>
  )
}

function validStore(store: string) {
  return Boolean(store) && store.length <= 255 && !/[/\\:\0]/.test(store) && !store.startsWith(".") && path.basename(store) === store
}

function validKey(key: string) {
  if (!key || key.length > 128 || !/^[A-Za-z0-9._-]+$/.test(key) || key.startsWith(".")) return false
  return !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(key.split(".")[0]!)
}

function entryExists(store: string, key: string) {
  const root = process.env.STODEX_REMOTE_MEMORY_DIR ?? path.join(os.homedir(), ".stodex")
  return existsSync(path.join(root, "local-memory", store, `${key}.md`))
}
