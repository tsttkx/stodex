import { Box, Dialog, Link, Text, setClipboard, useInput, useTerminalSize } from "@anthropic/ink"
import type { Provider, ProviderAuthAuthorization, ProviderAuthMethod } from "@opencode-ai/sdk/v2"
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import TextInput from "../ccb/TextInput"
import { Picker } from "../picker"
import { useAppActions, useAppState } from "../state"
import type { ProviderConnectData } from "../state"

const PROVIDER_PRIORITY: Record<string, number> = {
  opencode: 0,
  "opencode-go": 1,
  openai: 2,
  "github-copilot": 3,
  anthropic: 4,
  google: 5,
}

const CUSTOM_PROVIDER_OPTION_VALUE = "__opencode_custom_provider__"
const CUSTOM_PROVIDER_ID = /^[a-z0-9][a-z0-9-_]*$/

type ProviderOptionBase = {
  title: string
  value: string
  description?: string
  category: string
}

type ProviderOption =
  | (ProviderOptionBase & {
      type: "provider"
      providerID: string
    })
  | (ProviderOptionBase & {
      type: "custom"
    })

export function providerOptions(list: { id: string; name: string }[]): ProviderOption[] {
  return [
    ...list
      .toSorted(
        (left, right) =>
          (PROVIDER_PRIORITY[left.id] ?? 99) - (PROVIDER_PRIORITY[right.id] ?? 99) ||
          left.name.toLowerCase().localeCompare(right.name.toLowerCase()) ||
          left.id.localeCompare(right.id),
      )
      .map((provider) => ({
        type: "provider" as const,
        title: provider.name,
        value: provider.id,
        providerID: provider.id,
        description: {
          opencode: "(Recommended)",
          anthropic: "(API key)",
          openai: "(ChatGPT Plus/Pro or API key)",
          "opencode-go": "Low cost subscription for everyone",
        }[provider.id],
        category: provider.id in PROVIDER_PRIORITY ? "Popular" : "Providers",
      })),
    {
      type: "custom",
      title: "Other",
      value: CUSTOM_PROVIDER_OPTION_VALUE,
      description: "Custom provider",
      category: "Providers",
    },
  ]
}

export function normalizeCustomProviderID(value: string) {
  const providerID = value.trim().replace(/^@ai-sdk\//, "")
  if (!CUSTOM_PROVIDER_ID.test(providerID)) return
  return providerID
}

type ProviderPrompt = NonNullable<ProviderAuthMethod["prompts"]>[number]

type ConnectFlow = {
  providerID: string
  title: string
  method: ProviderAuthMethod
  methodIndex: number
  inputs: Record<string, string>
  nextPromptIndex: number
  custom?: boolean
}

type Step =
  | { kind: "providers" }
  | { kind: "custom" }
  | { kind: "methods"; providerID: string; title: string; methods: ProviderAuthMethod[] }
  | { kind: "prompt-text"; flow: ConnectFlow; prompt: Extract<ProviderPrompt, { type: "text" }> }
  | { kind: "prompt-select"; flow: ConnectFlow; prompt: Extract<ProviderPrompt, { type: "select" }> }
  | { kind: "api-key"; flow: ConnectFlow }
  | { kind: "loading"; title: string; message: string }
  | { kind: "oauth-code"; flow: ConnectFlow; authorization: ProviderAuthAuthorization }
  | { kind: "oauth-auto"; flow: ConnectFlow; authorization: ProviderAuthAuthorization }
  | { kind: "models"; providerID: string }
  | { kind: "message"; title: string; message: string }

export function ConnectPanel({ onDone }: { onDone: () => void }) {
  const actions = useAppActions()
  const models = useAppState((state) => state.models)
  const [data, setData] = useState<ProviderConnectData>()
  const [step, setStep] = useState<Step>({ kind: "providers" })
  const [error, setError] = useState<string>()
  const operation = useRef(0)

  const finish = useCallback(() => {
    operation.current++
    onDone()
  }, [onDone])

  useEffect(() => {
    const id = ++operation.current
    void actions
      .loadProviderConnectData()
      .then((result) => {
        if (operation.current !== id) return
        setData(result)
      })
      .catch((cause) => {
        if (operation.current !== id) return
        setError(errorMessage(cause))
      })
    return () => {
      if (operation.current === id) operation.current++
    }
  }, [actions])

  useEffect(() => {
    if (step.kind !== "oauth-auto") return
    const id = ++operation.current
    void actions
      .completeProviderOauth(step.flow.providerID, step.flow.methodIndex)
      .then((providers) => {
        if (operation.current !== id) return
        afterConnected(step.flow, providers)
      })
      .catch((cause) => {
        if (operation.current !== id) return
        setStep({ kind: "message", title: "Connection failed", message: oauthError(cause) })
      })
    return () => {
      if (operation.current === id) operation.current++
    }
  }, [actions, step])

  function move(next: Step) {
    setError(undefined)
    setStep(next)
  }

  function selectProvider(providerID: string, title: string) {
    if (!data) return
    if (data.console.consoleManagedProviders.includes(providerID)) return
    const methods = data.auth[providerID]?.length
      ? data.auth[providerID]
      : [{ type: "api" as const, label: "API key" }]
    if (methods.length > 1) {
      move({ kind: "methods", providerID, title, methods })
      return
    }
    beginMethod(providerID, title, methods[0]!, 0)
  }

  function beginMethod(
    providerID: string,
    title: string,
    method: ProviderAuthMethod,
    methodIndex: number,
    custom?: boolean,
  ) {
    advancePrompts({ providerID, title, method, methodIndex, inputs: {}, nextPromptIndex: 0, custom })
  }

  function advancePrompts(flow: ConnectFlow) {
    const prompts = flow.method.prompts ?? []
    const index = prompts.findIndex((prompt, index) => index >= flow.nextPromptIndex && shouldAsk(prompt, flow.inputs))
    if (index >= 0) {
      const prompt = prompts[index]!
      const next = { ...flow, nextPromptIndex: index + 1 }
      if (prompt.type === "select") {
        move({ kind: "prompt-select", flow: next, prompt })
        return
      }
      move({ kind: "prompt-text", flow: next, prompt })
      return
    }
    if (flow.method.type === "api") {
      move({ kind: "api-key", flow })
      return
    }
    beginOauth(flow)
  }

  function answerPrompt(flow: ConnectFlow, key: string, value: string) {
    advancePrompts({ ...flow, inputs: { ...flow.inputs, [key]: value } })
  }

  function beginOauth(flow: ConnectFlow) {
    move({ kind: "loading", title: flow.title, message: "Starting authorization..." })
    const id = ++operation.current
    void actions
      .authorizeProviderOauth(
        flow.providerID,
        flow.methodIndex,
        Object.keys(flow.inputs).length > 0 ? flow.inputs : undefined,
      )
      .then((authorization) => {
        if (operation.current !== id) return
        if (!authorization) {
          setStep({
            kind: "message",
            title: "Connection failed",
            message: "The provider did not return authorization details.",
          })
          return
        }
        move({ kind: authorization.method === "auto" ? "oauth-auto" : "oauth-code", flow, authorization })
      })
      .catch((cause) => {
        if (operation.current !== id) return
        setStep({ kind: "message", title: "Connection failed", message: oauthError(cause) })
      })
  }

  function submitApiKey(flow: ConnectFlow, key: string) {
    if (!key.trim()) {
      setError("API key is required.")
      return
    }
    const previous: Step = { kind: "api-key", flow }
    move({ kind: "loading", title: flow.title, message: "Saving credentials..." })
    const id = ++operation.current
    void actions
      .connectProviderApiKey(
        flow.providerID,
        key,
        Object.keys(flow.inputs).length > 0 ? flow.inputs : undefined,
      )
      .then((providers) => {
        if (operation.current !== id) return
        afterConnected(flow, providers)
      })
      .catch((cause) => {
        if (operation.current !== id) return
        setStep(previous)
        setError(errorMessage(cause))
      })
  }

  function submitOauthCode(flow: ConnectFlow, authorization: ProviderAuthAuthorization, code: string) {
    const previous: Step = { kind: "oauth-code", flow, authorization }
    move({ kind: "loading", title: flow.title, message: "Completing authorization..." })
    const id = ++operation.current
    void actions
      .completeProviderOauth(flow.providerID, flow.methodIndex, code)
      .then((providers) => {
        if (operation.current !== id) return
        afterConnected(flow, providers)
      })
      .catch((cause) => {
        if (operation.current !== id) return
        setStep(previous)
        setError(oauthError(cause))
      })
  }

  function afterConnected(flow: ConnectFlow, providers: Provider[]) {
    if (flow.custom && !providers.some((provider) => provider.id === flow.providerID)) {
      move({
        kind: "message",
        title: "Credential saved",
        message: `Saved credential for ${flow.providerID}. Configure it in opencode.json to use it.`,
      })
      return
    }
    move({ kind: "models", providerID: flow.providerID })
  }

  if (!data) {
    return (
      <MessageDialog
        title={error ? "Unable to load providers" : "Connect a provider"}
        message={error ?? "Loading providers..."}
        onDone={finish}
      />
    )
  }

  if (step.kind === "providers") {
    const connected = new Set(data.connected)
    const managed = new Set(data.console.consoleManagedProviders)
    const options = providerOptions(data.providers)
    return (
      <Picker
        title="Connect a provider"
        placeholder="Search providers..."
        items={options.map((option) => ({
          id: option.value,
          label: option.title,
          description: [
            option.description,
            option.type === "provider" && connected.has(option.providerID) ? "Connected" : undefined,
            option.type === "provider" && managed.has(option.providerID)
              ? data.console.activeOrgName ?? "Managed by OpenCode Console"
              : undefined,
          ]
            .filter((value): value is string => Boolean(value))
            .join(" · ") || undefined,
          keywords: option.type === "provider" ? `${option.providerID} ${option.category}` : option.category,
        }))}
        onCancel={finish}
        onSelect={(item) => {
          const option = options.find((candidate) => candidate.value === item.id)
          if (!option) return
          if (option.type === "custom") {
            move({ kind: "custom" })
            return
          }
          selectProvider(option.providerID, option.title)
        }}
      />
    )
  }

  if (step.kind === "custom") {
    return (
      <ConnectInput
        key="custom-provider"
        title="Other"
        subtitle="This only stores a credential. Configure the provider in opencode.json to use it."
        placeholder="Provider id"
        error={error}
        onCancel={finish}
        onSubmit={(value) => {
          const providerID = normalizeCustomProviderID(value)
          if (!providerID) {
            setError(
              "Provider ids must start with a lowercase letter or number and only use lowercase letters, numbers, hyphens, and underscores.",
            )
            return
          }
          beginMethod(providerID, "API key", { type: "api", label: "API key" }, 0, true)
        }}
      />
    )
  }

  if (step.kind === "methods") {
    return (
      <Picker
        title="Select auth method"
        items={step.methods.map((method, index) => ({ id: String(index), label: method.label }))}
        onCancel={finish}
        onSelect={(item) => {
          const methodIndex = Number(item.id)
          const method = step.methods[methodIndex]
          if (method) beginMethod(step.providerID, step.title, method, methodIndex)
        }}
      />
    )
  }

  if (step.kind === "prompt-select") {
    return (
      <Picker
        title={step.prompt.message}
        items={step.prompt.options.map((option) => ({
          id: option.value,
          label: option.label,
          description: option.hint,
        }))}
        onCancel={finish}
        onSelect={(item) => answerPrompt(step.flow, step.prompt.key, item.id)}
      />
    )
  }

  if (step.kind === "prompt-text") {
    return (
      <ConnectInput
        key={`prompt:${step.flow.providerID}:${step.prompt.key}`}
        title={step.prompt.message}
        placeholder={step.prompt.placeholder}
        onCancel={finish}
        onSubmit={(value) => answerPrompt(step.flow, step.prompt.key, value)}
      />
    )
  }

  if (step.kind === "api-key") {
    return (
      <ConnectInput
        key={`api:${step.flow.providerID}`}
        title={step.flow.method.label}
        subtitle={apiKeyDescription(step.flow.providerID)}
        placeholder="API key"
        mask="*"
        error={error}
        onCancel={finish}
        onSubmit={(value) => submitApiKey(step.flow, value)}
      />
    )
  }

  if (step.kind === "oauth-code") {
    return (
      <ConnectInput
        key={`oauth-code:${step.flow.providerID}`}
        title={step.flow.method.label}
        subtitle={step.authorization.instructions}
        url={step.authorization.url}
        placeholder="Authorization code"
        error={error}
        onCancel={finish}
        onSubmit={(value) => submitOauthCode(step.flow, step.authorization, value)}
      />
    )
  }

  if (step.kind === "oauth-auto") {
    return <AutoOauthDialog title={step.flow.method.label} authorization={step.authorization} onCancel={finish} />
  }

  if (step.kind === "models") {
    const choices = models.filter((model) => model.providerID === step.providerID)
    return (
      <Picker
        title="Select model"
        placeholder="Search models..."
        emptyMessage="No models available for this provider."
        items={choices.map((model) => ({
          id: `${model.providerID}/${model.modelID}`,
          label: model.model.name,
          description: model.providerName,
          keywords: `${model.providerID} ${model.modelID}`,
        }))}
        onCancel={finish}
        onSelect={(item) => {
          const choice = choices.find((model) => `${model.providerID}/${model.modelID}` === item.id)
          if (choice) actions.setModel(choice)
          finish()
        }}
      />
    )
  }

  return <MessageDialog title={step.title} message={step.message} onDone={finish} confirm />
}

function ConnectInput({
  title,
  subtitle,
  url,
  placeholder,
  mask,
  error,
  onSubmit,
  onCancel,
}: {
  title: string
  subtitle?: string
  url?: string
  placeholder?: string
  mask?: string
  error?: string
  onSubmit: (value: string) => void
  onCancel: () => void
}) {
  const { columns } = useTerminalSize()
  const [value, setValue] = useState("")
  const [cursorOffset, setCursorOffset] = useState(0)
  return (
    <Dialog title={title} subtitle={subtitle} onCancel={onCancel} hideInputGuide isCancelActive={false}>
      <Box flexDirection="column">
        {url ? (
          <Box marginBottom={1} flexDirection="column">
            <Link url={url} fallback={url} />
          </Box>
        ) : null}
        <Box borderStyle="round" borderColor={error ? "error" : "inactive"} paddingX={1}>
          <TextInput
            value={value}
            onChange={setValue}
            onSubmit={onSubmit}
            onCancel={onCancel}
            onExit={onCancel}
            focus
            showCursor
            multiline={false}
            mask={mask}
            columns={Math.max(12, columns - 8)}
            maxVisibleLines={3}
            cursorOffset={Math.min(cursorOffset, value.length)}
            onChangeCursorOffset={setCursorOffset}
            placeholder={placeholder}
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

function AutoOauthDialog({
  title,
  authorization,
  onCancel,
}: {
  title: string
  authorization: ProviderAuthAuthorization
  onCancel: () => void
}) {
  const [copied, setCopied] = useState(false)
  useInput((input) => {
    if (input !== "c") return
    const code = authorization.instructions.match(/[A-Z0-9]{4}-[A-Z0-9]{4,5}/)?.[0] ?? authorization.url
    void setClipboard(code)
      .then((output) => {
        if (output) process.stdout.write(output)
        setCopied(true)
      })
      .catch(() => undefined)
  })
  return (
    <Dialog title={title} onCancel={onCancel} hideInputGuide>
      <Box flexDirection="column" gap={1}>
        <Link url={authorization.url} fallback={authorization.url} />
        <Text dimColor>{authorization.instructions}</Text>
        <Text dimColor>Waiting for authorization...</Text>
        <Text>c <Text dimColor>{copied ? "copied" : "copy"}</Text></Text>
      </Box>
    </Dialog>
  )
}

function MessageDialog({
  title,
  message,
  onDone,
  confirm = false,
}: {
  title: string
  message: string
  onDone: () => void
  confirm?: boolean
}) {
  useInput((_, key) => {
    if (confirm && key.return) onDone()
  })
  return (
    <Dialog title={title} onCancel={onDone} hideInputGuide={!confirm}>
      <Text color={title.includes("failed") || title.includes("Unable") ? "error" : undefined}>{message}</Text>
    </Dialog>
  )
}

function shouldAsk(prompt: ProviderPrompt, inputs: Record<string, string>) {
  if (!prompt.when) return true
  const value = inputs[prompt.when.key]
  if (value === undefined) return false
  return prompt.when.op === "eq" ? value === prompt.when.value : value !== prompt.when.value
}

function apiKeyDescription(providerID: string) {
  if (providerID === "opencode") {
    return "OpenCode Zen provides access to coding models with one API key. Get a key at https://opencode.ai/zen."
  }
  if (providerID === "opencode-go") {
    return "Enable OpenCode Go at https://opencode.ai/go, then enter the API key."
  }
  return undefined
}

function oauthError(error: unknown) {
  const message = errorMessage(error)
  if (message.includes("ProviderAuthOauthCallbackFailed")) return "OAuth authorization failed. Try /connect again."
  return message
}

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null) {
    if ("message" in error && typeof error.message === "string") return error.message
    if ("data" in error && typeof error.data === "object" && error.data !== null && "message" in error.data) {
      if (typeof error.data.message === "string") return error.data.message
    }
  }
  return String(error)
}
