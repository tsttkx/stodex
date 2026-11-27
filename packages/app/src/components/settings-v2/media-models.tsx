import { createResource, createSignal, For, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import AudioLines from "lucide-solid/icons/audio-lines"
import Volume2 from "lucide-solid/icons/volume-2"
import { useLanguage } from "@/context/language"
import { useServerSDK, type ServerSDK } from "@/context/server-sdk"
import { formatServerError } from "@/utils/server-errors"
import "./media-models.css"

type Profiles = NonNullable<Awaited<ReturnType<ServerSDK["client"]["global"]["mediaModels"]["get"]>>["data"]>
type Task = "transcription" | "speech"

export function SettingsAudioModels() {
  const sdk = useServerSDK()
  const language = useLanguage()
  const l = (zh: string, en: string) => (language.locale().startsWith("zh") ? zh : en)
  // Mount a fresh editor when switching servers so a draft key belongs to one connection.
  return (
    <Show when={sdk()} keyed>
      {(server) => {
        const [profiles, { refetch }] = createResource(
          async () => (await server.client.global.mediaModels.get({ throwOnError: true })).data,
        )
        return (
          <section class="media-settings">
            <div class="settings-v2-tab-body">
              <p class="media-scope">
                {l("本机配置，适用于所有项目。", "These settings apply to all projects on this server.")}
              </p>
              <Show when={profiles.error}>
                <p role="alert">
                  {l("读取模型配置失败。", "Could not load the model settings.")}{" "}
                  <button type="button" onClick={() => void refetch()}>
                    {l("重试", "Retry")}
                  </button>
                </p>
              </Show>
              <Show
                when={!profiles.error && profiles()}
                keyed
                fallback={
                  <Show when={!profiles.error}>
                    <p role="status">{l("正在读取…", "Loading…")}</p>
                  </Show>
                }
              >
                {(initial) => (
                  <For each={["transcription", "speech"] as const}>
                    {(task) => <MediaModelForm task={task} initial={initial[task]} server={server} />}
                  </For>
                )}
              </Show>
            </div>
          </section>
        )
      }}
    </Show>
  )
}

function MediaModelForm(props: { task: Task; initial: Profiles[Task]; server: ServerSDK }) {
  const language = useLanguage()
  const l = (zh: string, en: string) => (language.locale().startsWith("zh") ? zh : en)
  const meta = {
    transcription: {
      icon: AudioLines,
      title: () => l("语音转文字", "Speech to text"),
      local: "Whisper",
      route: "POST /audio/transcriptions",
    },
    speech: {
      icon: Volume2,
      title: () => l("文字转语音", "Text to speech"),
      local: () => l("系统语音", "System speech"),
      route: "POST /audio/speech",
    },
  }[props.task]
  const local = () => (typeof meta.local === "string" ? meta.local : meta.local())
  const [saved, setSaved] = createSignal(props.initial)
  const [draft, set] = createStore({ ...props.initial, apiKey: "", clearKey: false })
  const [editing, edit] = createSignal(false)
  const [pending, busy] = createSignal(false)
  const [error, setError] = createSignal("")
  const [done, setDone] = createSignal(false)
  const toggle = () => {
    set(reconcile({ ...saved(), apiKey: "", clearKey: false }))
    setError("")
    setDone(false)
    edit(!editing())
  }
  const submit = async (event: SubmitEvent) => {
    event.preventDefault()
    if (pending()) return
    busy(true)
    setError("")
    try {
      const res = await props.server.client.global.mediaModels.update(
        {
          task: props.task,
          mode: draft.mode,
          baseURL: draft.baseURL.trim(),
          model: draft.model.trim(),
          voice: draft.voice.trim(),
          ...(draft.apiKey && { apiKey: draft.apiKey }),
          ...(draft.clearKey && { clearKey: true }),
        },
        { throwOnError: true },
      )
      setSaved(res.data[props.task])
      set("apiKey", "")
      edit(false)
      setDone(true)
    } catch (e) {
      setError(formatServerError(e, language.t))
    } finally {
      busy(false)
    }
  }
  return (
    <section class="media-profile" data-media-task={props.task}>
      <div class="media-profile-head">
        <meta.icon size={17} strokeWidth={1.6} aria-hidden="true" />
        <div>
          <h3>{meta.title()}</h3>
          <p>{saved().mode === "local" ? local() + (saved().model ? " · " + saved().model : "") : saved().model}</p>
        </div>
        <Show when={done()}>
          <small role="status">{l("已保存", "Saved")}</small>
        </Show>
        <button type="button" disabled={pending()} aria-expanded={editing()} onClick={toggle}>
          {editing() ? l("取消", "Cancel") : l("配置", "Configure")}
        </button>
      </div>
      <Show when={editing()}>
        <form onSubmit={submit}>
          <label>
            {l("运行方式", "Run with")}
            <select
              value={draft.mode}
              disabled={pending()}
              onChange={(e) => {
                const mode = e.currentTarget.value as "local" | "api"
                set({
                  mode,
                  baseURL: mode === saved().mode ? saved().baseURL : "",
                  model: mode === saved().mode ? saved().model : "",
                  voice: mode === saved().mode ? saved().voice : "",
                  apiKey: "",
                  clearKey: false,
                })
              }}
            >
              <option value="local">
                {l("本机", "Local")} · {local()}
              </option>
              <option value="api">{l("兼容 API", "Compatible API")}</option>
            </select>
          </label>
          <Show when={draft.mode === "api"}>
            <label>
              {l("服务地址", "Service URL")}
              <input
                type="url"
                required
                value={draft.baseURL}
                placeholder="https://…/v1"
                onInput={(e) => set("baseURL", e.currentTarget.value)}
              />
            </label>
          </Show>
          <Show when={draft.mode === "api" || props.task === "transcription"}>
            <label>
              {l("模型", "Model")}
              <input
                required={draft.mode === "api"}
                value={draft.model}
                placeholder={draft.mode === "api" ? l("服务商提供的模型 ID", "Provider model ID") : "small"}
                onInput={(e) => set("model", e.currentTarget.value)}
              />
            </label>
          </Show>
          <Show when={props.task === "speech"}>
            <label>
              {l("音色", "Voice")}
              <input
                value={draft.voice}
                placeholder={l("使用默认音色", "Use default voice")}
                onInput={(e) => set("voice", e.currentTarget.value)}
              />
            </label>
          </Show>
          <Show when={draft.mode === "api"}>
            <label>
              {l("API 密钥", "API key")}
              <input
                type="password"
                autocomplete="new-password"
                spellcheck={false}
                value={draft.apiKey}
                placeholder={
                  saved().hasKey && saved().baseURL === draft.baseURL && !draft.clearKey
                    ? l("已保存密钥", "Saved key")
                    : l("可选", "Optional")
                }
                onInput={(e) => set({ apiKey: e.currentTarget.value, clearKey: false })}
              />
            </label>
            <Show when={saved().hasKey && !draft.apiKey}>
              <label class="media-check">
                <input
                  type="checkbox"
                  checked={draft.clearKey}
                  onChange={(e) => set("clearKey", e.currentTarget.checked)}
                />
                {l("移除已保存的密钥", "Remove saved key")}
              </label>
            </Show>
            <p class="media-route">
              {l("接口", "Endpoint")} <code>{meta.route}</code>
            </p>
          </Show>
          <Show when={error()}>
            <p class="media-error" role="alert">
              {error()}
            </p>
          </Show>
          <button class="media-save" disabled={pending()}>
            {pending() ? l("保存中…", "Saving…") : l("保存", "Save")}
          </button>
        </form>
      </Show>
    </section>
  )
}
