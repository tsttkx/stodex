import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { SelectV2 } from "@stodex-ai/ui/v2/select-v2"
import { For, Index, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Workbench } from "@stodex-ai/schema/workbench"
import { useWorkflowText } from "./workflow-copy"
import { parseWorkflowCurl } from "./workflow-curl"

const bodyNames = {
  none: "none",
  "form-data": "form-data",
  urlencoded: "x-www-form-urlencoded",
  json: "JSON",
  raw: "raw",
  binary: "binary",
} satisfies Record<Workbench.HttpBodyType, string>

export function WorkflowHttpConfig(props: {
  config?: Workbench.HttpConfig
  url: string
  disabled?: boolean
  onURL: (url: string) => void
  onChange: (config: Workbench.HttpConfig) => void
  onImport: (request: { url: string; config: Workbench.HttpConfig }) => void
}) {
  const w = useWorkflowText()
  const [local, setLocal] = createStore({ curl: "", invalid: false, open: undefined as "auth" | "curl" | undefined })
  let curlTrigger!: HTMLButtonElement
  const config = (): Workbench.HttpConfig => props.config ?? { method: "GET" }
  const change = (patch: Partial<Workbench.HttpConfig>) => props.onChange({ ...config(), ...patch })
  const authorization = (): NonNullable<Workbench.HttpConfig["authorization"]> => config().authorization ?? { type: "none" }
  const body = (): NonNullable<Workbench.HttpConfig["body"]> => config().body ?? { type: "none" }
  const retry = () => config().retry ?? { enabled: false, maxRetries: 1, intervalMs: 1000 }
  const timeout = () => config().timeout ?? { connect: 10, read: 60, write: 30 }
  const rows = (items: () => readonly Workbench.HttpPair[], update: (value: Workbench.HttpPair[]) => void) => (
    <div class="wb-http-rows">
      <div class="wb-http-row wb-http-legend"><span>{w("httpFieldKey")}</span><span>{w("httpFieldValue")}</span><span /></div>
      <Index each={items()}>{(item, index) => (
        <div class="wb-http-row">
          <input aria-label={w("httpFieldKey")} value={item().key}
            onInput={(event) => update(items().map((row, i) => i === index ? { ...row, key: event.currentTarget.value } : row))} />
          <input aria-label={w("httpFieldValue")} value={item().value}
            onInput={(event) => update(items().map((row, i) => i === index ? { ...row, value: event.currentTarget.value } : row))} />
          <button type="button" aria-label={w("removeRow")} onClick={() => update(items().filter((_, i) => i !== index))}><InterfaceIcon name="x" size={14} /></button>
        </div>
      )}</Index>
      <button class="wb-secondary" type="button" disabled={items().length >= 24}
        onClick={() => update([...items(), { key: "", value: "" }])}>+ {w("httpAddField")}</button>
    </div>
  )
  return (
    <div class="wb-http-config">
      <section>
        <div class="wb-http-heading">
          <h3>API</h3>
          <div class="wb-http-actions">
            <button type="button" aria-expanded={local.open === "auth"}
              onClick={() => setLocal("open", local.open === "auth" ? undefined : "auth")}>
              {w("httpAuthorization")} <span>{authorization().type === "none" ? w("httpNone") : authorization().type}</span>
            </button>
            <button ref={curlTrigger} type="button" aria-expanded={local.open === "curl"}
              onClick={() => setLocal("open", local.open === "curl" ? undefined : "curl")}>{w("httpCurl")}</button>
          </div>
        </div>
        <div class="wb-http-api">
          <SelectV2 class="wb-node-select" aria-label={w("httpMethod")} disabled={props.disabled} allowDuplicateSelectionEvents={false}
            options={[...Workbench.HttpMethod.literals]} current={config().method}
            onSelect={method => { if (method) change({ method }) }} />
          <input aria-label={w("httpURL")} value={props.url} placeholder="https://example.com/v1/items"
            onInput={(event) => props.onURL(event.currentTarget.value)} />
        </div>
        <Show when={local.open === "auth"}><div class="wb-http-expanded">
          <SelectV2 class="wb-node-select" aria-label={w("httpAuthorization")} disabled={props.disabled} allowDuplicateSelectionEvents={false}
            options={["none", "basic", "bearer", "custom"] as const} current={authorization().type}
            label={value => value === "none" ? w("httpNone") : value === "basic" ? "Basic" : value === "bearer" ? "Bearer" : "API key"}
            onSelect={type => { if (type) change({ authorization: { type } }) }} />
          <Show when={authorization().type === "basic"}>
            <label>{w("httpUser")}<input value={authorization().username ?? ""} onInput={(event) =>
              change({ authorization: { ...authorization(), username: event.currentTarget.value } })} /></label>
          </Show>
          <Show when={authorization().type === "custom"}>
            <label>{w("httpFieldKey")}<input value={authorization().name ?? ""} placeholder="X-API-Key" onInput={(event) =>
              change({ authorization: { ...authorization(), name: event.currentTarget.value } })} /></label>
          </Show>
          <Show when={authorization().type !== "none"}>
            <label>{w("httpCredential")}<input type="password" autocomplete="off" spellcheck={false} value={authorization().value ?? ""} onInput={(event) =>
              change({ authorization: { ...authorization(), value: event.currentTarget.value } })} /></label>
          </Show>
        </div></Show>
        <Show when={local.open === "curl"}><div class="wb-http-expanded">
          <textarea aria-label={w("httpCurl")} spellcheck={false} class="wb-http-source" rows={4} value={local.curl}
            placeholder={`curl -X POST 'https://example.com/v1/items'`}
            onInput={(event) => setLocal({ curl: event.currentTarget.value, invalid: false })} />
          <Show when={local.invalid}><p class="wb-help" data-error="true" role="alert">{w("httpBadCurl")}</p></Show>
          <button type="button" class="wb-secondary" disabled={!local.curl.trim()} onClick={() => {
            try {
              props.onImport(parseWorkflowCurl(local.curl))
              setLocal({ curl: "", invalid: false, open: undefined })
              curlTrigger.focus()
            } catch {
              setLocal("invalid", true)
            }
          }}>{w("httpApplyCurl")}</button>
        </div></Show>
      </section>
      <section><h3>{w("httpHeaders")}</h3>{rows(() => config().headers ?? [], (headers) => change({ headers }))}</section>
      <section><h3>{w("httpParams")}</h3>{rows(() => config().params ?? [], (params) => change({ params }))}</section>
      <section>
        <h3>{w("httpBody")}</h3>
        <div class="wb-http-body-tabs">
          <For each={Workbench.HttpBodyType.literals}>{(type) => (
            <button type="button" aria-pressed={body().type === type} onClick={() => change({ body: { ...body(), type } })}>{bodyNames[type]}</button>
          )}</For>
        </div>
        <Show when={body().type === "form-data" || body().type === "urlencoded"}>
          {rows(() => body().fields ?? [], (fields) => change({ body: { ...body(), fields } }))}
        </Show>
        <Show when={body().type === "json" || body().type === "raw" || body().type === "binary"}>
          <textarea aria-label={w("httpBody")} class="wb-http-source" rows={5} spellcheck={false} value={body().text ?? ""}
            placeholder="{{n_prepare.payload}}" onInput={(event) => change({ body: { ...body(), text: event.currentTarget.value } })} />
        </Show>
        <Show when={body().type !== "none"}>
          <p class="wb-help">{w(body().type === "binary" ? "httpBinary" : "httpVariables")}</p>
        </Show>
      </section>
      <details class="wb-inspector-section"><summary>{w("httpTimeout")}</summary>
        <div class="wb-inspector-section-body wb-http-timeouts">
          <For each={["connect", "read", "write"] as const}>{(key) => (
            <label>{w(key === "connect" ? "httpConnect" : key === "read" ? "httpRead" : "httpWrite")}
              <input type="number" min="1" max="600" value={timeout()[key]} onChange={(event) => {
                const value = event.currentTarget.valueAsNumber
                if (Number.isInteger(value) && value >= 1 && value <= 600) change({ timeout: { ...timeout(), [key]: value } })
              }} />
            </label>
          )}</For>
        </div>
      </details>
      <details class="wb-inspector-section"><summary>{w("httpOutput")}</summary>
        <div class="wb-inspector-section-body wb-http-outputs"><code>status_code</code><code>headers</code><code>body</code><code>files</code></div>
      </details>
      <section class="wb-retry-settings">
        <button class="wb-retry-toggle" type="button" role="switch" aria-checked={retry().enabled}
          onClick={() => change({ retry: { ...retry(), enabled: !retry().enabled } })}>
          {w("httpRetry")}<span aria-hidden="true" />
        </button>
        <Show when={retry().enabled}>
          <div class="wb-http-timeouts">
            <label>{w("httpAttempts")}<input type="number" min="0" max="10" value={retry().maxRetries}
              onChange={(event) => change({ retry: { ...retry(), maxRetries: Math.round(Math.min(10, Math.max(0, event.currentTarget.valueAsNumber || 0))) } })} /></label>
            <label>{w("httpDelay")}<input type="number" min="0" max="5000" value={retry().intervalMs}
              onChange={(event) => change({ retry: { ...retry(), intervalMs: Math.round(Math.min(5000, Math.max(0, event.currentTarget.valueAsNumber || 0))) } })} /></label>
          </div>
        </Show>
      </section>
    </div>
  )
}
