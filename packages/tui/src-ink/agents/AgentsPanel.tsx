import { Box, Dialog, ScrollBox, Text, useInput, useTerminalSize } from "@anthropic/ink"
import type { ScrollBoxHandle } from "@anthropic/ink"
import type { Agent } from "@opencode-ai/sdk/v2"
import React, { use, useEffect, useMemo, useRef, useState } from "react"
import TextInput from "../claude/TextInput"
import { Picker } from "../picker"
import { SelectList } from "../select-list"
import { selectModel, useAppActions, useAppState } from "../state"
import type { ModelChoice } from "../state"

const LEGACY_PRIMARY_AGENTS = new Set(["main", "build"])
const STATIC_WORKFLOW_AGENTS = new Set(["intake", "architect", "scheduler", "worker", "reviewer"])

const DISPLAY_NAMES: Record<string, string> = {
  general: "general-purpose",
  compaction: "compact",
  title: "terminalTitleGenerator",
  summary: "summaryGenerator",
  explore: "Explore",
  plan: "Plan",
}

const BUILT_IN_ORDER = ["general", "compaction", "title", "summary", "explore", "plan"]
const STATIC_WORKFLOW_ORDER = ["intake", "architect", "scheduler", "worker", "reviewer"]
type AgentMemoryScope = "user" | "project" | "local"

type PanelMode =
  | { type: "list" }
  | { type: "menu"; name: string }
  | { type: "model"; name: string }
  | { type: "definition"; name: string }
  | { type: "create" }
  | { type: "saving"; title: string }

export function AgentsPanel({ onDone }: { onDone: () => void }) {
  const actions = useAppActions()
  const agents = useAppState((state) => state.agents).filter((agent) => !LEGACY_PRIMARY_AGENTS.has(agent.name))
  const models = useAppState((state) => state.models)
  const inherited = useAppState(selectModel)
  const [mode, setMode] = useState<PanelMode>({ type: "list" })
  const [notice, setNotice] = useState<string>()
  const selected = "name" in mode ? agents.find((agent) => agent.name === mode.name) : undefined

  if (mode.type === "saving") {
    return (
      <Dialog title={mode.title} onCancel={() => {}} hideInputGuide>
        <Text dimColor>Saving...</Text>
      </Dialog>
    )
  }

  if (mode.type === "create") {
    return (
      <CreateAgentPanel
        agents={agents}
        models={models}
        onCancel={() => setMode({ type: "list" })}
        onCreate={(input) => {
          setMode({ type: "saving", title: "Create new agent" })
          void actions.createAgent(input).then(
            () => {
              setNotice(`Created agent: ${input.name}`)
              setMode({ type: "menu", name: input.name })
            },
            (error) => {
              setNotice(errorText(error))
              setMode({ type: "list" })
            },
          )
        }}
      />
    )
  }

  if (mode.type === "model" && selected) {
    const current = selected.model ? `${selected.model.providerID}/${selected.model.modelID}` : "__inherit"
    return (
      <Picker
        title={`Edit model · ${displayName(selected)}`}
        placeholder="Search models..."
        initialQuery=""
        items={[
          {
            id: "__inherit",
            label: "Inherit current model",
            description: current === "__inherit" ? "Current" : inherited?.model.name,
          },
          ...models.map((model) => ({
            id: `${model.providerID}/${model.modelID}`,
            label: model.model.name,
            description: `${model.providerName}${current === `${model.providerID}/${model.modelID}` ? " · Current" : ""}`,
            keywords: `${model.providerID} ${model.modelID}`,
          })),
        ]}
        onCancel={() => setMode({ type: "menu", name: selected.name })}
        onSelect={(item) => {
          const model = models.find((candidate) => `${candidate.providerID}/${candidate.modelID}` === item.id)
          setMode({ type: "saving", title: displayName(selected) })
          void actions.setAgentModel(selected.name, item.id === "__inherit" ? undefined : model).then(
            () => {
              setNotice(`Updated model: ${displayName(selected)}`)
              setMode({ type: "menu", name: selected.name })
            },
            (error) => {
              setNotice(errorText(error))
              setMode({ type: "menu", name: selected.name })
            },
          )
        }}
      />
    )
  }

  if (mode.type === "definition" && selected) {
    return (
      <AgentDefinition
        agent={selected}
        model={modelLabel(selected, models, inherited)}
        onBack={() => setMode({ type: "menu", name: selected.name })}
      />
    )
  }

  if (mode.type === "menu" && selected) {
    return (
      <Dialog title={displayName(selected)} onCancel={() => setMode({ type: "list" })} hideInputGuide>
        <Box flexDirection="column">
          <Text>Current model: {modelLabel(selected, models, inherited)}</Text>
          {notice ? <Text dimColor>{notice}</Text> : null}
          <Box marginTop={1}>
            <SelectList
              numbered={false}
              items={[
                { value: "model", label: "Edit Model" },
                { value: "definition", label: "View Definition" },
                { value: "back", label: "Back" },
              ]}
              onCancel={() => setMode({ type: "list" })}
              onSelect={(value) => {
                if (value === "back") {
                  setMode({ type: "list" })
                  return
                }
                setMode({ type: value, name: selected.name })
              }}
            />
          </Box>
        </Box>
      </Dialog>
    )
  }

  return (
    <AgentList
      agents={agents}
      models={models}
      inherited={inherited}
      notice={notice}
      onCancel={onDone}
      onCreate={() => setMode({ type: "create" })}
      onSelect={(agent) => setMode({ type: "menu", name: agent.name })}
    />
  )
}

function AgentList({
  agents,
  models,
  inherited,
  notice,
  onCancel,
  onCreate,
  onSelect,
}: {
  agents: Agent[]
  models: ModelChoice[]
  inherited?: ModelChoice
  notice?: string
  onCancel: () => void
  onCreate: () => void
  onSelect: (agent: Agent) => void
}) {
  const { columns, rows } = useTerminalSize()
  const scrollRef = useRef<ScrollBoxHandle>(null)
  const custom = useMemo(
    () =>
      agents.filter((agent) => agent.native !== true).toSorted((left, right) => left.name.localeCompare(right.name)),
    [agents],
  )
  const builtIn = useMemo(
    () =>
      agents
        .filter((agent) => agent.native === true && !STATIC_WORKFLOW_AGENTS.has(agent.name))
        .toSorted((left, right) => {
          const leftIndex = BUILT_IN_ORDER.indexOf(left.name)
          const rightIndex = BUILT_IN_ORDER.indexOf(right.name)
          if (leftIndex === -1 && rightIndex === -1) return displayName(left).localeCompare(displayName(right))
          if (leftIndex === -1) return 1
          if (rightIndex === -1) return -1
          return leftIndex - rightIndex
        }),
    [agents],
  )
  const staticWorkflow = useMemo(
    () =>
      agents
        .filter((agent) => STATIC_WORKFLOW_AGENTS.has(agent.name))
        .toSorted(
          (left, right) => STATIC_WORKFLOW_ORDER.indexOf(left.name) - STATIC_WORKFLOW_ORDER.indexOf(right.name),
        ),
    [agents],
  )
  const choices = useMemo(
    () => [undefined, ...custom, ...builtIn, ...staticWorkflow],
    [builtIn, custom, staticWorkflow],
  )
  const [selected, setSelected] = useState(0)
  useEffect(() => setSelected((index) => Math.min(index, choices.length - 1)), [choices.length])
  useInput((_input, key, event) => {
    if (key.escape) {
      event.stopImmediatePropagation()
      onCancel()
      return
    }
    if (key.upArrow) {
      event.stopImmediatePropagation()
      if (selected <= 0) scrollRef.current?.scrollTo(scrollRef.current.getScrollHeight())
      if (selected > 0) scrollRef.current?.scrollBy(-1)
      setSelected((index) => (index <= 0 ? choices.length - 1 : index - 1))
      return
    }
    if (key.downArrow) {
      event.stopImmediatePropagation()
      if (selected >= choices.length - 1) scrollRef.current?.scrollTo(0)
      if (selected < choices.length - 1) scrollRef.current?.scrollBy(1)
      setSelected((index) => (index >= choices.length - 1 ? 0 : index + 1))
      return
    }
    if (!key.return) return
    event.stopImmediatePropagation()
    const choice = choices[selected]
    if (!choice) {
      onCreate()
      return
    }
    onSelect(choice)
  })

  const nameWidth = Math.max(18, Math.min(30, columns - 42))
  const row = (agent: Agent, index: number) => {
    const focused = selected === index
    return (
      <Box key={agent.name} flexDirection="row" paddingLeft={2} overflow="hidden">
        <Text color={focused ? "suggestion" : undefined}>{focused ? "❯ " : "  "}</Text>
        <Box width={nameWidth} flexShrink={0} overflow="hidden">
          <Text color={focused ? "suggestion" : undefined} wrap="truncate">
            {displayName(agent)}
          </Text>
        </Box>
        <Text dimColor={!focused} color={focused ? "suggestion" : undefined} wrap="truncate">
          {modelLabel(agent, models, inherited)}
        </Text>
      </Box>
    )
  }

  return (
    <Dialog
      title="Agents"
      subtitle={custom.length === 0 ? "No agents found" : `${custom.length} agent${custom.length === 1 ? "" : "s"}`}
      onCancel={onCancel}
      hideInputGuide
    >
      <ScrollBox ref={scrollRef} height={Math.max(8, rows - 8)} flexDirection="column">
        <Box>
          <Text color={selected === 0 ? "suggestion" : undefined}>{selected === 0 ? "❯ " : "  "}</Text>
          <Text color={selected === 0 ? "suggestion" : undefined}>Create new agent</Text>
        </Box>
        {notice ? (
          <Box marginTop={1}>
            <Text dimColor>{notice}</Text>
          </Box>
        ) : null}
        {custom.length === 0 ? (
          <Box marginTop={1} paddingLeft={2} flexDirection="column">
            <Text dimColor>
              No agents found. Create specialized subagents that Stodex can delegate to. Each subagent has its own
              context window, custom system prompt, and specific tools. Try creating: Code Reviewer, Code Simplifier,
              Security Reviewer, Tech Lead, or UX Reviewer.
            </Text>
          </Box>
        ) : (
          <Box marginTop={1} flexDirection="column">
            <Text bold dimColor>
              {" "}
              Project agents (current directory · Enter to edit model)
            </Text>
            {custom.map((agent, index) => row(agent, index + 1))}
          </Box>
        )}
        {builtIn.length > 0 ? (
          <Box marginTop={1} flexDirection="column">
            <Text bold dimColor>
              {" "}
              Built-in agents (always available · Enter to edit model)
            </Text>
            {builtIn.map((agent, index) => row(agent, custom.length + index + 1))}
          </Box>
        ) : null}
        {staticWorkflow.length > 0 ? (
          <Box marginTop={1} flexDirection="column">
            <Text bold dimColor>
              {" "}
              Static Workflow agents (Static only · Enter to edit model)
            </Text>
            {staticWorkflow.map((agent, index) => row(agent, custom.length + builtIn.length + index + 1))}
          </Box>
        ) : null}
      </ScrollBox>
    </Dialog>
  )
}

function AgentDefinition({ agent, model, onBack }: { agent: Agent; model: string; onBack: () => void }) {
  const { rows } = useTerminalSize()
  const scrollRef = useRef<ScrollBoxHandle>(null)
  useInput((_input, key, event) => {
    if (key.return || key.escape) {
      event.stopImmediatePropagation()
      onBack()
      return
    }
    const amount = key.pageUp ? -10 : key.pageDown ? 10 : key.upArrow ? -1 : key.downArrow ? 1 : undefined
    if (amount === undefined) return
    event.stopImmediatePropagation()
    scrollRef.current?.scrollBy(amount)
  })
  return (
    <Dialog title={displayName(agent)} onCancel={onBack} hideInputGuide>
      <ScrollBox ref={scrollRef} height={Math.max(7, Math.min(18, rows - 10))} flexDirection="column">
        <Box flexDirection="column" gap={1}>
          <Box flexDirection="column">
            <Text bold>Description</Text>
            <Text>{agent.description ?? "No description provided."}</Text>
          </Box>
          <Text>
            <Text bold>Model:</Text> {model}
          </Text>
          <Box flexDirection="column">
            <Text bold>System prompt</Text>
            <Text>{agent.prompt ?? "Uses the standard Stodex system prompt."}</Text>
          </Box>
          {agent.memory ? (
            <Text>
              <Text bold>Memory:</Text> {memoryScopeDisplay(agent.memory)}
            </Text>
          ) : null}
        </Box>
      </ScrollBox>
      <Text dimColor>↑/↓ to scroll · Enter/Esc to go back</Text>
    </Dialog>
  )
}

function CreateAgentPanel({
  agents,
  models,
  onCancel,
  onCreate,
}: {
  agents: Agent[]
  models: ModelChoice[]
  onCancel: () => void
  onCreate: (input: {
    name: string
    description: string
    prompt: string
    model?: ModelChoice
    memory?: AgentMemoryScope
  }) => void
}) {
  const actions = useAppActions()
  const memorySettings = use(actions.getMemoryPanelData())
  const { columns } = useTerminalSize()
  const [step, setStep] = useState<"name" | "description" | "prompt" | "model" | "memory">("name")
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [prompt, setPrompt] = useState("")
  const [model, setModel] = useState<ModelChoice>()
  const [cursorOffset, setCursorOffset] = useState(0)
  const [error, setError] = useState<string>()

  if (step === "model") {
    return (
      <Picker
        title="Create new agent · Model"
        placeholder="Search models..."
        items={[
          { id: "__inherit", label: "Inherit current model", description: "Recommended" },
          ...models.map((model) => ({
            id: `${model.providerID}/${model.modelID}`,
            label: model.model.name,
            description: model.providerName,
            keywords: `${model.providerID} ${model.modelID}`,
          })),
        ]}
        onCancel={() => setStep("prompt")}
        onSelect={(item) => {
          const selected = models.find((candidate) => `${candidate.providerID}/${candidate.modelID}` === item.id)
          if (!memorySettings.autoMemoryEnabled) {
            onCreate({ name, description, prompt, model: selected })
            return
          }
          setModel(selected)
          setStep("memory")
        }}
      />
    )
  }

  if (step === "memory") {
    return (
      <Dialog
        title="Create new agent"
        subtitle="Configure agent memory"
        onCancel={() => setStep("model")}
        hideInputGuide
      >
        <Box flexDirection="column">
          <SelectList
            numbered={false}
            items={[
              { value: "project", label: "Project scope (.stodex/agent-memory/) (Recommended)" },
              { value: "none", label: "None (no persistent memory)" },
              { value: "user", label: "User scope (~/.stodex/agent-memory/)" },
              { value: "local", label: "Local scope (.stodex/agent-memory-local/)" },
            ]}
            onCancel={() => setStep("model")}
            onSelect={(value) =>
              onCreate({
                name,
                description,
                prompt,
                model,
                memory: value === "none" ? undefined : value,
              })
            }
          />
          <Box marginTop={1}>
            <Text dimColor>↑/↓ navigate · Enter select · Esc go back</Text>
          </Box>
        </Box>
      </Dialog>
    )
  }

  const labels = {
    name: "Agent name",
    description: "When should Stodex use this agent?",
    prompt: "System prompt",
  }
  const values = { name, description, prompt }
  const setValue = { name: setName, description: setDescription, prompt: setPrompt }
  return (
    <Dialog title="Create new agent" subtitle={labels[step]} onCancel={onCancel} hideInputGuide isCancelActive={false}>
      <Box flexDirection="column">
        <Box borderStyle="round" borderColor={error ? "error" : "inactive"} paddingX={1}>
          <TextInput
            value={values[step]}
            onChange={(value) => {
              setError(undefined)
              setValue[step](value)
            }}
            onSubmit={(value) => {
              const clean = value.trim()
              if (!clean) {
                setError(`${labels[step]} is required.`)
                return
              }
              if (step === "name") {
                if (!/^[a-zA-Z0-9_-]+$/.test(clean)) {
                  setError("Use letters, numbers, hyphens, or underscores.")
                  return
                }
                if (agents.some((agent) => agent.name.toLowerCase() === clean.toLowerCase())) {
                  setError("An agent with this name already exists.")
                  return
                }
                setName(clean)
                setStep("description")
              }
              if (step === "description") {
                setDescription(clean)
                setStep("prompt")
              }
              if (step === "prompt") {
                setPrompt(clean)
                setStep("model")
              }
              setCursorOffset(0)
            }}
            onCancel={onCancel}
            onExit={onCancel}
            focus
            showCursor
            multiline={step === "prompt"}
            columns={Math.max(12, columns - 8)}
            maxVisibleLines={step === "prompt" ? 8 : 3}
            cursorOffset={Math.min(cursorOffset, values[step].length)}
            onChangeCursorOffset={setCursorOffset}
            placeholder={step === "name" ? "code-reviewer" : undefined}
          />
        </Box>
        {error ? <Text color="error">{error}</Text> : null}
        <Box marginTop={1}>
          <Text dimColor>Enter to continue · Esc to cancel</Text>
        </Box>
      </Box>
    </Dialog>
  )
}

function displayName(agent: Agent) {
  return Object.hasOwn(DISPLAY_NAMES, agent.name) ? DISPLAY_NAMES[agent.name] : agent.name
}

function modelLabel(agent: Agent, models: ModelChoice[], inherited?: ModelChoice) {
  if (!agent.model) return `${inherited?.model.name ?? "default"} (inherit)`
  return (
    models.find((model) => model.providerID === agent.model?.providerID && model.modelID === agent.model.modelID)?.model
      .name ?? `${agent.model.providerID}/${agent.model.modelID}`
  )
}

function memoryScopeDisplay(memory: AgentMemoryScope) {
  if (memory === "user") return "User (~/.stodex/agent-memory/)"
  if (memory === "project") return "Project (.stodex/agent-memory/)"
  return "Local (.stodex/agent-memory-local/)"
}

function errorText(error: unknown) {
  if (error instanceof Error) return error.message
  return String(error)
}
