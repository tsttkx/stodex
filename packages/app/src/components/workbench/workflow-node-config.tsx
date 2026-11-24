import { For, Index, Match, Show, Switch, createUniqueId } from "solid-js"
import type { Workbench } from "@stodex-ai/schema/workbench"
import type { Agent } from "@stodex-ai/sdk/v2"
import { useWorkbenchText } from "./copy"
import { useWorkflowText } from "./workflow-copy"
import { newRule, seedConfig } from "./workflow-nodes"
import { WorkflowHttpConfig } from "./workflow-http-config"
import { useProviders } from "@/hooks/use-providers"

const modelNodes = ["agent", "llm", "classifier", "extract", "knowledge", "document", "tool"]
const inputNodes = ["classifier", "extract", "iteration", "loop", "knowledge", "document", "assign", "list"]
const operators: Workbench.Operator[] = ["equals", "not-equals", "contains", "not-contains", "starts-with",
  "ends-with", "gt", "gte", "lt", "lte", "empty", "not-empty", "is-null", "not-null", "in", "not-in", "all-of", "exists", "not-exists"]
const numericComparisons: Workbench.Operator[] = ["equals", "not-equals", "gt", "gte", "lt", "lte"]
const textComparisons: Workbench.Operator[] = ["equals", "not-equals", "contains", "not-contains", "starts-with", "ends-with"]

export function WorkflowNodeConfig(props: {
  node: Workbench.Node
  agents: Agent[]
  variables: ReadonlyMap<string, Workbench.Field["type"] | undefined>
  iterationOutputs: string[]
  onChange: (change: Partial<Workbench.Node>) => void
  onSubflow: () => void
}) {
  const t = useWorkbenchText()
  const w = useWorkflowText()
  const providers = useProviders()
  const dataID = createUniqueId()
  const retry = () => config().retry ?? { enabled: false, maxRetries: 1, intervalMs: 1000 }
  const kind = () => props.node.kind
  const config = (): Workbench.NodeConfig => props.node.config ?? {}
  const patch = (change: Partial<Workbench.NodeConfig>) => props.onChange({ config: { ...config(), ...change } })
  const branches = () => config().branches ?? []
  const field = () => config().fields ?? []
  const groups = () => config().groups ?? []
  const assignmentInput = () => !["clear", "remove-first", "remove-last"].includes(config().operation ?? "")
  const model = () => modelNodes.includes(kind()) || (kind() === "condition" && !config().branches)
  const promptKind = () => model() || kind() === "code" || kind() === "template"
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
      <button type="button" aria-label={t("removeConnection")} onClick={remove}>×</button>
    </div>
  )
  const references = () => Object.entries(config().references ?? {})
  const setReference = (index: number, name: string | undefined, value: string | undefined) => {
    const rows = references().flatMap(([key, path], i) =>
      i !== index ? [[key, path]] : name === "" ? [] : [[name ?? key, value ?? path]],
    )
    patch({ references: rows.length ? Object.fromEntries(rows) : undefined })
  }
  return (
    <>
      <datalist id={dataID}><For each={[...props.variables.keys()]}>{(reference) => <option value={reference} />}</For></datalist>
      <label>
        {t("nodeName")}
        <input maxLength={100} value={props.node.title} onInput={(event) => props.onChange({ title: event.currentTarget.value })} />
      </label>
      <label>{t("description")}
        <textarea rows={2} maxLength={2000} value={props.node.description ?? ""}
          onInput={(event) => props.onChange({ description: event.currentTarget.value })} />
      </label>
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
              <option value={props.node.agent}>{props.node.agent}</option>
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
        <label>{w("maxTokens")}
          <input type="number" min={1} value={config().maxTokens ?? ""}
            onChange={(event) => patch({ maxTokens: event.currentTarget.valueAsNumber || undefined })} />
        </label>
        <details>
          <summary>{w("sampling")}</summary>
          <For each={["temperature", "topP", "frequencyPenalty", "presencePenalty"] as const}>{(key) =>
            <label>{w(key)}<input type="number" min={key.endsWith("Penalty") ? -2 : 0} max={key === "topP" ? 1 : 2} step="any"
              value={config().sampling?.[key] ?? ""} onChange={(event) => {
                const input = event.currentTarget
                if (input.reportValidity()) patch({ sampling: { ...config().sampling, [key]: input.value ? input.valueAsNumber : undefined } })
              }} /></label>}
          </For>
        </details>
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
      <Show when={promptKind()}>
        <Show when={kind() === "code" || kind() === "template"}>
          <label>{w("language")}<select aria-label={w("language")} value={config().language ?? (kind() === "code" ? "javascript" : "template")}
            onChange={(event) => patch({ language: event.currentTarget.value as Workbench.NodeConfig["language"] })}>
            <For each={kind() === "code" ? ["javascript", "javascript-main", "python3"] as const : ["template", "jinja2"] as const}>
              {(option) => <option value={option}>{option === "template" ? w("simpleTemplate") : w(option)}</option>}
            </For>
          </select></label>
        </Show>
        <label>
          {kind() === "code" ? w("code") : model() ? w("userPrompt") : t("instructions")}
          <textarea rows={5} maxLength={20_000} value={props.node.prompt}
            classList={{ "wb-code-input": kind() === "code" }}
            placeholder={config().language === "python3" ? 'def main(arg1):\n    return {"result": arg1}' : kind() === "code" ? "return inputs.input" : ""}
            onInput={(event) => props.onChange({ prompt: event.currentTarget.value })} />
        </label>
        <Show when={kind() === "code" || kind() === "template"}>
          <p class="wb-help">{w(config().language === "python3" || config().language === "javascript-main" ? "entryHelp" :
            config().language === "jinja2" ? "jinjaHelp" : kind() === "code" ? "scriptHelp" : "templateHelp")}</p>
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
                    onClick={() => patch({ branches: branches().filter((_, i) => index !== i) })}>×</button>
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
      <Show when={["start", "extract", "code", "llm"].includes(kind())}>
        <section class="wb-config-group">
          <h3>{w(kind() === "start" ? "inputFields" : "outputFields")}</h3>
          <Index each={field()}>
            {(item, index) => {
              const update = (change: Partial<Workbench.Field>) =>
                patch({ fields: field().map((field, i) => i === index ? { ...field, ...change } : field) })
              return (
                <div class="wb-config-box">
                  <div class="wb-config-pair">
                    <input aria-label={w("name")} value={item().name} onInput={(event) => update({ name: event.currentTarget.value })} />
                    <select aria-label={w("fields")} value={item().type}
                      onChange={(event) => update({ type: event.currentTarget.value as Workbench.Field["type"], widget: undefined, options: undefined, maxLength: undefined, default: undefined })}>
                      <For each={["string", "number", "boolean", "object", "array"]}>{(type) => <option>{type}</option>}</For>
                    </select>
                    <button type="button" aria-label={t("removeConnection")}
                      onClick={() => patch({ fields: field().filter((_, i) => i !== index) })}>×</button>
                  </div>
                  <Show when={kind() === "start"}>
                    <label>{w("displayLabel")}<input value={item().label ?? ""} onInput={(event) => update({ label: event.currentTarget.value })} /></label>
                    <label>{w("inputDefault")}
                      <Show when={item().type === "string"} fallback={
                        <input value={JSON.stringify(item().default) ?? ""} onChange={(event) =>
                          jsonInput(event.currentTarget, (value) => update({ default: value }))} />
                      }>
                        <input value={String(item().default ?? "")} maxLength={item().maxLength}
                          onInput={(event) => update({ default: event.currentTarget.value || undefined })} />
                      </Show>
                    </label>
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
              )
            }}
          </Index>
          <button type="button" class="wb-secondary" disabled={field().length >= 24}
            onClick={() => patch({ fields: [...field(), { name: `field_${crypto.randomUUID().slice(0, 4)}`, type: "string", required: true }] })}>
            {w("addField")}
          </button>
        </section>
      </Show>
      <Show when={kind() === "aggregate"}>
        <Show when={!config().groups}>
          <label>{w("aggregateType")}<select value={config().aggregateType ?? ""}
            onChange={(event) => patch({ aggregateType: event.currentTarget.value as Workbench.Field["type"] || undefined })}>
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
                <select aria-label={w("outputFields")} value={group().type} onChange={(event) => update({ type: event.currentTarget.value as Workbench.Field["type"] })}>
                  <For each={["string", "number", "boolean", "object", "array"]}>{(type) => <option>{type}</option>}</For>
                </select>
                <button type="button" disabled={groups().length === 1} aria-label={t("removeConnection")}
                  onClick={() => patch({ groups: groups().filter((_, i) => i !== at) })}>×</button>
              </div>
              <Index each={group().inputs}>{(ref, i) => <div class="wb-config-pair">
                <input aria-label={w("ref")} list={dataID} value={ref()} onInput={(event) => update({
                  inputs: group().inputs.map((input, index) => index === i ? event.currentTarget.value : input),
                })} />
                <button type="button" aria-label={t("removeConnection")} onClick={() => update({ inputs: group().inputs.filter((_, index) => index !== i) })}>×</button>
              </div>}</Index>
              <button class="wb-secondary" type="button" onClick={() => update({ inputs: [...group().inputs, "task"] })}>{w("addSource")}</button>
            </section>
          }}</Index>
          <button class="wb-secondary" type="button" onClick={() => patch({ groups: [...groups(), { name: "group_" + crypto.randomUUID().slice(0, 4), type: "string", inputs: ["task"] }] })}>{w("addGroup")}</button>
        </Show>
      </Show>
      <Show when={["llm", "agent", "template", "code", "output", "aggregate", "tool"].includes(kind()) && !(kind() === "aggregate" && config().groups)}>
        <section class="wb-config-group">
          <h3>{w("refs")}</h3>
          <Index each={references()}>
            {(item, index) => (
              <div class="wb-config-pair">
                <input aria-label={w("name")} value={item()[0]} onChange={(event) => setReference(index, event.currentTarget.value, undefined)} />
                <input aria-label={w("ref")} list={dataID} value={item()[1]} onInput={(event) => setReference(index, undefined, event.currentTarget.value)} />
                <button type="button" aria-label={t("removeConnection")} onClick={() => setReference(index, "", undefined)}>×</button>
              </div>
            )}
          </Index>
          <button type="button" class="wb-secondary" onClick={() =>
            patch({ references: { ...config().references, [`value_${crypto.randomUUID().slice(0, 4)}`]: "task" } })
          }>{w("addBinding")}</button>
        </section>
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
        <label class="wb-check"><input type="checkbox" checked={retry().enabled}
          onChange={(event) => patch({ retry: { ...retry(), enabled: event.currentTarget.checked } })} />{w("httpRetry")}</label>
        <Show when={retry().enabled}>
          <label>{w("httpAttempts")}<input type="number" min="0" max="10" value={retry().maxRetries}
            onChange={(event) => { if (event.currentTarget.reportValidity()) patch({ retry: { ...retry(), maxRetries: event.currentTarget.valueAsNumber || 0 } }) }} /></label>
          <label>{w("httpDelay")}<input type="number" min="0" max="5000" value={retry().intervalMs}
            onChange={(event) => { if (event.currentTarget.reportValidity()) patch({ retry: { ...retry(), intervalMs: event.currentTarget.valueAsNumber || 0 } }) }} /></label>
        </Show>
      </Show>
      <Show when={!["start", "output", "assign"].includes(kind())}>
        <label>
          {w("failure")}
          <select value={config().error ?? "stop"}
            onChange={(event) => patch({ error: event.currentTarget.value as Workbench.NodeConfig["error"] })}>
            <option value="stop">{w("stop")}</option>
            <Show when={kind() !== "condition"}><option value="default">{w("default")}</option></Show>
            <option value="branch">{w("handleBranch")}</option>
          </select>
        </label>
        <Show when={config().error === "default"}>
          <input aria-label={w("default")} placeholder="JSON" value={JSON.stringify(config().fallback) ?? ""}
            onInput={(event) => event.currentTarget.setCustomValidity("")}
            onChange={(event) => jsonInput(event.currentTarget, (fallback) => patch({ fallback }))} />
        </Show>
      </Show>
    </>
  )
}
