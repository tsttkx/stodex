import { For, Show, createEffect, createResource, onCleanup } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { useSettings } from "@/context/settings"
import { Switch } from "@stodex-ai/ui/v2/switch-v2"
import { SelectV2 } from "@stodex-ai/ui/v2/select-v2"
import { SettingsRowV2 } from "./settings-v2/parts/row"
import { SettingsListV2 } from "./settings-v2/parts/list"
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
    <SettingsRowV2
      title={
        <>
          {language.t(`web.settings.${key}`)}
          {rowFeedback(key)}
        </>
      }
      description={
        key === "autoCompact"
          ? undefined
          : language.t(
              key === "checkpoint"
                ? "web.settings.checkpoint.description"
                : key === "copyFullResponse"
                  ? "web.settings.copyFullResponse.description"
                  : "web.settings.autoMemory.description",
            )
      }
    >
      <div data-web-setting={key}>
        <Switch
          hideLabel
          checked={!!current() && checked(key)}
          disabled={!current() || !!state.pending[key]}
          onChange={() => save(key)}
        >
          {language.t(`web.settings.${key}`)}
        </Switch>
      </div>
    </SettingsRowV2>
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
      <section class="settings-v2-section">
        <h3 class="settings-v2-section-title">{language.t("web.settings.behavior")}</h3>
        <SettingsListV2>
          <For each={["autoCompact", "checkpoint", "copyFullResponse"] as const}>{toggle}</For>
          <SettingsRowV2
            title={
              <>
                {language.t("web.settings.busySend")}
                {rowFeedback("busySend")}
              </>
            }
            description={language.t("web.settings.busySend.description")}
          >
            <div data-web-setting="busySend">
              <SelectV2
                appearance="inline"
                options={["queue", "steer"] as const}
                current={settings.general.followup()}
                value={(value) => value}
                label={(value) => language.t(`web.settings.busySend.${value}`)}
                placeholder={language.t("web.settings.busySend")}
                onSelect={(value) => {
                  if (!value) return
                  settings.general.setFollowup(value)
                  feedback("busySend", "success")
                }}
              />
            </div>
          </SettingsRowV2>
        </SettingsListV2>
      </section>
      <section class="settings-v2-section">
        <h3 class="settings-v2-section-title">{language.t("web.settings.memory")}</h3>
        <SettingsListV2>{toggle("autoMemory")}</SettingsListV2>
      </section>
    </div>
  )
}
