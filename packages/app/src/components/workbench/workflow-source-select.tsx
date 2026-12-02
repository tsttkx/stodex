import { SelectV2 } from "@stodex-ai/ui/v2/select-v2"
import { createMemo, createSignal, Show } from "solid-js"
import { useWorkflowText } from "./workflow-copy"

export function WorkflowSourceSelect(props: {
  node: string
  label: string
  value?: string
  startID?: string
  sources: string[]
  sourceLabel: (source: string) => string
  disabled?: boolean
  optional?: boolean
  onChange: (source: string) => void
}) {
  const w = useWorkflowText()
  const [editing, setEditing] = createSignal("")
  const canonical = (key: string) => {
    if (!props.startID || (key !== "task" && !key.startsWith("task."))) return key
    const alias = props.startID + key.slice(4)
    return props.sources.includes(alias) ? alias : key
  }
  const options = createMemo(() => [...new Set(props.sources.map(canonical))])
  const selected = () => editing() === props.node || (props.value && !props.sources.includes(props.value))
    ? ":custom" : props.value ? canonical(props.value) : ":none"
  const label = (key: string) => key === ":none" ? w("optionalReference") :
    key === ":custom" ? w("customMediaSource") : props.sourceLabel(key)
  return <div class="wb-source-select">
    <SelectV2 class="wb-node-select" aria-label={props.label} options={[...(props.optional ? [":none"] : []), ...options(), ":custom"]}
      placeholder={props.label} current={selected()} label={label} disabled={props.disabled} allowDuplicateSelectionEvents={false} onSelect={key => {
        if (!key || props.disabled) return
        setEditing(key === ":custom" ? props.node : "")
        if (key !== ":custom") props.onChange(key === ":none" ? "" : key)
      }} />
    <Show when={selected() === ":custom"}>
      <input aria-label={w("customMediaSource")} value={props.value ?? ""} placeholder="vars.image"
        disabled={props.disabled} onInput={event => props.onChange(event.currentTarget.value.trim())} />
    </Show>
  </div>
}
