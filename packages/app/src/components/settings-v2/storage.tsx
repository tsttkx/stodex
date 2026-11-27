import { createResource, createSignal, Show } from "solid-js"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { SettingsListV2 } from "./parts/list"
import { SettingsRowV2 } from "./parts/row"

export function SettingsStorage() {
  const platform = usePlatform()
  const language = useLanguage()
  const [error, setError] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [storage, { mutate }] = createResource(async () => {
    try {
      return await platform.materialsStorage?.("status")
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    }
  })
  const status = () => (storage.state === "ready" || storage.state === "refreshing" ? storage.latest : undefined)
  const change = async (action: "choose" | "cancel") => {
    if (busy()) return
    setBusy(true)
    setError("")
    try {
      mutate(await platform.materialsStorage?.(action, language.t("settings.storage.pick")))
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }
  return <>
    <div class="settings-v2-tab-header"><h2 class="settings-v2-tab-title">{language.t("settings.storage.title")}</h2></div>
    <div class="settings-v2-tab-body">
      <section class="settings-v2-section">
        <h3 class="settings-v2-section-title">{language.t("settings.storage.materials")}</h3>
        <p class="settings-storage-scope">{language.t("settings.storage.scope")}</p>
        <SettingsListV2>
          <SettingsRowV2 title={language.t("settings.storage.current")}
            description={<span class="settings-storage-path">{storage.loading ? language.t("common.loading") + "…" : status()?.directory}</span>}>
            <ButtonV2 variant="neutral" size="normal" data-action="settings-migrate-materials"
              disabled={busy() || storage.loading || !!status()?.pending} onClick={() => void change("choose")}>
              {language.t("settings.storage.choose")}
            </ButtonV2>
          </SettingsRowV2>
          <Show when={status()?.pending}>{(path) =>
            <SettingsRowV2 title={language.t("settings.storage.scheduled")} description={<span class="settings-storage-path">{path()}</span>}>
              <ButtonV2 variant="neutral" size="normal" disabled={busy()} onClick={() => void change("cancel")}>{language.t("common.cancel")}</ButtonV2>
            </SettingsRowV2>
          }</Show>
        </SettingsListV2>
        <p class="settings-storage-hint">{language.t("settings.storage.timing")}</p>
        <Show when={error() || status()?.error}>{message => <p role="alert" class="settings-storage-error">{message()}</p>}</Show>
      </section>
    </div>
  </>
}
