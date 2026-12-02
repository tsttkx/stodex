import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { SelectV2 } from "@stodex-ai/ui/v2/select-v2"
import { useQuery } from "@tanstack/solid-query"
import { For, Index, Match, Show, Switch, createMemo, createSignal, createUniqueId } from "solid-js"
import { ModelEffort } from "@stodex-ai/schema/model-effort"
import type { Workbench } from "@stodex-ai/schema/workbench"
import type { Agent } from "@stodex-ai/sdk/v2"
import { useWorkbenchText } from "./copy"
import { useWorkflowText } from "./workflow-copy"
import { newRule, seedConfig } from "./workflow-nodes"
import { WorkflowHttpConfig } from "./workflow-http-config"
import { WorkflowCodeEditor } from "./workflow-code-editor"
import { useProviders } from "@/hooks/use-providers"
import { useServerSDK } from "@/context/server-sdk"
import { runtimeModelTask } from "@/utils/model-task"
import { WorkflowSourceSelect } from "./workflow-source-select"
import { WorkflowMiniMaxConfig } from "./workflow-minimax-config"
import { MediaGeneration } from "@stodex-ai/schema/media-generation"

const modelNodes = ["agent", "llm", "classifier", "extract", "knowledge", "document", "tool"]
const inputNodes = ["classifier", "extract", "iteration", "loop", "knowledge", "document", "assign", "list"]
const operators: Workbench.Operator[] = ["equals", "not-equals", "contains", "not-contains", "starts-with",
  "ends-with", "gt", "gte", "lt", "lte", "empty", "not-empty", "is-null", "not-null", "in", "not-in", "all-of", "exists", "not-exists"]
const numericComparisons: Workbench.Operator[] = ["equals", "not-equals", "gt", "gte", "lt", "lte"]
const textComparisons: Workbench.Operator[] = ["equals", "not-equals", "contains", "not-contains", "starts-with", "ends-with"]

export function WorkflowNodeConfig(props: {
  node: Workbench.Node
  disabled?: boolean
  directory: string
  startID?: string
  agents: Agent[]
  variables: ReadonlyMap<string, Workbench.Field["type"] | undefined>
  variableLabel: (reference: string) => string
  iterationOutputs: string[]
  onChange: (change: Partial<Workbench.Node>) => void
  onSubflow: () => void
  onEditCode?: (instructions: string) => void
}) {
  const t = useWorkbenchText()
  const w = useWorkflowText()
  const providers = useProviders(() => props.directory)
  const server = useServerSDK()
  const dataID = createUniqueId()
  const retry = () => config().retry ?? { enabled: false, maxRetries: 1, intervalMs: 1000 }
  const kind = () => props.node.kind
  const config = (): Workbench.NodeConfig => props.node.config ?? {}
  const patch = (change: Partial<Workbench.NodeConfig>) => {
    const next = { ...config(), ...change }
    if (generation()) delete next.effort
    props.onChange({ config: next })
  }
  const branches = () => config().branches ?? []
  const field = () => config().fields ?? []
  const groups = () => config().groups ?? []
  const assignmentInput = () => !["clear", "remove-first", "remove-last"].includes(config().operation ?? "")
  const model = () => modelNodes.includes(kind()) || (kind() === "condition" && !config().branches)
  const generation = () => kind() === "image-generation" || kind() === "video-generation"
  const promptKind = () => generation() || model() || kind() === "code" || kind() === "template"
  const catalog = useQuery(() => {
    const sdk = server()
    const directory = props.directory
    return {
      queryKey: [sdk.scope, directory, "workflow-generation-models"],
      enabled: generation() && !!directory,
      queryFn: async ({ signal }) => (await sdk.createClient({ directory }).v2.model.list(
        { location: { directory } }, { signal, throwOnError: true },
      )).data.data,
    }
  })
  const generationModels = createMemo(() => (catalog.isSuccess ? catalog.data : [])
    .filter(model => model.enabled && runtimeModelTask(model) === (kind() === "image-generation" ? "image" : "video"))
    .map(model => ({ id: model.providerID + "/" + model.id, label: model.name, provider: model.providerID,
      vision: model.capabilities.input.includes("image"), inputs: model.capabilities.input, modelID: model.requestModelId ?? model.api.id,
      native: MediaGeneration.nativeMiniMax(model.requestModelId ?? model.api.id, model.compat?.stodexMediaProtocol, model.api.url) })))
  const selectedGeneration = () => generationModels().find(item => item.id === config().model)
  const mediaSources = createMemo(() => [...props.variables]
    .filter(([, type]) => type === "image" || type === undefined || type === "object")
    .map(([name]) => name))
  const [addedField, setAddedField] = createSignal("")
  const sourceLabel = (key: string) => {
    const type = props.variables.get(key)
    return props.variableLabel(key) + (type ? " · " + type : "")
  }
  const modelLabel = (id: string) => {
    const model = generationModels().find(item => item.id === id)
    return model ? model.label + " · " + model.provider : id + " · " + w("mediaModelUnavailable")
  }
  const defaultEffortOptions = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const
  const selectedModelInfo = createMemo(() => {
    const raw = config().model?.trim()
    if (!raw) return undefined
    const slash = raw.indexOf("/")
    if (slash > 0) {
      const providerID = raw.slice(0, slash)
      const modelID = raw.slice(slash + 1)
      return providers.all().get(providerID)?.models[modelID]
    }
    for (const provider of providers.connected()) {
      const found = provider.models[raw]
      if (found) return found
    }
    return undefined
  })
  const effortOptions = createMemo(() => {
    const info = selectedModelInfo()
    const levels = info ? ModelEffort.modelEffortLevels(info) : [...defaultEffortOptions]
    const list = levels.length ? levels : [...defaultEffortOptions]
    const current = config().effort
    return current && !list.includes(current) ? [current, ...list] : list
  })
  const httpURL = () => props.node.prompt || (!config().http ? `{{${config().input ?? "task"}}}` : "")
  const updateBranch = (index: number, change: Partial<Workbench.Branch>) =>
    patch({ branches: branches().map((branch, i) => i === index ? { ...branch, ...change } : branch) })
  const jsonInput = (element: HTMLInputElement, onValue: (value: Workbench.Rule["value"]) => void) => {
    const value = element.value.trim()
    try {
      onValue(value ? JSON.parse(value) : undefined)
      element.setCustomValidity("")
    } catch {
      element.setCustomValidity(w("invalidJson"))
      element.reportValidity()
    }
  }
  const ruleRow = (rule: () => Workbench.Rule, update: (next: Partial<Workbench.Rule>) => void, remove: () => void) => (
    <div class="wb-rule-row">
      <input aria-label={w("ref")} list={dataID} value={rule().input} placeholder="task"
        onInput={(event) => {
          const input = event.currentTarget.value
          if (input !== rule().input && kind() === "condition" && props.variables.get(input) === "number" && textComparisons.includes(rule().operator))
            return update({ input, operator: numericComparisons.includes(rule().operator) ? rule().operator : "equals",
              value: typeof rule().value === "number" ? rule().value : undefined })
          update({ input })
        }} />
      <select aria-label={w("criteria")} value={rule().operator}
        onChange={(event) => update({ operator: event.currentTarget.value as Workbench.Operator })}>
        <For each={operators}>{(operator) => <option value={operator}>{w(operator)}</option>}</For>
      </select>
      <Show when={!["empty", "not-empty", "is-null", "not-null", "exists", "not-exists"].includes(rule().operator)}>
        <Switch fallback={<input aria-label={w("value")} placeholder={'"text", 10, true'} value={JSON.stringify(rule().value) ?? ""}
          onInput={(event) => event.currentTarget.setCustomValidity("")}
          onChange={(event) => jsonInput(event.currentTarget, (value) => update({ value }))} />}>
          <Match when={kind() === "condition" && props.variables.get(rule().input) === "number" &&
            numericComparisons.includes(rule().operator) &&
            (rule().value === undefined || typeof rule().value === "number")}>
            <input type="number" step="any" aria-label={w("value")} value={String(rule().value ?? "")}
              onChange={(event) => update({ value: event.currentTarget.value === "" ? undefined : event.currentTarget.valueAsNumber })} />
          </Match>
          <Match when={kind() === "condition" && props.variables.get(rule().input) === "string" &&
            textComparisons.includes(rule().operator) &&
            (rule().value === undefined || typeof rule().value === "string")}>
            <input aria-label={w("value")} value={String(rule().value ?? "")} onInput={(event) => update({ value: event.currentTarget.value })} />
          </Match>
        </Switch>
      </Show>
      <button type="button" aria-label={t("removeConnection")} onClick={remove}><InterfaceIcon name="x" size={14} /></button>
    </div>
  )
  const references = () => Object.entries(config().references ?? {})
  const setReference = (index: number, name: string | undefined, value: string | undefined) => {
    const rows = references().flatMap(([key, path], i) =>
      i !== index ? [[key, path]] : name === "" ? [] : [[name ?? key, value ?? path]],
    )
    patch({ references: rows.length ? Object.fromEntries(rows) : undefined })
  }
  const bindings = () => <section class="wb-config-group wb-bindings">
    <div class="wb-config-heading"><h3>{w(kind() === "code" ? "inputVariables" : "refs")}</h3>
      <button type="button" aria-label={w("addBinding")} title={w("addBinding")} onClick={() =>
        patch({ references: { ...config().references, [`value_${crypto.randomUUID().slice(0, 4)}`]: "task" } })
      }><InterfaceIcon name="plus" size={14} /></button>
    </div>
    <Index each={references()}>{(item, index) =>
      <div class="wb-binding-row">
        <input aria-label={w("name")} value={item()[0]} onChange={event => setReference(index, event.currentTarget.value, undefined)} />
        <WorkflowSourceSelect node={props.node.id + ":" + index} startID={props.startID} value={item()[1]} label={w("ref")}
          sources={[...props.variables.keys()]} sourceLabel={sourceLabel} disabled={props.disabled}
          onChange={value => setReference(index, undefined, value)} />
        <button type="button" aria-label={t("removeConnection")} title={t("removeConnection")}
          onClick={() => setReference(index, "", undefined)}><InterfaceIcon name="x" size={14} /></button>
      </div>}
    </Index>
  </section>
  return (
    <>
      <datalist id={dataID}><For each={[...props.variables.keys()]}>{(reference) => <option value={reference} label={props.variableLabel(reference)} />}</For></datalist>
      <textarea class="wb-node-note" rows={1} maxLength={2000} aria-label={t("description")} placeholder={t("description")}
        value={props.node.description ?? ""} onInput={event => props.onChange({ description: event.currentTarget.value })} />
      <Show when={kind() === "condition"}>
        <label>
          {w("method")}
          <select value={config().branches ? "rules" : "prompt"} onChange={(event) =>
            patch({ branches: event.currentTarget.value === "rules" ? seedConfig("condition")?.branches : undefined })
          }>
            <option value="rules">{w("structuredCondition")}</option>
            <option value="prompt">{w("promptCondition")}</option>
          </select>
        </label>
      </Show>
      <Show when={model()}>
        <label>
          {t("role")}
          <select value={props.node.agent} onChange={(event) => props.onChange({ agent: event.currentTarget.value })}>
            <Show when={!props.agents.some((agent) => agent.name === props.node.agent)}>
              <option value={props.node.agent}>{props.node.agent || w("defaultAgent")}</option>
            </Show>
            <For each={props.agents}>{(agent) => <option value={agent.name}>{agent.name}</option>}</For>
          </select>
        </label>
        <label>{w("modelID")}
          <input list={dataID + "-models"} value={config().model ?? ""} placeholder={w("inheritModel")}
            onInput={(event) => patch({ model: event.currentTarget.value.trim() || undefined })} />
          <datalist id={dataID + "-models"}><For each={providers.connected()}>{(provider) =>
            <For each={Object.keys(provider.models)}>{(id) => <option value={provider.id + "/" + id} />}</For>}</For></datalist>
        </label>
        <div class="wb-choice-field"><span>{w("effort")}</span>
          <SelectV2 class="wb-node-select" aria-label={w("effort")} disabled={props.disabled} allowDuplicateSelectionEvents={false}
            options={["", ...effortOptions()]} current={config().effort ?? ""}
            label={value => value ? value : w("effortDefault")}
            onSelect={value => patch({ effort: value || undefined, sampling: undefined })} />
        </div>
        <label>{w("systemPrompt")}
          <textarea rows={2} maxLength={20_000} value={config().systemPrompt ?? ""}
            onInput={(event) => patch({ systemPrompt: event.currentTarget.value || undefined })} />
        </label>
        <Show when={kind() === "llm"}>
          <For each={["contextSelector", "imageSelector"] as const}>{(key) =>
            <label>{w(key)}<input list={dataID} value={config()[key] ?? ""}
              onInput={(event) => patch({ [key]: event.currentTarget.value.trim() || undefined })} /></label>}
          </For>
        </Show>
      </Show>
      <Show when={kind() === "http"}>
        <WorkflowHttpConfig config={config().http} url={httpURL()}
          onURL={(prompt) => props.onChange({ prompt, config: { ...config(), http: config().http ?? { method: "GET" } } })}
          onChange={(http) => props.onChange({ prompt: httpURL(), config: { ...config(), http } })}
          onImport={(request) => props.onChange({ prompt: request.url, config: { ...config(), http: request.config } })} />
      </Show>
      <Show when={generation()}>
        <div class="wb-choice-field"><span>{w("modelID")}</span>
          <SelectV2 class="wb-node-select" aria-label={w("modelID")} required disabled={props.disabled} allowDuplicateSelectionEvents={false}
            placeholder={w("mediaModelPlaceholder")} options={generationModels().map(model => model.id)}
            current={config().model} label={modelLabel} onSelect={id => {
              if (!id || id === config().model) return
              const next = generationModels().find(item => item.id === id)
              patch({ model: id, ...(next?.native || selectedGeneration()?.native ? { size: undefined, seconds: undefined, media: undefined,
                mediaInputs: next?.native ? config().mediaInputs?.filter(ref => MediaGeneration.availableRoles(next.modelID, kind() === "image-generation" ? "image" : "video").includes(ref.role)) : undefined } : {}) })
            }} />
          <Show when={!catalog.isPending && !generationModels().length}><small>{w("mediaModelMissing")}</small></Show>
        </div>
      </Show>
      <Show when={kind() === "code"}>{bindings()}
        <Show when={props.node.id} keyed>{id => <WorkflowCodeEditor value={props.node.prompt} disabled={props.disabled}
          language={config().language === "python3" ? "python3" : config().language === "javascript-main" ? "javascript-main" : "javascript"}
          onLanguage={language => patch({ language })} onChange={prompt => props.onChange({ prompt })}
          onAssist={props.onEditCode && (instruction => props.onEditCode?.(`${w("codeScope")} ${JSON.stringify({ id, title: props.node.title })}\n${instruction}`))}/>
        }</Show>
      </Show>
      <Show when={promptKind() && kind() !== "code"}>
        <Show when={kind() === "template"}>
          <label>{w("language")}<select aria-label={w("language")} value={config().language ?? "template"}
            onChange={(event) => patch({ language: event.currentTarget.value as Workbench.NodeConfig["language"] })}>
            <For each={["template", "jinja2"] as const}>
              {(option) => <option value={option}>{option === "template" ? w("simpleTemplate") : w(option)}</option>}
            </For>
          </select></label>
        </Show>
        <label>
          {generation() ? w("mediaPrompt") : model() ? w("userPrompt") : t("instructions")}
          <textarea rows={5} maxLength={20_000} value={props.node.prompt}
            onInput={(event) => props.onChange({ prompt: event.currentTarget.value })} />
        </label>
        <Show when={kind() === "template"}>
          <p class="wb-help">{w(config().language === "jinja2" ? "jinjaHelp" : "templateHelp")}</p>
        </Show>
      </Show>
      <Show when={generation()}>
        <Show when={selectedGeneration()?.native} fallback={<>
        <div class="wb-choice-field"><span>{w("referenceMedia")}</span>
          <WorkflowSourceSelect node={props.node.id} startID={props.startID} label={w("referenceMedia")} optional value={config().input}
            sources={mediaSources()} sourceLabel={sourceLabel}
            disabled={props.disabled || (!config().input && generationModels().find(item => item.id === config().model)?.vision === false)}
            onChange={input => patch({ input: input || undefined })} />
          <Show when={generationModels().find(item => item.id === config().model)?.vision === false}><small>{w("noImageInput")}</small></Show>
        </div>
        <div class="wb-media-options">
          <label>{w("mediaSize")}<input placeholder={w("providerDefault")} value={config().size ?? ""}
            pattern="[1-9][0-9]*x[1-9][0-9]*" onChange={event => patch({ size: event.currentTarget.value.trim() || undefined })} /></label>
          <Show when={kind() === "video-generation"}><label>{w("mediaSeconds")}
            <input type="number" min="1" step="1" placeholder={w("providerDefault")} value={config().seconds ?? ""}
              onChange={event => patch({ seconds: event.currentTarget.valueAsNumber || undefined })} />
          </label></Show>
        </div>
        </>}>
          <WorkflowMiniMaxConfig id={selectedGeneration()!.modelID} inputs={selectedGeneration()!.inputs} node={props.node} startID={props.startID} disabled={props.disabled} variables={props.variables} sourceLabel={sourceLabel} patch={patch}/>
        </Show>
      </Show>
      <Show when={inputNodes.includes(kind()) && (kind() !== "assign" || assignmentInput() && config().constant === undefined)}>
        <label>
          {w("ref")}
          <input list={dataID} value={config().input ?? "task"} onInput={(event) => patch({ input: event.currentTarget.value })} />
        </label>
      </Show>
      <Show when={kind() === "tool"}>
        <label>
          {w("toolID")}
          <input value={config().tool ?? ""} onInput={(event) => patch({ tool: event.currentTarget.value })} />
        </label>
      </Show>
      <Show when={config().branches}>
        <section class="wb-config-group">
          <Index each={branches()}>
            {(branch, index) => (
              <div class="wb-config-box">
                <div class="wb-config-pair">
                  <label>
                    {w("branch")}
                    <input value={branch().label} onInput={(event) => updateBranch(index, { label: event.currentTarget.value })} />
                  </label>
                  <button type="button" title={t("removeConnection")} aria-label={t("removeConnection")}
                    disabled={branches().length <= (kind() === "classifier" ? 2 : 1)}
                    onClick={() => patch({ branches: branches().filter((_, i) => index !== i) })}><InterfaceIcon name="x" size={14} /></button>
                </div>
                <Show when={kind() === "condition"}>
                  <select aria-label={w("criteria")} value={branch().match}
                    onChange={(event) => updateBranch(index, { match: event.currentTarget.value === "all" ? "all" : "any" })}>
                    <option value="all">{w("allRules")}</option>
                    <option value="any">{w("anyRule")}</option>
                  </select>
                  <Index each={branch().rules}>
                    {(rule, at) => ruleRow(rule,
                      (change) => updateBranch(index, { rules: branch().rules.map((value, i) => i === at ? { ...value, ...change } : value) }),
                      () => updateBranch(index, { rules: branch().rules.filter((_, i) => i !== at) }),
                    )}
                  </Index>
                  <button type="button" class="wb-secondary" disabled={branch().rules.length >= 12}
                    onClick={() => updateBranch(index, { rules: [...branch().rules, newRule()] })}>{w("addRule")}</button>
                </Show>
              </div>
            )}
          </Index>
          <button type="button" class="wb-secondary" disabled={branches().length >= 8}
            onClick={() => patch({ branches: [...branches(), {
              id: `b_${crypto.randomUUID().slice(0, 8)}`, label: kind() === "condition" ? "ELSE IF" : String(branches().length + 1),
              match: "all", rules: kind() === "classifier" ? [] : [newRule()],
            }] })}>{w(kind() === "classifier" ? "addCategory" : "addBranch")}</button>
        </section>
      </Show>
      <Show when={["start", "extract", "code", "llm", "agent", "output"].includes(kind())}>
        <section class="wb-config-group">
          <div class="wb-config-heading"><h3>{w(kind() === "start" ? "inputFields" : "outputFields")}</h3>
            <button type="button" disabled={field().length >= 24} aria-label={w("addField")} title={w("addField")} onClick={() => {
              setAddedField(props.node.id + ":" + field().length)
              patch({ fields: [...field(), { name: `field_${crypto.randomUUID().slice(0, 4)}`, type: "string", required: true }] })
            }}><InterfaceIcon name="plus" size={14} /></button>
          </div>
          <Index each={field()}>
            {(item, index) => {
              const updatedReferences = (name?: string) => {
                const source = config().references?.[item().name]
                if (kind() !== "output" || !source) return {}
                const refs = Object.fromEntries(references().filter(([key]) => key !== item().name))
                if (name) refs[name] = source
                return { references: Object.keys(refs).length ? refs : undefined }
              }
              const update = (change: Partial<Workbench.Field>) =>
                patch({ fields: field().map((field, i) => i === index ? { ...field, ...change } : field),
                  ...(change.name !== undefined ? updatedReferences(change.name) : {}) })
              return (
                <details class="wb-config-field" open={addedField() === props.node.id + ":" + index}>
                  <summary>
                    <i class="wb-field-mark" aria-hidden="true">{"{x}"}</i>
                    <span>{item().label || item().name}<Show when={item().label && item().name !== item().label}><small> · {item().name}</small></Show></span>
                    <Show when={item().required}><small>{w("required")}</small></Show>
                    <small>{item().type === "image" ? w("imageField") : item().type === "video" ? w("videoField") : item().type === "audio" ? w("audioField") : item().type}</small>
                    <InterfaceIcon name="chevron-down" size={12} />
                  </summary>
                  <div class="wb-field-edit">
                  <div class="wb-config-pair">
                    <input aria-label={w("name")} value={item().name} onInput={(event) => update({ name: event.currentTarget.value })} />
                    <select aria-label={w("fields")} value={item().type}
                      onChange={(event) => update({ type: event.currentTarget.value as Workbench.Field["type"], widget: undefined, options: undefined, maxLength: undefined, default: undefined })}>
                      <For each={["string", "number", "boolean", "object", "array", ...(["start", "agent", "output"].includes(kind()) ? ["image", "video", "audio"] : [])]}>{(type) =>
                        <option value={type}>{type === "image" ? w("imageField") : type === "video" ? w("videoField") : type === "audio" ? w("audioField") : type}</option>}</For>
                    </select>
                    <button type="button" aria-label={t("removeConnection")}
                      onClick={() => patch({ fields: field().filter((_, i) => i !== index), ...updatedReferences() })}><InterfaceIcon name="x" size={14} /></button>
                  </div>
                  <Show when={kind() === "output"}>
                    <label>{w("sourceValue")}
                      <input list={dataID + "-output-" + index} disabled={!item().name} value={config().references?.[item().name] ?? ""}
                        onInput={event => patch(event.currentTarget.value ? { references: { ...config().references, [item().name]: event.currentTarget.value } } : updatedReferences())} />
                      <datalist id={dataID + "-output-" + index}><For each={[...props.variables].filter(([, type]) =>
                        !type || type === item().type).map(([name]) => name)}>{name => <option value={name} label={props.variableLabel(name)} />}</For></datalist>
                    </label>
                  </Show>
                  <Show when={kind() === "start"}>
                    <label>{w("displayLabel")}<input value={item().label ?? ""} onInput={(event) => update({ label: event.currentTarget.value })} /></label>
                    <Show when={item().type !== "image" && item().type !== "video" && item().type !== "audio"}><label>{w("inputDefault")}
                      <Show when={item().type === "string"} fallback={
                        <input value={JSON.stringify(item().default) ?? ""} onChange={(event) =>
                          jsonInput(event.currentTarget, (value) => update({ default: value }))} />
                      }>
                        <input value={String(item().default ?? "")} maxLength={item().maxLength}
                          onInput={(event) => update({ default: event.currentTarget.value || undefined })} />
                      </Show>
                    </label></Show>
                    <Show when={item().type === "string"}>
                      <label>{w("inputControl")}<select value={item().widget ?? "text"}
                        onChange={(event) => update({ widget: event.currentTarget.value as Workbench.Field["widget"], options: undefined, maxLength: undefined })}>
                        <option value="text">{w("singleLine")}</option><option value="paragraph">{w("paragraph")}</option>
                        <option value="select">{w("selectOption")}</option>
                      </select></label>
                      <Show when={item().widget === "select"} fallback={
                        <label>{w("maxLength")}<input type="number" min={1} value={item().maxLength ?? ""}
                          onChange={(event) => update({ maxLength: event.currentTarget.valueAsNumber || undefined })} /></label>
                      }>
                        <label>{w("choices")}<textarea rows={3} value={item().options?.join("\n") ?? ""}
                          onChange={(event) => update({ options: event.currentTarget.value.split("\n").map((line) => line.trim()).filter(Boolean) })} /></label>
                      </Show>
                    </Show>
                  </Show>
                  <label class="wb-flow-checkbox">
                    <input type="checkbox" checked={item().required} onChange={(event) => update({ required: event.currentTarget.checked })} />
                    {w("required")}
                  </label>
                  <input aria-label={t("description")} placeholder={t("description")} value={item().description ?? ""}
                    onInput={(event) => update({ description: event.currentTarget.value })} />
                  </div>
                </details>
              )
            }}
          </Index>
        </section>
      </Show>
      <Show when={kind() === "aggregate"}>
        <Show when={!config().groups}>
          <label>{w("aggregateType")}<select value={config().aggregateType ?? ""}
            onChange={(event) => patch({ aggregateType: event.currentTarget.value as Workbench.NodeConfig["aggregateType"] || undefined })}>
            <option value="">{w("aggregateInferred")}</option>
            <For each={["string", "number", "boolean", "object", "array"]}>{(type) => <option>{type}</option>}</For>
          </select></label>
        </Show>
        <label class="wb-flow-checkbox"><input type="checkbox" checked={!!config().groups} onChange={(event) =>
          patch({ groups: event.currentTarget.checked ? [{ name: "group_1", type: "string", inputs: ["task"] }] : undefined })} />{w("groupVariables")}</label>
        <Show when={config().groups}>
          <Index each={groups()}>{(group, at) => {
            const update = (change: Partial<ReturnType<typeof group>>) =>
              patch({ groups: groups().map((entry, index) => index === at ? { ...entry, ...change } : entry) })
            return <section class="wb-config-box">
              <div class="wb-config-pair"><input aria-label={w("name")} value={group().name} onInput={(event) => update({ name: event.currentTarget.value })} />
                <select aria-label={w("outputFields")} value={group().type} onChange={(event) => update({ type: event.currentTarget.value as NonNullable<Workbench.NodeConfig["aggregateType"]> })}>
                  <For each={["string", "number", "boolean", "object", "array"]}>{(type) => <option>{type}</option>}</For>
                </select>
                <button type="button" disabled={groups().length === 1} aria-label={t("removeConnection")}
                  onClick={() => patch({ groups: groups().filter((_, i) => i !== at) })}><InterfaceIcon name="x" size={14} /></button>
              </div>
              <Index each={group().inputs}>{(ref, i) => <div class="wb-config-pair">
                <input aria-label={w("ref")} list={dataID} value={ref()} onInput={(event) => update({
                  inputs: group().inputs.map((input, index) => index === i ? event.currentTarget.value : input),
                })} />
                <button type="button" aria-label={t("removeConnection")} onClick={() => update({ inputs: group().inputs.filter((_, index) => index !== i) })}><InterfaceIcon name="x" size={14} /></button>
              </div>}</Index>
              <button class="wb-secondary" type="button" onClick={() => update({ inputs: [...group().inputs, "task"] })}>{w("addSource")}</button>
            </section>
          }}</Index>
          <button class="wb-secondary" type="button" onClick={() => patch({ groups: [...groups(), { name: "group_" + crypto.randomUUID().slice(0, 4), type: "string", inputs: ["task"] }] })}>{w("addGroup")}</button>
        </Show>
      </Show>
      <Show when={["llm", "agent", "template", "output", "aggregate", "tool"].includes(kind()) && !(kind() === "aggregate" && config().groups) && !(kind() === "output" && field().length)}>
        {bindings()}
      </Show>
      <Show when={kind() === "iteration" || kind() === "loop"}>
        <Show when={kind() === "iteration"}>
          <label class="wb-flow-checkbox">
            <input type="checkbox" checked={config().parallel ?? false} onChange={(event) => patch({ parallel: event.currentTarget.checked })} />
            {w("parallel")}
          </label>
          <Show when={config().parallel}>
            <label>{w("parallelism")}<input type="number" min={1} max={10} value={config().parallelism ?? ""}
              onChange={(event) => patch({ parallelism: event.currentTarget.valueAsNumber || undefined })} /></label>
          </Show>
          <label>{w("iterationError")}<select value={config().iterationError ?? "terminate"}
            onChange={(event) => patch({ iterationError: event.currentTarget.value as Workbench.NodeConfig["iterationError"] })}>
            <For each={["terminate", "continue", "remove"] as const}>{(item) => <option value={item}>{w(item)}</option>}</For>
          </select></label>
          <label>{w("outputSelector")}<input list={dataID + "-nested"} value={config().outputSelector ?? ""}
            onInput={(event) => patch({ outputSelector: event.currentTarget.value || undefined })} /></label>
          <datalist id={dataID + "-nested"}><For each={props.iterationOutputs}>{(id) => <option value={id} />}</For></datalist>
          <label class="wb-flow-checkbox"><input type="checkbox" checked={config().flatten ?? false}
            onChange={(event) => patch({ flatten: event.currentTarget.checked })} />{w("flatten")}</label>
        </Show>
        <Show when={kind() === "loop"}>
          <label>
            {w("count")}
            <input type="number" min={1} max={32} value={config().count ?? 3}
              onChange={(event) => patch({ count: event.currentTarget.valueAsNumber || 3 })} />
          </label>
          <Show when={config().until} fallback={
            <button class="wb-secondary" type="button" onClick={() => patch({ until: newRule() })}>{w("until")}</button>
          }>
            {(rule) => ruleRow(rule, (change) => patch({ until: { ...rule(), ...change } }), () => patch({ until: undefined }))}
          </Show>
        </Show>
        <Show when={kind() === "iteration"}>
          <button class="wb-secondary" type="button" onClick={props.onSubflow}>{w("nested")} →</button>
        </Show>
      </Show>
      <Show when={kind() === "assign"}>
        <label>
          {w("variable")}
          <input value={config().variable ?? ""} onInput={(event) => patch({ variable: event.currentTarget.value })} />
        </label>
        <label>
          {w("assignment")}
          <select value={config().operation ?? "set"}
            onChange={(event) => patch({ operation: event.currentTarget.value as Workbench.NodeConfig["operation"] })}>
            <For each={["set", "append", "clear", "extend", "increment", "decrement", "multiply", "divide", "remove-first", "remove-last"] as const}>{(op) => <option value={op}>{w(op)}</option>}</For>
          </select>
        </label>
        <Show when={assignmentInput()}>
          <label>{w("sourceValue")}<select value={config().constant === undefined ? "variable" : "constant"}
            onChange={(event) => patch({ constant: event.currentTarget.value === "constant" ? "" : undefined })}>
            <option value="variable">{w("ref")}</option><option value="constant">{w("literalValue")}</option>
          </select></label>
          <Show when={config().constant !== undefined}><label>{w("literalValue")}
            <input value={JSON.stringify(config().constant)} onInput={(event) => event.currentTarget.setCustomValidity("")}
              onChange={(event) => jsonInput(event.currentTarget, (constant) => patch({ constant }))} /></label></Show>
        </Show>
      </Show>
      <Show when={kind() === "list"}>
        <label>
          {w("method")}
          <select value={config().method ?? "slice"}
            onChange={(event) => patch({
              method: event.currentTarget.value as Workbench.NodeConfig["method"],
              ...(event.currentTarget.value === "filter" && !config().rules?.length ? { rules: [newRule()] } : {}),
            })}>
            <For each={["combined", "filter", "sort-asc", "sort-desc", "slice"] as const}>{(op) => <option value={op}>{w(op)}</option>}</For>
          </select>
        </label>
        <Show when={config().method === "combined"}>
          <label>{w("serial")}<input type="number" min={1} value={config().serial ?? ""}
            onChange={(event) => patch({ serial: event.currentTarget.valueAsNumber || undefined })} /></label>
          <label>{w("ordering")}<select value={config().sort ?? ""} onChange={(event) =>
            patch({ sort: event.currentTarget.value as "asc" | "desc" || undefined })}>
            <option value="">{w("noOrder")}</option><option value="asc">{w("sort-asc")}</option><option value="desc">{w("sort-desc")}</option>
          </select></label>
        </Show>
        <Show when={config().method?.startsWith("sort") || config().method === "combined" && config().sort}>
          <label>{w("sortField")}<input value={config().variable ?? ""} onInput={(event) => patch({ variable: event.currentTarget.value })} /></label>
        </Show>
        <Show when={config().method === "combined" || config().method === "slice" || !config().method}>
          <div class="wb-config-pair">
            <For each={["offset", "limit"] as const}>{(key) => (
              <label>{w(key)}<input type="number" min={0} value={config()[key] ?? ""}
                onChange={(event) => patch({ [key]: event.currentTarget.value === "" ? undefined : Math.max(0, event.currentTarget.valueAsNumber) })} /></label>
            )}</For>
          </div>
        </Show>
        <Show when={config().method === "filter" || config().method === "combined"}>
          <Index each={config().rules ?? []}>{(rule, index) => ruleRow(rule,
            (change) => patch({ rules: config().rules?.map((item, i) => i === index ? { ...item, ...change } : item) }),
            () => patch({ rules: config().rules?.filter((_, i) => i !== index) }),
          )}</Index>
          <button type="button" class="wb-secondary" onClick={() => patch({ rules: [...(config().rules ?? []), newRule()] })}>
            {w("addRule")}
          </button>
        </Show>
      </Show>
      <Show when={kind() === "llm" || kind() === "code"}>
        <section class="wb-retry-settings">
          <button class="wb-retry-toggle" type="button" role="switch" aria-checked={retry().enabled}
            onClick={() => patch({ retry: { ...retry(), enabled: !retry().enabled } })}>
            {w("httpRetry")}<span aria-hidden="true" />
          </button>
          <Show when={retry().enabled}>
            <For each={["maxRetries", "intervalMs"] as const}>{key => {
              const label = w(key === "maxRetries" ? "httpAttempts" : "httpDelay")
              const limit = key === "maxRetries" ? 10 : 5000
              const update = (input: HTMLInputElement) => {
                if (input.reportValidity()) patch({ retry: { ...retry(), [key]: input.valueAsNumber || 0 } })
              }
              return <div class="wb-retry-value"><label for={dataID + key}>{label}</label>
                <input aria-label={label} type="range" min="0" max={limit} value={retry()[key]} onChange={event => update(event.currentTarget)} />
                <input id={dataID + key} type="number" min="0" max={limit} value={retry()[key]} onChange={event => update(event.currentTarget)} />
              </div>
            }}</For>
          </Show>
        </section>
      </Show>
      <Show when={!["start", "output", "assign"].includes(kind())}>
        <div class="wb-choice-field wb-error-choice"><span>{w("failure")}</span>
          <SelectV2 class="wb-node-select" aria-label={w("failure")} current={config().error ?? "stop"} allowDuplicateSelectionEvents={false}
            options={kind() === "condition" ? ["stop", "branch"] as const : ["stop", "default", "branch"] as const}
            label={key => w(key === "branch" ? "handleBranch" : key)} disabled={props.disabled}
            onSelect={error => error && patch({ error })} />
        </div>
        <Show when={config().error === "default"}>
          <label>{w("default")}
            <input aria-label={w("default")} placeholder="JSON" value={JSON.stringify(config().fallback) ?? ""}
              onInput={(event) => event.currentTarget.setCustomValidity("")}
              onChange={(event) => jsonInput(event.currentTarget, (fallback) => patch({ fallback }))} />
          </label>
        </Show>
      </Show>
    </>
  )
}
