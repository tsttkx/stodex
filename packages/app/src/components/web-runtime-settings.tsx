import { For, Show, createEffect, createResource, onCleanup } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { useSettings } from "@/context/settings"
import "./web-runtime-settings.css"

type Key = "autoCompact" | "checkpoint" | "autoMemory" | "copyFullResponse" | "busySend"

export function WebRuntimeSettings() {
  const language = useLanguage()
  const serverSDK = useServerSDK()
  const serverSync = useServerSync()
  const settings = useSettings()
  const [config, { mutate, refetch }] = createResource(
    () => serverSDK(),
    async (sdk) => (await sdk.client.global.config.get({ throwOnError: true })).data,
  )
  const [state, setState] = createStore({
    pending: {} as Partial<Record<Key, boolean>>,
    feedback: {} as Partial<Record<Key, "success" | "error">>,
  })
  const current = () => (config.error || config.loading ? undefined : config())
  createEffect(() => {
    serverSDK().scope
    setState("pending", reconcile({}))
    setState("feedback", reconcile({}))
  })
  const timers = new Map<Key, ReturnType<typeof setTimeout>>()
  let serial = Promise.resolve()
  let disposed = false
  onCleanup(() => {
    disposed = true
    timers.forEach(clearTimeout)
  })

  const feedback = (key: Key, value: "success" | "error") => {
    clearTimeout(timers.get(key))
    setState("feedback", key, value)
    timers.set(
      key,
      setTimeout(() => setState("feedback", key, undefined), 1500),
    )
  }
  const checked = (key: Exclude<Key, "busySend">) => {
    if (key === "autoCompact") return current()?.compaction?.auto !== false
    if (key === "checkpoint") return current()?.snapshot !== false
    if (key === "copyFullResponse") return current()?.copyFullResponse === true
    return current()?.autoMemoryEnabled !== false
  }
  const save = (key: Exclude<Key, "busySend">) => {
    if (!current() || state.pending[key]) return
    const value = !checked(key)
    const sdk = serverSDK()
    const sync = serverSync()
    setState("pending", key, true)
    serial = serial
      .then(async () => {
        const result = await sync.updateConfig(
          key === "autoCompact"
            ? { compaction: { auto: value } }
            : key === "checkpoint"
              ? { snapshot: value }
              : key === "copyFullResponse"
                ? { copyFullResponse: value }
                : { autoMemoryEnabled: value },
        )
        if (result.error) throw result.error
        const confirmed = await sdk.client.global.config.get({ throwOnError: true })
        if (disposed || serverSDK().scope !== sdk.scope) return
        mutate(confirmed.data)
        feedback(key, "success")
      })
      .catch(() => {
        if (!disposed && serverSDK().scope === sdk.scope) feedback(key, "error")
      })
      .finally(() => {
        if (!disposed && serverSDK().scope === sdk.scope) setState("pending", key, false)
      })
  }
  const rowFeedback = (key: Key) => (
    <Show when={state.pending[key] || state.feedback[key]}>
      <span class="web-settings-save-feedback" classList={{ error: state.feedback[key] === "error" }} role="status">
        {language.t(
          state.pending[key]
            ? "web.settings.saving"
            : state.feedback[key] === "error"
              ? "web.settings.saveFailed"
              : "web.settings.saved",
        )}
      </span>
    </Show>
  )
  const toggle = (key: Exclude<Key, "busySend">) => (
    <div class="web-settings-row" data-web-setting={key}>
      <div class="min-w-0 flex-1">
        <span class="web-settings-label">{language.t(`web.settings.${key}`)}</span>
        {rowFeedback(key)}
        <Show when={key !== "autoCompact"}>
          <div class="web-settings-desc">
            {language.t(
              key === "checkpoint"
                ? "web.settings.checkpoint.description"
                : key === "copyFullResponse"
                  ? "web.settings.copyFullResponse.description"
                  : "web.settings.autoMemory.description",
            )}
          </div>
        </Show>
      </div>
      <button
        type="button"
        class="web-settings-toggle-switch"
        classList={{ on: !!current() && checked(key) }}
        aria-label={language.t(`web.settings.${key}`)}
        aria-pressed={!!current() && checked(key)}
        disabled={!current() || !!state.pending[key]}
        onClick={() => save(key)}
      />
    </div>
  )

  return (
    <div class="web-runtime-settings">
      <Show when={config.error}>
        <div class="web-settings-load-error" role="alert">
          {language.t("web.settings.loadFailed")}
          <button type="button" onClick={() => void refetch()}>
            {language.t("web.settings.retry")}
          </button>
        </div>
      </Show>
      <section class="web-settings-group">
        <h3 class="web-settings-group-title">{language.t("web.settings.behavior")}</h3>
        <div class="web-settings-card">
          <For each={["autoCompact", "checkpoint", "copyFullResponse"] as const}>{toggle}</For>
          <div class="web-settings-row" data-web-setting="busySend">
            <div class="min-w-0 flex-1">
              <span class="web-settings-label">{language.t("web.settings.busySend")}</span>
              {rowFeedback("busySend")}
              <div class="web-settings-desc">{language.t("web.settings.busySend.description")}</div>
            </div>
            <select
              class="web-settings-inline-select"
              aria-label={language.t("web.settings.busySend")}
              value={settings.general.followup()}
              onChange={(event) => {
                settings.general.setFollowup(event.currentTarget.value === "queue" ? "queue" : "steer")
                feedback("busySend", "success")
              }}
            >
              <option value="queue">{language.t("web.settings.busySend.queue")}</option>
              <option value="steer">{language.t("web.settings.busySend.steer")}</option>
            </select>
          </div>
        </div>
      </section>
      <section class="web-settings-group">
        <h3 class="web-settings-group-title">{language.t("web.settings.memory")}</h3>
        <div class="web-settings-card">{toggle("autoMemory")}</div>
      </section>
    </div>
  )
}
