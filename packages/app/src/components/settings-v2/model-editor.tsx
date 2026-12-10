import { createSignal, createUniqueId, For, onCleanup, onMount, Show, type JSX } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import type { Model, ProviderConfig } from "@stodex-ai/sdk/v2/client"
import ChevronDown from "lucide-solid/icons/chevron-down"
import CircleHelp from "lucide-solid/icons/circle-question-mark"
import LockKeyhole from "lucide-solid/icons/lock-keyhole"
import Plus from "lucide-solid/icons/plus"
import X from "lucide-solid/icons/x"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { modelTask } from "@/utils/model-task"
import { MediaGeneration } from "@stodex-ai/schema/media-generation"

type Definition = NonNullable<ProviderConfig["models"]>[string]
const modalities = ["text", "image", "audio", "video"] as const
const levels = ["minimal", "low", "medium", "high", "xhigh", "max"] as const
type Level = (typeof levels)[number]
type InputKind = (typeof modalities)[number]

export function ModelDialog(props: { title: string; close: () => void; busy: boolean; children: JSX.Element }) {
  const language = useLanguage()
  const title = createUniqueId()
  let modal!: HTMLDialogElement
  onMount(() => modal.showModal())
  onCleanup(() => modal.close())
  return (
    <dialog
      ref={modal}
      data-kb-top-layer=""
      class="model-dialog"
      aria-labelledby={title}
      onCancel={(e) => {
        e.preventDefault()
        if (!props.busy) props.close()
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") e.stopPropagation()
      }}
    >
      <header>
        <h3 id={title}>{props.title}</h3>
        <button
          type="button"
          class="model-icon"
          disabled={props.busy}
          aria-label={language.t("common.close")}
          onClick={props.close}
        >
          <X size={16} />
        </button>
      </header>
      {props.children}
    </dialog>
  )
}

export function ModelEditor(props: {
  id?: string
  stored?: Definition
  lookup: (id: string) => Model | undefined
  exists: (id: string) => boolean
  save: (id: string, value: Definition) => Promise<void>
  close: () => void
}) {
  const language = useLanguage()
  const l = (zh: string, en: string) => (language.locale().startsWith("zh") ? zh : en)
  const labels = () => ({
    text: l("文本", "Text"),
    image: l("图片", "Image"),
    audio: l("音频", "Audio"),
    video: l("视频", "Video"),
  })
  const features = [
    ["supportsStructuredOutputs", l("结构化输出", "Structured output")],
    ["supportsNativeWebSearch", l("原生联网搜索", "Native web search")],
    ["supportsMidConversationSystem", l("对话中系统消息", "Mid-conversation system messages")],
  ] as const
  const defaults = (id: string, automatic: boolean) => {
    const stored = id && props.id === id ? props.stored : undefined
    const catalog = automatic && id ? props.lookup(id) : undefined
    const limits = stored?.limit ?? catalog?.limit
    const thinking = stored?.thinking ?? catalog?.thinking
    const nativeTask = automatic ? MediaGeneration.miniMaxTask(id.trim()) : undefined
    const nativeInputs = nativeTask ? MediaGeneration.availableRoles(id.trim(), nativeTask).map(MediaGeneration.roleKind) : []
    return {
      id,
      automatic,
      task: !stored?.compat?.stodexTask && nativeTask ? nativeTask : modelTask(stored, catalog),
      protocol: stored?.compat?.stodexMediaProtocol === "minimax" ? "minimax" : stored?.compat?.stodexMediaProtocol === "openai" ? "openai" : "auto",
      context: limits?.context ? String(limits.context) : "",
      output: limits?.output ? String(limits.output) : "",
      inputs: modalities.filter(
        (x) => x === "text" || (stored?.modalities?.input?.includes(x) ?? (nativeTask ? nativeInputs.includes(x) : catalog?.capabilities?.input?.[x])),
      ),
      features: Object.fromEntries(features.map(([key]) => [key, stored?.compat?.[key] === true])),
      efforts: [...(thinking?.efforts ?? [])] as Level[],
      mapping: Object.keys(thinking?.effortMap ?? {}).length ? JSON.stringify(thinking?.effortMap, null, 2) : "",
    }
  }
  const original = () => defaults(props.id ?? "", props.stored?.compat?.smartConfiguration !== false)
  const [draft, set] = createStore(original())
  const generation = () => draft.task === "image" || draft.task === "video"
  const [advanced, expand] = createSignal(true)
  const [pick, setPick] = createSignal(false)
  const [pending, setPending] = createSignal(false)
  const [error, setError] = createSignal("")
  const [touched, setTouched] = createSignal(false)
  const reset = () => {
    set(reconcile(original()))
    setTouched(false)
    setError("")
    setPick(false)
  }
  const chooseId = (id: string) => {
    if (draft.automatic && !touched()) set(reconcile(defaults(id, true)))
    else set("id", id)
  }
  const toggleKind = (x: InputKind) => {
    setTouched(true)
    set("inputs", (current) => (current.includes(x) ? current.filter((y) => y !== x) : [...current, x]))
  }
  const submit = async (event: SubmitEvent) => {
    event.preventDefault()
    if (pending()) return
    setError("")
    const id = draft.id.trim()
    if (!id || /[\u0000-\u001f]/.test(id) || ["__proto__", "constructor", "prototype"].includes(id))
      return setError(l("请输入有效的模型 ID。", "Enter a valid model ID."))
    if (!props.id && props.exists(id))
      return setError(l("该供应商已包含这个模型。", "This provider already has this model."))
    const ctx = Number(draft.context),
      output = Number(draft.output)
    if (
      (draft.context || draft.output) &&
      (!Number.isSafeInteger(ctx) || !Number.isSafeInteger(output) || output < 1 || ctx < output)
    )
      return setError(
        l(
          "请填写两个正整数，最大输出不能超过上下文窗口。",
          "Enter two positive limits. Output cannot exceed the context window.",
        ),
      )
    setPending(true)
    try {
      const mapped: unknown = !generation() && draft.mapping.trim() ? JSON.parse(draft.mapping) : {}
      if (
        !mapped ||
        Array.isArray(mapped) ||
        typeof mapped !== "object" ||
        Object.entries(mapped).some(
          ([k, v]) => !draft.efforts.includes(k as Level) || typeof v !== "string" || !v.trim(),
        )
      )
        throw new Error(
          l(
            "参数映射应为 JSON 对象，键使用已选推理等级，值填写服务商参数。",
            "Map selected effort levels to nonempty provider strings in a JSON object.",
          ),
        )
      const previous = props.stored
      const inherited = props.lookup(id)
      const old = original()
      const values: Record<string, unknown> = { ...previous?.compat, smartConfiguration: draft.automatic }
      values.stodexTask = draft.task
      // Settings patches merge nested objects. Persist an explicit reset when
      // switching away from a protocol that was previously forced.
      if (generation() && (draft.protocol !== "auto" || previous?.compat?.stodexMediaProtocol !== undefined))
        values.stodexMediaProtocol = draft.protocol
      for (const [key] of features)
        if (draft.features[key] !== old.features[key] || previous?.compat?.[key] !== undefined)
          values[key] = draft.features[key]
      const changedThinking = !props.id || old.efforts.join() !== draft.efforts.join() || draft.mapping !== old.mapping
      const configured = previous?.thinking ?? inherited?.thinking
      const thinking =
        changedThinking && (draft.efforts.length || configured || draft.mapping)
          ? {
              ...configured,
              mode: configured?.mode ?? ("effort" as const),
              efforts: [...draft.efforts],
              ...(configured?.defaultLevel &&
                !draft.efforts.includes(configured.defaultLevel) && { defaultLevel: draft.efforts[0] }),
              effortMap: Object.fromEntries(Object.entries(mapped).map(([k, v]) => [k, String(v)])),
            }
          : previous?.thinking
      await props.save(id, {
        ...previous,
        name: previous?.name ?? inherited?.name ?? id,
        ...(draft.context && { limit: { ...previous?.limit, context: ctx, output } }),
        modalities: {
          ...previous?.modalities,
          input: [...new Set([...draft.inputs, ...(draft.task === "transcription" ? ["audio" as const] : []),
            ...(previous?.modalities?.input?.includes("pdf") ? ["pdf" as const] : [])])],
          ...(draft.task === "image" || draft.task === "video" ? { output: [draft.task] } :
            draft.task === "speech" ? { output: ["audio" as const] } :
              draft.task === "transcription" || old.task !== "chat" ? { output: ["text" as const] } : {}),
        },
        ...(generation() ? { thinking: undefined, reasoning: false } : thinking ? { thinking } : {}),
        ...(!generation() && changedThinking && (draft.efforts.length || configured) ? { reasoning: draft.efforts.length > 0 } : {}),
        ...(previous?.tool_call === undefined && !inherited && { tool_call: true }),
        compat: values,
      })
      props.close()
    } catch (e) {
      setError(
        e instanceof SyntaxError
          ? l("推理参数映射不是有效的 JSON。", "The effort mapping is not valid JSON.")
          : formatServerError(e, language.t),
      )
    } finally {
      setPending(false)
    }
  }
  const help = (description: string) => (
    <span class="model-hint" tabIndex={0} aria-label={description} title={description}>
      <CircleHelp size={13} />
    </span>
  )
  const title = props.id ? l("编辑模型", "Edit model") : l("添加模型", "Add model")
  return (
    <ModelDialog title={title} close={props.close} busy={pending()}>
      <form onSubmit={submit}>
        <div class="model-form-body">
          <div class="model-smart">
            {l("智能配置", "Smart configuration")}
            {help(l("按模型 ID 精确匹配目录并填入已知参数。", "Fill known settings from an exact catalog ID match."))}
            <button
              class="model-switch"
              role="switch"
              aria-label={l("智能配置", "Smart configuration")}
              aria-checked={draft.automatic}
              type="button"
              onClick={() => {
                const automatic = !draft.automatic
                if (automatic && !touched()) set(reconcile(defaults(draft.id, true)))
                else set("automatic", automatic)
              }}
            />
          </div>
          <label class="model-field">
            {l("模型 ID", "Model ID")}
            <input
              required
              value={draft.id}
              readonly={!!props.id}
              placeholder={l("模型 ID", "Model ID")}
              autocomplete="off"
              spellcheck={false}
              onInput={(e) => chooseId(e.currentTarget.value)}
            />
          </label>
          <label class="model-field">
            <span>
              {l("上下文窗口", "Context window")}{" "}
              {help(l("模型一次可处理的总 token 数。", "The model’s total context capacity in tokens."))}
            </span>
            <input
              type="number"
              min="1"
              step="1"
              value={draft.context}
              onInput={(e) => {
                setTouched(true)
                set("context", e.currentTarget.value)
              }}
            />
          </label>
          <label class="model-field">
            <span>
              {l("最大输出 Token", "Maximum output tokens")}{" "}
              {help(l("一次回复可生成的最大 token 数。", "Maximum number of tokens in a single response."))}
            </span>
            <input
              type="number"
              min="1"
              step="1"
              value={draft.output}
              onInput={(e) => {
                setTouched(true)
                set("output", e.currentTarget.value)
              }}
            />
          </label>
          <button type="button" class="model-advanced" aria-expanded={advanced()} onClick={() => expand(!advanced())}>
            <ChevronDown size={16} />
            {l("高级配置", "Advanced settings")}
          </button>
          <div class="model-disclosure" inert={!advanced()} data-open={advanced()}>
            <div>
              <div class="model-advanced-fields">
                <label class="model-field">
                  {l("会话调用用途", "Use in conversations")}
                  <select
                    value={draft.task}
                    onChange={(e) => {
                      setTouched(true)
                      set("task", e.currentTarget.value as typeof draft.task)
                    }}
                  >
                    <option value="chat">{l("对话与内容理解", "Chat and understanding")}</option>
                    <option value="image">{l("图片生成", "Image generation")}</option>
                    <option value="video">{l("视频生成", "Video generation")}</option>
                    <option value="transcription">{l("语音转文字", "Speech to text")}</option>
                    <option value="speech">{l("文字转语音", "Text to speech")}</option>
                  </select>
                  <Show when={draft.task === "speech" || draft.task === "transcription"}>
                    <small>{l("提供商需支持对应的媒体接口", "Required provider endpoint")} · {({ image: "/images/generations", video: "/videos", speech: "/audio/speech", transcription: "/audio/transcriptions" } as Record<string, string>)[draft.task]}</small>
                  </Show>
                </label>
                <Show when={draft.task === "image" || draft.task === "video"}><label class="model-field">
                  {l("媒体接口", "Media API")}
                  <select value={draft.protocol} onChange={e => { setTouched(true); set("protocol", e.currentTarget.value) }}>
                    <option value="auto">{l("自动识别", "Automatic")}</option>
                    <option value="minimax">{l("MiniMax 原生", "MiniMax native")}</option>
                    <option value="openai">{l("OpenAI 兼容", "OpenAI compatible")}</option>
                  </select>
                </label></Show>
                <fieldset>
                  <legend>{l("输入类型", "Input types")}</legend>
                  <div class="model-choices">
                    <For each={modalities}>
                      {(kind) => (
                        <label>
                          <input
                            type="checkbox"
                            disabled={kind === "text" || (draft.task === "transcription" && kind === "audio")}
                            checked={draft.inputs.includes(kind) || (draft.task === "transcription" && kind === "audio")}
                            onChange={() => toggleKind(kind)}
                          />
                          {labels()[kind]}
                          <Show when={kind === "text" || (draft.task === "transcription" && kind === "audio")}>
                            <LockKeyhole size={12} />
                          </Show>
                        </label>
                      )}
                    </For>
                  </div>
                </fieldset>
                <fieldset>
                  <legend>
                    {l("模型能力", "Model capabilities")}{" "}
                    {help(
                      l(
                        "按供应商文档填写此模型支持的能力。联网搜索需要供应商提供相应服务。",
                        "Declare features supported by this model. Native search requires a search service from its provider.",
                      ),
                    )}
                  </legend>
                  <div class="model-choices">
                    <For each={features}>
                      {([key, label]) => (
                        <label>
                          <input
                            type="checkbox"
                            checked={draft.features[key]}
                            onChange={(e) => {
                              setTouched(true)
                              set("features", key, e.currentTarget.checked)
                            }}
                          />
                          {label}
                        </label>
                      )}
                    </For>
                  </div>
                </fieldset>
                <Show when={!generation()}>
                <fieldset>
                  <legend>{l("推理等级（从低到高）", "Reasoning levels (lowest first)")}</legend>
                  <div class="model-choices">
                    <For each={draft.efforts}>
                      {(level) => (
                        <button
                          type="button"
                          class="model-soft"
                          onClick={() => {
                            setTouched(true)
                            set("efforts", (v) => v.filter((k) => k !== level))
                          }}
                          aria-label={l("移除 ", "Remove ") + level}
                        >
                          {level}
                          <X size={12} />
                        </button>
                      )}
                    </For>
                    <Show when={draft.efforts.length < levels.length}>
                      <Show
                        when={pick()}
                        fallback={
                          <button
                            type="button"
                            class="model-icon model-outline"
                            aria-label={l("添加推理等级", "Add reasoning level")}
                            onClick={() => setPick(true)}
                          >
                            <Plus size={16} />
                          </button>
                        }
                      >
                        <select
                          aria-label={l("选择推理等级", "Select reasoning level")}
                          value=""
                          onChange={(e) => {
                            const level = e.currentTarget.value as Level
                            if (!level) return
                            setTouched(true)
                            set(
                              "efforts",
                              levels.filter((x) => x === level || draft.efforts.includes(x)),
                            )
                            setPick(false)
                          }}
                        >
                          <option value="">{l("选择等级", "Select level")}</option>
                          <For each={levels.filter((x) => !draft.efforts.includes(x))}>
                            {(level) => <option>{level}</option>}
                          </For>
                        </select>
                      </Show>
                    </Show>
                  </div>
                </fieldset>
                <label class="model-field">
                  <span>
                    {l("推理参数映射", "Reasoning parameter mapping")}{" "}
                    {help(
                      l(
                        '例如 {"high":"high"}，字段名对应已选等级。',
                        'For example {"high":"high"}, keyed by a selected level.',
                      ),
                    )}
                  </span>
                  <textarea
                    rows={4}
                    value={draft.mapping}
                    spellcheck={false}
                    onInput={(e) => {
                      setTouched(true)
                      set("mapping", e.currentTarget.value)
                    }}
                  />
                </label>
                </Show>
              </div>
            </div>
          </div>
        </div>
        <footer>
          <button type="button" class="model-reset" onClick={reset}>
            {l("重置表单", "Reset form")}
          </button>
          <Show when={error()}>
            <span class="model-error" role="alert">
              {error()}
            </span>
          </Show>
          <button type="button" disabled={pending()} onClick={props.close}>
            {l("取消", "Cancel")}
          </button>
          <button type="submit" class="model-primary" disabled={pending()}>
            {l("保存", "Save")}
          </button>
        </footer>
      </form>
    </ModelDialog>
  )
}
